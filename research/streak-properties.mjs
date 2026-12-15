import {createRequire} from 'node:module';
import {spawnSync} from 'node:child_process';
import {delimiter} from 'node:path';
import {writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const fc=createRequire(new URL('../frontend/package.json',import.meta.url))('fast-check');
const seed=20261206;
const traces=fc.sample(fc.array(fc.integer({min:0,max:60}),{maxLength:180}),{seed,numRuns:1000});
const lines=traces.flatMap(trace=>[trace,[...trace,...trace].reverse()]);
const proc=spawnSync('java',['-cp',['backend/target/classes','backend/target/test-classes'].join(delimiter),'StreakStudy','properties'],{input:lines.map(t=>t.join(',')).join('\n')+'\n',encoding:'utf8'});
if(proc.status!==0)throw Error(proc.stderr);
const output=proc.stdout.trim().split(/\r?\n/);
assert.equal(output.length,lines.length);
for(const [i,trace] of lines.entries()){
 const calendar=new Set(trace);let run=0,last=0,best=0;
 for(let day=0;day<=60;day++){run=calendar.has(day)?run+1:0;if(run)last=run;best=Math.max(best,run);}
 assert.equal(output[i],last+','+best);
}
writeFileSync('research/results/streak-properties.json',JSON.stringify({seed,generated:traces.length,evaluations:lines.length,failures:0},null,2)+'\n');
