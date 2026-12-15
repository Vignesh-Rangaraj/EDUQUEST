import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import assert from 'node:assert/strict';

// Twenty authenticated learners progress independently. Retries use their original IDs.
export async function scale({sql,post,output,arm}) {
 const users=sql("select s.id,u.username from students s join user_accounts u on u.id=s.user_account_id where u.username like 'student_%' order by s.id limit 20").split('\n').map(line=>line.trim().split('|'));
 assert.equal(users.length,20);
 const learners=await Promise.all(users.map(async([id,username])=>({id:+id,token:(await post('/api/auth/login',{username,password:process.env.APP_DEMO_PASSWORD})).data.token})));
 const data=[];
 for(const [n,fraction] of [[100,.3],[1000,.3],[2000,0],[2000,.9],[10000,.3]]){
  const ids=sql("insert into activities(title,subject,activity_type,status,xp_reward,visible_to_students,created_at,updated_at) select 'Scale '||n,'MATHEMATICS','LESSON','PUBLISHED',20,true,now(),now() from generate_series(1,"+n+") n returning id").split(/\s+/).map(Number);
  const balance=()=>Number(sql('select sum(xp) from students'));
  const before=balance();
  let seed=20261206;
  const random=()=>{seed=(Math.imul(1664525,seed)+1013904223)>>>0;return seed/4294967296;};
  const shuffle=a=>{for(let i=a.length-1;i>0;i--){const j=Math.floor(random()*(i+1));[a[i],a[j]]=[a[j],a[i]];}return a;};
  const unique=ids.map((activityId,i)=>({id:'scale-'+activityId,actionType:'COMPLETE_ACTIVITY',studentId:learners[i%20].id,activityId,score:100,completedAt:'2025-07-01T10:00:00Z',payload:'{"completed":true}'}));
  const items=shuffle([...unique,...shuffle([...unique]).slice(0,Math.round(n*fraction))]);
  let ack=0,requests=0;
  await Promise.all(learners.map(async({id,token})=>{
   const own=items.filter(x=>x.studentId===id);
   for(let j=0;j<own.length;j+=50){const r=await post('/api/student/sync',{studentId:id,items:own.slice(j,j+50)},token);requests++;ack+=r.data.syncedItems?.length||0;}
  }));
  const [count,xp]=sql('select count(*),sum(xp_awarded) from student_xp_transactions where activity_id between '+ids[0]+' and '+ids.at(-1)).split('|').map(Number);
  const row={arm,unique:n,duplicateFractionOfUnique:fraction,deliveries:items.length,requests,ack,rewardRows:count,ledgerXP:xp,balanceDelta:balance()-before,expectedXP:n*20};
  data.push(row);writeFileSync(join(output,'scale-'+arm+'.json'),JSON.stringify(data,null,2)+'\n');console.log(row);
  if(arm==='insert'){assert.equal(ack,items.length);assert.equal(count,n);assert.equal(xp,n*20);assert.equal(row.balanceDelta,xp);}
 }
}
