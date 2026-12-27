import fs from 'node:fs/promises'
import assert from 'node:assert/strict'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {test} from 'node:test'
import {migrationV2Fixture}from './migration-v2-ui-smoke.mjs'
for(const scenario of ['pin','replaced','modified','alias','old-index-changed']){
 test('索引发布时的文件身份保护 '+scenario,async t=>{
  const base=await fs.realpath(tmpdir())
  const root=await fs.mkdtemp(path.join(base,'aikan-v216-'))
  t.after(async()=>{assert(path.dirname(root)===base&&path.basename(root).startsWith('aikan-v216-'));await fs.rm(root,{recursive:true})})
  const f=await migrationV2Fixture(root)
  const d=await f.start()
  const {source,id}=f.cases[0]
  const plan=await d.previewArchiveV2(source,id)
  const original=await fs.readFile(f.stateFile)
  let observed=false,writer,file,renamed=false
  const {open,rename}=fs
  fs.open=async function(p,flags,...rest){
   if(p.startsWith(f.stateFile+'.')&&p.endsWith('.tmp')&&flags==='wx+'){
    file=p;writer=await open(p,flags,...rest);return writer
   }
   if(p===file&&!observed){
    observed=true
    if(scenario==='modified')await fs.writeFile(p,'rejected')
    if(scenario==='replaced'){const a=await fs.readFile(p);await rename(p,p+'.other');await fs.writeFile(p,a,{flag:'wx'})}
    if(scenario==='alias')await fs.link(p,p+'.other')
    if(scenario==='old-index-changed'){await rename(f.stateFile,f.stateFile+'.saved');await fs.writeFile(f.stateFile,original,{flag:'wx'})}
   }
   return open(p,flags,...rest)
  }
  fs.rename=async function(p,to){
   if(p===file){
    assert.equal(scenario,'pin')
    const a=await writer.stat({bigint:true}),b=await fs.lstat(p,{bigint:true})
    assert.equal(a.ino,b.ino);assert.equal(a.dev,b.dev);renamed=true
   }
   return rename(p,to)
  }
  try{
   const applying=d.applyArchiveV2(source,id,plan.revision)
   if(scenario==='pin')assert.equal((await applying).status,'migrated')
   else{await assert.rejects(applying,{code:'PROTECTED'});assert.deepEqual(await fs.readFile(f.stateFile),original)}
  }finally{fs.open=open;fs.rename=rename}
  assert(observed);assert.equal(renamed,scenario==='pin')
 })
}

for(const scenario of ['ctime-before','ctime-within','permissions','unstable']){
 test('索引时间和权限变化处理 '+scenario,async t=>{
  const base=await fs.realpath(tmpdir())
  const root=await fs.mkdtemp(path.join(base,'aikan-v216-'))
  t.after(()=>fs.rm(root,{recursive:true}))
  const f=await migrationV2Fixture(root),d=await f.start(),{source,id}=f.cases[0]
  const plan=await d.previewArchiveV2(source,id),original=await fs.readFile(f.stateFile)
  let observed=0,file,writes=0
  const open=fs.open
  fs.open=async function(p,flags,...rest){
   const h=await open(p,flags,...rest)
   if(p.startsWith(f.stateFile+'.')&&p.endsWith('.tmp')&&flags==='wx+'){
    file=p;writes++
    const stat=h.stat.bind(h)
    let calls=0
    h.stat=async o=>{
     const x=await stat(o)
     if(scenario==='ctime-before'&&!calls++)x.ctimeNs-=100n
     return x
    }
   }else if(p===file){
    observed++
    const stat=h.stat.bind(h)
    h.stat=async o=>{
     const x=await stat(o)
     if(scenario==='ctime-within'&&observed===1||scenario==='unstable')x.ctimeNs-=50n
     if(scenario==='permissions')x.mode^=4n
     return x
    }
   }
   return h
  }
  try{
   const p=d.applyArchiveV2(source,id,plan.revision)
   if(scenario.startsWith('ctime-'))assert.equal((await p).status,'migrated')
   else{await assert.rejects(p,{code:'PROTECTED'});assert.deepEqual(await fs.readFile(f.stateFile),original)}
  }finally{fs.open=open}
  assert.equal(writes,1);assert.equal(observed,['unstable','ctime-within'].includes(scenario)?2:1)
 })
}
