import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {acquireLibraryLock,freezeName,maintenanceName} from '../restore-lock.mjs';
import {createMaintenance,readMaintenance} from '../maintenance.mjs';

function fixture(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ak-maint-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const state={time:5,permit:true,idle:true};
  const api=createMaintenance({dataDir:dir,version:'t',idle:()=>state.idle,now:()=>state.time});
  const request={point:'point-'+randomUUID(),choices:[{id:'dl-test-123456',label:'合成样本 · 第 1 季'}],
    session:randomUUID(),permit:()=>state.permit};
  const prepare=()=>api.prepare(request);
  function start(code){return api.enter({id:request.point,session:request.session,code,confirm:true});}
  const marker=path.join(dir,maintenanceName);
  return {dir,marker,state,api,request,prepare,start};
}

test('进入恢复前须复核时效、当次会话、片库归属及空闲状态；异议时不写交接记录',t=>{
  const {state,api,request,prepare,start,marker}=fixture(t);
  const first=prepare(),next=prepare();
  assert.throws(()=>start(first.code),{code:'PROTECTED'});
  for(const patch of [{confirm:false},{id:'point-'+randomUUID()},{session:randomUUID()}]){
    assert.throws(()=>api.enter({id:request.point,session:request.session,confirm:true,code:next.code,...patch}),{code:'PROTECTED'});
  }
  state.idle=false;assert.throws(()=>start(next.code),{code:'BUSY'});
  state.idle=true;state.permit=false;assert.throws(()=>start(next.code),{code:'PROTECTED'});
  state.permit=true;state.time=next.expires;assert.throws(()=>start(next.code),{code:'PROTECTED'});
  assert(!fs.existsSync(marker));assert(!api.closing);
});

test('重启后只读本次交接文件，禁止明文凭据、跳过冻结、换版放行和重复进入',t=>{
  const {dir,api,request,prepare,start,marker}=fixture(t);
  const {code}=prepare();assert.equal(readMaintenance(dir,'t'),null);
  assert.deepEqual(start(code),{restarting:true});
  const content=fs.readFileSync(marker,'utf8');
  assert(!content.includes(code)&&!content.includes(request.session)&&api.closing);
  assert.throws(()=>start(code),{code:'PROTECTED'});
  assert.throws(()=>acquireLibraryLock(dir),{code:'PROTECTED'});
  assert.throws(()=>readMaintenance(dir,'other'),{code:'PROTECTED'});
  const boot=readMaintenance(dir,'t');
  assert.deepEqual(boot.control,{point:request.point,choices:request.choices});
  assert(!boot.authenticate(request.session)&&boot.authenticate(code));
  const frozen=path.join(dir,freezeName);
  fs.writeFileSync(frozen,'{}');assert.throws(()=>boot.leave(),{code:'PROTECTED'});
  fs.unlinkSync(frozen);boot.leave();
  assert(!fs.existsSync(marker));acquireLibraryLock(dir)();
});

test('交接被截断、替换、链接或扩大读取权限时保持阻止状态',t=>{
  const {dir,marker,prepare,start}=fixture(t);
  start(prepare().code);
  const boot=readMaintenance(dir,'t');
  const other=marker+'.copy';
  fs.renameSync(marker,other);fs.copyFileSync(other,marker);
  assert.throws(()=>boot.leave(),{code:'PROTECTED'});
  fs.chmodSync(marker,0o644);
  assert.throws(()=>readMaintenance(dir,'t'),{code:'PROTECTED'});
  fs.chmodSync(marker,0o600);fs.writeFileSync(marker,'{');
  assert.throws(()=>readMaintenance(dir,'t'),{code:'PROTECTED'});
  fs.unlinkSync(marker);fs.symlinkSync(other,marker);
  assert.throws(()=>readMaintenance(dir,'t'),{code:'PROTECTED'});
  assert(fs.existsSync(other));
});
