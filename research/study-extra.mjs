import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';
import {createRequire} from 'node:module';
const frontend=createRequire(new URL('../frontend/package.json',import.meta.url));
const fc=frontend('fast-check');
export async function runExtra({sql,post,students,origin,output,kind}) {
 const [sid,name]=students[4];const owner=Number(sid);
 const token=(await post('/api/auth/login',{username:name,password:process.env.APP_DEMO_PASSWORD})).data.token;
 const sync=async(items,user=owner,auth=token)=>post('/api/student/sync',{studentId:user,items},auth);
 const activity=Number(sql("insert into activities(title,subject,activity_type,status,xp_reward,visible_to_students,created_at,updated_at) values ('Research lesson','MATHEMATICS','LESSON','PUBLISHED',20,true,now(),now()) returning id"));
 const item=(id,a=activity,date='2025-11-01T18:35:00Z')=>({id,actionType:'COMPLETE_ACTIVITY',studentId:owner,activityId:a,score:100,completedAt:date,payload:'{"completed":true}'});
 const totals=()=>sql('select (select count(*) from sync_queue where student_id='+owner+'),(select count(*) from student_progress where student_id='+owner+'),(select count(*) from student_xp_transactions where student_id='+owner+'),xp from students where id='+owner).split('|').map(Number);
 const save=(name,data)=>writeFileSync(join(output,name+'.json'),JSON.stringify(data,null,2)+'\n');
 if(kind==='browser'){const {browserStudy}=await import('./study-browser.mjs');await browserStudy({sql,origin,owner,name,output});return;}
 if(kind==='faults'){
  const data={};const before=totals();
  // A disposable database trigger terminates only its own worker connection,
  // after business writes and immediately before the receipt would be committed.
  sql("create sequence study_disconnect; create function study_cut() returns trigger language plpgsql as $$ begin if new.client_queue_item_id='cut-once' and nextval('study_disconnect')=1 then perform pg_terminate_backend(pg_backend_pid()); end if; return new; end $$; create trigger study_cut before update on sync_queue for each row execute function study_cut()");
  const cut=item('cut-once');
  const interrupted=await sync([cut]);const afterCut=totals();
  assert.deepEqual(afterCut,before);assert.equal(interrupted.data.results[0].status,'RETRY');
  const retried=await sync([cut]);assert.equal(retried.data.results[0].status,'APPLIED');
  const replay=await sync([cut]);assert.equal(replay.data.results[0].status,'REPLAY');
  data.interruption={before,afterCut,afterRetryAndReplay:totals(),statuses:[interrupted,retried,replay].map(x=>x.data.results[0].status)};
  const stable=totals();
  const invalid=[['changed content',{...cut,score:90}],['future',item('future',activity,'2099-01-01T00:00:00Z')],['score range',{...item('range'),score:101}],['missing ID',{...item(''),id:''}],['owner in payload',{...item('owner'),payload:JSON.stringify({studentId:owner+1})}]];
  data.validation=[];
  for(const [label,action] of invalid){const r=await sync([action]);assert.equal(r.data.results[0].status,'REJECTED');assert.deepEqual(totals(),stable);data.validation.push({label,status:r.data.results[0].status,rowsUnchanged:true});}
  for(const [label,r] of [['owner in request',await sync([cut],owner+1)],['invalid token',await sync([cut],owner,'invalid-fixture-token')]]){
    assert.ok([401,403].includes(r.status));assert.deepEqual(totals(),stable);data.validation.push({label,http:r.status,rowsUnchanged:true});}
  const mixed=await sync([item('good'),{...item('bad'),score:-1}]);assert.deepEqual(mixed.data.results.map(r=>r.status),['APPLIED','REJECTED']);
  data.mixed=mixed.data.results;data.ledgerAfterMixed=totals();
  // Two identities deliberately share the same local action ID and activity.
  const [sid2,user2]=students[1];const token2=(await post('/api/auth/login',{username:user2,password:process.env.APP_DEMO_PASSWORD})).data.token;
  const isolated=await sync([{...cut,studentId:+sid2}],+sid2,token2);assert.equal(isolated.data.results[0].status,'APPLIED');
  data.independentOwners=Number(sql("select count(distinct student_id) from sync_queue where client_queue_item_id='cut-once'"));assert.equal(data.independentOwners,2);
  const dates=['2025-11-03T18:35:00Z','2025-11-02T18:35:00Z'];
  for(const [i,date] of dates.entries()) await sync([item('late-'+i,activity,date)]);
  data.schoolDates=sql('select activity_date from student_active_days where student_id='+owner+' order by activity_date').split(/\s+/);
  data.longest=Number(sql('select highest_streak from students where id='+owner));assert.deepEqual(data.schoolDates,['2025-11-02','2025-11-03','2025-11-04']);assert.equal(data.longest,3);
  const ids=sql("insert into activities(title,subject,activity_type,status,xp_reward,visible_to_students,created_at,updated_at) select 'Property '||i,'MATHEMATICS','LESSON','PUBLISHED',20,true,now(),now() from generate_series(1,12)i returning id").split(/\s+/).map(Number);
  const batches=fc.sample(fc.array(fc.integer({min:0,max:11}),{minLength:10,maxLength:35}),{seed:20261206,numRuns:100});
  let count=0;const seen=new Set();
  for(const draws of batches){const batch=draws.map(i=>item('property-'+i,ids[i]));const r=await sync(batch);assert.equal(r.data.syncedItems.length,draws.length);draws.forEach(i=>seen.add(i));count+=draws.length;
    const n=Number(sql('select count(*) from student_xp_transactions where student_id='+owner+' and activity_id in ('+ids.join(',')+')'));assert.equal(n,seen.size);}
  data.generated={seed:20261206,batches:batches.length,deliveries:count,distinct:seen.size};save('faults',data);console.log(JSON.stringify(data));return;
 }
 if(kind!=='load')throw Error('Unknown experiment '+kind);
 const n=200;
 sql("insert into user_accounts(username,full_name,password,role,created_at,updated_at) select 'research_'||i,'Synthetic learner',u.password,'STUDENT',now(),now() from user_accounts u cross join generate_series(1,"+n+") i where u.username='student_6a_1'");
 sql("insert into students(user_account_id,xp,coins,level,current_streak,highest_streak,created_at,updated_at) select id,0,0,1,0,0,now(),now() from user_accounts where username like 'research_%'");
 const accounts=sql("select s.id,u.username from students s join user_accounts u on u.id=s.user_account_id where u.username like 'research_%' order by s.id").split('\n').map(s=>s.trim().split('|'));
 const sessions=[];
 for(let i=0;i<n;i+=10) sessions.push(...await Promise.all(accounts.slice(i,i+10).map(async([id,username])=>({id:+id,token:(await post('/api/auth/login',{username,password:process.env.APP_DEMO_PASSWORD})).data.token}))));
 const start=performance.now();
 const requests=await Promise.all(sessions.map(async({id,token})=>{const action={...item('after-school'),studentId:id};const t=performance.now();const r=await sync([action,action],id,token);return {ms:+(performance.now()-t).toFixed(2),http:r.status,applied:r.data.results?.filter(x=>x.status==='APPLIED').length??0,replays:r.data.results?.filter(x=>x.status==='REPLAY').length??0};}));
 const elapsedMs=Math.round(performance.now()-start);const sorted=requests.map(x=>x.ms).sort((a,b)=>a-b);
 const errors=requests.filter(r=>r.http!==200||r.applied!==1||r.replays!==1).length;
 const counts=sql("select count(*),sum(xp_awarded) from student_xp_transactions where activity_id="+activity).split('|').map(Number);
 const result={students:n,deliveries:2*n,elapsedMs,p50:sorted[99],p95:sorted[189],errors,ledgerRows:counts[0],ledgerXP:counts[1],requests};
 save('load',result);console.log(JSON.stringify({...result,requests:undefined}));assert.equal(errors,0);assert.deepEqual(counts,[200,4000]);
}
