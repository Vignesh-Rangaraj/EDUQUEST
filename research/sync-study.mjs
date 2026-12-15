// All writes target a newly created database in a loopback-only research cluster.
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, openSync, readFileSync, writeFileSync, closeSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

const [arm, jar, output = 'research/results'] = process.argv.slice(2);
if (!['naive','check','insert'].includes(arm) || !jar) throw Error('Usage: node research/sync-study.mjs naive|check|insert app.jar [output]');
const port = Number(process.env.STUDY_PORT || 18085);
const pgport = process.env.PGPORT || '55481';
const pguser = process.env.PGUSER || 'researcher';
process.env.APP_DEMO_PASSWORD = randomUUID();
if (!process.env.PGPASSWORD) throw Error('Set PGPASSWORD for the disposable research cluster.');
const database = 'eq_study_' + randomUUID().replaceAll('-', '');
function sql(query, db = database) {
  return execFileSync(process.env.PSQL || 'psql', ['-X','-qAt','-v','ON_ERROR_STOP=1','-h','127.0.0.1','-p',pgport,'-U',pguser,'-d',db,'-c',query], {encoding:'utf8'}).trim();
}
sql('create database ' + database,'postgres');
mkdirSync(output,{recursive:true});
mkdirSync('backend/target/study-logs',{recursive:true});
const log = openSync('backend/target/study-logs/' + database + '.log','w');
const app = spawn(process.env.STUDY_JAVA || 'java',['-jar',resolve(jar)],{windowsHide:true,stdio:['ignore',log,log],env:{...process.env,
  SERVER_PORT:String(port),SERVER_ADDRESS:'127.0.0.1',SPRING_DATASOURCE_URL:'jdbc:postgresql://127.0.0.1:'+pgport+'/'+database,
  SPRING_DATASOURCE_USERNAME:pguser,SPRING_DATASOURCE_PASSWORD:process.env.PGPASSWORD,APP_JWT_SECRET:randomUUID()+randomUUID(),SPRING_JPA_OPEN_IN_VIEW:'false'}});
closeSync(log);
const origin = 'http://127.0.0.1:' + port;
const rows=[], deliveries=[];
async function post(path,body,token) {
 const r=await fetch(origin+path,{method:'POST',headers:{'Content-Type':'application/json',...(token ? {Authorization:'Bearer '+token}:{})},body:JSON.stringify(body),signal:AbortSignal.timeout(60000)});
 const data=await r.json().catch(()=>({})); return {status:r.status,data};
}
try {
 let ready=false;
 for(let i=0;i<120;i++){ if(app.exitCode!==null) throw Error('App exited. See '+database+'.log'); try{if((await fetch(origin+'/api/auth/me')).status<500 && Number(sql("select count(*) from students"))>=20){ready=true;break;}}catch{} await sleep(1000);}
 if(!ready) throw Error('Startup timeout');
 const students=sql("select s.id,u.username from students s join user_accounts u on u.id=s.user_account_id where u.username like 'student_6a_%' order by u.username").split('\n').map(s=>s.trim().split('|'));
 if (process.env.STUDY_EXTRA === 'scale') { await (await import('./scale.mjs')).scale({sql,post,output,arm}); } else if (process.env.STUDY_EXTRA) {
   const {runExtra} = await import('./study-extra.mjs');
   await runExtra({sql,post,students,origin,output,kind:process.env.STUDY_EXTRA});
 } else {
 const eventTime='2025-07-01T10:00:00Z';
 for(const [index,scenario] of ['unique','serial-retry','concurrent-retry','distinct-concurrent'].entries()){
  const [student,username]=students[index];
  const login=await post('/api/auth/login',{username,password:process.env.APP_DEMO_PASSWORD});
  const token=login.data.token;
  if(!token) throw Error('Fixture login failed');
  const distinct=scenario==='concurrent-retry'?20:100;
  const ids=sql("insert into activities(title,subject,activity_type,status,xp_reward,visible_to_students,created_at,updated_at) select 'Study lesson '||n,'MATHEMATICS','LESSON','PUBLISHED',20,true,now(),now() from generate_series(1,"+distinct+") n returning id").split(/\s+/).map(Number);
  sql('insert into student_progress(student_id,activity_id,score,completed,created_at,updated_at) select '+Number(student)+',id,0,false,now(),now() from activities where id in ('+ids.join(',')+')');
  const startXp=Number(sql('select xp from students where id='+Number(student)));
  async function send(i){
   const id='study-'+scenario+'-'+i;const item={id,studentId:+student,actionType:'COMPLETE_ACTIVITY',activityId:ids[i],score:100,completedAt:eventTime,payload:JSON.stringify({studentId:+student,activityId:ids[i],score:100,completed:true,completedAt:eventTime})};
   const start=performance.now();const r=await post('/api/student/sync',{studentId:+student,items:[item]},token);
   deliveries.push({scenario,id,status:r.status,ack:r.data.syncedItems?.includes(id)===true,ms:+(performance.now()-start).toFixed(2)});
  }
  const t=performance.now();
  if(scenario==='concurrent-retry'){for(let i=0;i<distinct;i++)await Promise.all(Array.from({length:8},()=>send(i)));}
  else if(scenario==='distinct-concurrent'){for(let i=0;i<distinct;i+=8)await Promise.all(ids.slice(i,i+8).map((_,j)=>send(i+j)));}
  else {for(let i=0;i<distinct;i++)await send(i);if(scenario==='serial-retry')for(let i=0;i<30;i++)await send(i);}
  const dt=performance.now()-t;
  const subset=deliveries.filter(r=>r.scenario===scenario);
  const [rewards,ledger]=sql('select count(*),coalesce(sum(xp_awarded),0) from student_xp_transactions where student_id='+Number(student)+' and activity_id is not null').split('|').map(Number);
  const receipts=Number(sql("select count(*) from sync_queue where student_id="+Number(student)+" and status='COMPLETED'"));
  const balance=Number(sql('select xp from students where id='+Number(student)))-startXp;
  const lat=subset.map(s=>s.ms).sort((a,b)=>a-b);
  rows.push({arm,scenario,unique:distinct,requests:subset.length,ack:subset.filter(s=>s.ack).length,expectedXP:distinct*20,rewards,ledger,balance,receipts,p50:lat[Math.ceil(.5*lat.length)-1],p95:lat[Math.ceil(.95*lat.length)-1],elapsedMs:Math.round(dt)});
 }
 const report={databaseVersion:sql('show server_version'),jarSHA256:createHash('sha256').update(readFileSync(jar)).digest('hex'),rows,deliveries};
 writeFileSync(join(output,arm+'.json'),JSON.stringify(report,null,2)+'\n');console.table(rows);
 if(arm==='insert' && rows.some(r=>r.ack!==r.requests || r.ledger!==r.expectedXP || r.balance!==r.expectedXP || r.receipts!==r.unique || r.rewards!==r.unique)) process.exitCode=1;
 }
} finally {app.kill();}

