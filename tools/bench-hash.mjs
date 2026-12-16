import {execFileSync, spawnSync} from 'node:child_process';
import fs from 'node:fs'; import crypto from 'node:crypto';
const list = fs.readFileSync('/tmp/bf-list0').toString().split('\0').filter(Boolean);
async function nodeHash(paths, conc){
  const out=new Map(); let i=0;
  async function worker(){ while(i<paths.length){ const p=paths[i++];
    const h=crypto.createHash('sha256');
    for await (const c of fs.createReadStream(p)) h.update(c);
    out.set(p,h.digest('hex')); } }
  await Promise.all(Array.from({length:conc},worker)); return out;
}
for (const conc of [1,4,8]) {
  const t=Date.now(); const r=await nodeHash(list,conc);
  console.log(`node conc=${conc}: ${Date.now()-t} ms, ${r.size} files, sample ${[...r.values()][0].slice(0,12)}`);
}
for (let run=0;run<3;run++){
  const t=Date.now();
  const r=spawnSync('./bin/backupforge-hash',[],{input:fs.readFileSync('/tmp/bf-list0'),maxBuffer:64e6});
  const lines=r.stdout.toString().trim().split('\n');
  console.log(`rust run${run}: ${Date.now()-t} ms, ${lines.length} lines, sample ${JSON.parse(lines[0]).hash.slice(0,12)}`);
}
// correctness cross-check
const node=await nodeHash(list,4);
const r=spawnSync('./bin/backupforge-hash',[],{input:fs.readFileSync('/tmp/bf-list0'),maxBuffer:64e6});
let bad=0; for(const l of r.stdout.toString().trim().split('\n')){const o=JSON.parse(l); if(node.get(o.path)!==o.hash) bad++;}
console.log('mismatches:',bad,'of',list.length);
// known vectors
fs.writeFileSync('/tmp/bf-empty',''); fs.writeFileSync('/tmp/bf-abc','abc');
const v=spawnSync('./bin/backupforge-hash',[],{input:Buffer.from('/tmp/bf-empty\0/tmp/bf-abc\0')});
console.log(v.stdout.toString());
