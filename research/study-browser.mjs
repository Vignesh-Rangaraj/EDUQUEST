import {createServer,request} from 'node:http';
import {readFile,writeFile,mkdtemp} from 'node:fs/promises';
import {join,extname,resolve} from 'node:path';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import assert from 'node:assert/strict';
const {chromium,expect}=createRequire(new URL('../frontend/package.json',import.meta.url))('@playwright/test');
export async function browserStudy({sql,origin,owner,name,output}){
 const module=Number(sql("insert into modules(title,description,subject,difficulty_level,estimated_minutes,classroom_id,status,created_at,updated_at) select 'Offline research','Study fixture','MATHEMATICS','BEGINNER',5,classroom_id,'PUBLISHED',now(),now() from students where id="+owner+" returning id"));
 function activity(title,type,order){return Number(sql("insert into activities(title,module_id,subject,activity_type,status,display_order,xp_reward,visible_to_students,created_at,updated_at) values ('"+title+"',"+module+",'MATHEMATICS','"+type+"','PUBLISHED',"+order+",20,true,now(),now()) returning id"));}
 const quiz=activity('Research quiz','QUIZ',1),lesson=activity('Research reading','LESSON',2);
 sql("insert into quiz_questions(activity_id,question_text,option_a,option_b,option_c,option_d,correct_answer,created_at,updated_at) values ("+quiz+",'What is 2 plus 2?','Four','Five','Six','Seven','A',now(),now())");
 let cut=false;const attempts=[];
 const dist=resolve('frontend/dist');
 const server=createServer(async(req,res)=>{
  if(req.url.startsWith('/api/')){
   const proxy=request(new URL(req.url,origin),{method:req.method,headers:req.headers},up=>{
     if(req.url==='/api/student/sync'){attempts.push(up.statusCode);if(cut && up.statusCode===200){cut=false;up.resume();res.destroy();return;}}
     res.writeHead(up.statusCode,up.headers);up.pipe(res);
   });proxy.on('error',()=>{res.writeHead(502);res.end();});req.pipe(proxy);return;
  }
  const path=new URL(req.url,'http://localhost').pathname;
  const filename=extname(path)?resolve(dist,'.'+path):join(dist,'index.html');
  if(!filename.startsWith(dist+ (process.platform==='win32'?'\\':'/'))){res.writeHead(404);res.end();return;}
  try{res.setHeader('Content-Type',({'.js':'text/javascript','.css':'text/css','.html':'text/html','.json':'application/json','.svg':'image/svg+xml'})[extname(filename)]||'application/octet-stream');res.end(await readFile(filename));}catch{res.writeHead(404);res.end();}
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port;
 const profile=await mkdtemp(join(tmpdir(),'eduquest-browser-'));
 const launch=(offline=false)=>chromium.launchPersistentContext(profile,{channel:'chrome',headless:true,offline});
 let ctx;
 const state=async page=>page.evaluate(async()=>{const db=await new Promise((ok,no)=>{const r=indexedDB.open('EduQuestOfflineDB');r.onsuccess=()=>ok(r.result);r.onerror=()=>no(r.error);});
  const get=table=>new Promise((ok,no)=>{const r=db.transaction(table).objectStore(table).getAll();r.onsuccess=()=>ok(r.result);r.onerror=()=>no(r.error);});
  try{return {queue:(await get('syncQueue')).map(x=>x.id).sort(),progress:(await get('progress')).filter(x=>x.completed).length,xpRows:(await get('xpTransactions')).length};}finally{db.close();}});
 try{
  ctx=await launch();let page=await ctx.newPage();page.setDefaultTimeout(20000);
  await page.goto(base+'/login');await page.getByRole('button',{name:/^Student Student/i}).click();await page.locator('input[placeholder="Enter your username"]').fill(name);await page.locator('input[type=password]').fill(process.env.APP_DEMO_PASSWORD);await page.locator('button[type=submit]').click();
  await page.waitForURL('**/student');await page.evaluate(()=>navigator.serviceWorker.ready.then(() => true));await page.reload();await page.waitForFunction(()=>!!navigator.serviceWorker.controller,null,{timeout:20000});
  const openQuiz=async()=>{await page.getByRole('button',{name:/Offline research/}).click();const card=page.getByRole('heading',{name:'Research quiz',exact:true}).locator('../../..');await card.getByRole('button').click();await page.getByRole('button',{name:/A\. Four/}).waitFor();};
  await openQuiz();await page.goto(base+'/student/lesson/'+lesson);await page.getByRole('button',{name:/Mark Complete/}).waitFor();
  await ctx.setOffline(true);
  await page.evaluate(()=>{const original=IDBObjectStore.prototype.put;IDBObjectStore.prototype.put=function(...args){
    if(this.name==='syncQueue'){IDBObjectStore.prototype.put=original;this.transaction.abort();}
    return original.apply(this,args);
  };});
  await page.getByRole('button',{name:/Mark Complete/}).click();
  await page.getByText(/could not save your completion/).waitFor();
  const aborted=await state(page);assert.deepEqual(aborted,{queue:[],progress:0,xpRows:0});
  await page.getByRole('button',{name:/Mark Complete/}).click();await page.getByText(/Lesson Completed! Earned/).waitFor();
  await page.goto(base+'/student');await openQuiz();await page.getByRole('button',{name:/A\. Four/}).click();await page.getByRole('button',{name:'Submit Quiz'}).click();await page.getByText('Quiz Passed!').waitFor();
  await expect.poll(async()=>(await state(page)).queue.length).toBe(2);
  const before=await state(page);const persisted=await page.evaluate(()=>navigator.storage.persisted());await ctx.close();
  ctx=await launch(true);page=await ctx.newPage();await page.goto(base+'/student');const restarted=await state(page);assert.deepEqual(restarted.queue,before.queue);
  const cdp=await ctx.newCDPSession(page);
  cut=true;const started=Date.now();await ctx.setOffline(false);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions',{offline:false,latency:150,downloadThroughput:125000,uploadThroughput:32000});
  await expect.poll(async()=>(await state(page)).queue.length,{timeout:60000}).toBe(0);
  const after=await state(page);
  const rows=sql("select count(*),sum(xp_awarded) from student_xp_transactions where student_id="+owner+" and activity_id in ("+lesson+","+quiz+")");
  assert.equal(rows,'2|40');
  assert.equal(cut,false);const report={aborted,reconnectMs:Date.now()-started,droppedAcknowledgements:1,chrome:ctx.browser()?.version(),persisted,before,restarted,after,syncResponses:attempts,ledgerRows:2,ledgerXP:40};
  await writeFile(join(output,'browser.json'),JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report));
 }finally{if(ctx)await ctx.close();server.closeAllConnections();await new Promise(r=>server.close(r));}
}
