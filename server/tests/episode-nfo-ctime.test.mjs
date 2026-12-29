// 用合成片库和真实独占句柄核对发布流程，只改变本次文件的读取结果。
import test from 'node:test';
import assert from 'node:assert/strict';
import {constants} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fixture} from './field-editor-fixture.mjs';

const draft=file=>typeof file==='string'&&/^\.aikan-nfo-[\da-f-]{36}\.tmp$/.test(path.basename(file));

async function prepare(t,{before=false,atReader=false,change,late,wrong,stable=false}={}){
  const a=await fixture();t.after(()=>a.clean());
  const task=a.current(),target=path.join(task.dir,task.episodes[0].file).replace(/[.]mp4$/,'.nfo');
  const invoke=(op,body)=>a.invoke('episodenfo'+op,body,0,()=>true);
  const p=await invoke('preview',{}),apply=()=>invoke('apply',{token:p.token});
  const open=fs.open,ls=fs.lstat;
  // 原有身份和时钟异常改为注入临时文件，发布后的链接变化由专用测试覆盖。
  let published=false;
  const link=fs.link;
  t.mock.method(fs,'link',async(...args)=>{await link(...args);published=true;});
  let writer,synced=false,started=false,creates=0,writes=0,opens=0,reads=0,originals=0;
  function flags(st){
    if(published||stable||!started||typeof st.ctimeNs!=='bigint'||atReader&&!opens)return st;
    const extra=opens===3?late?.(st):change?.(st);
    return Object.assign(Object.create(Object.getPrototypeOf(st)),st,{ctimeNs:st.ctimeNs+1n},extra);
  }
  t.mock.method(fs,'lstat',async(file,...args)=>{
    const st=await ls(file,...args);
    if(published||!draft(file))return st;
    if(before&&writer&&!synced&&typeof st.ctimeNs==='bigint')st.ctimeNs++;
    return flags(st);
  });
  t.mock.method(fs,'open',async(file,mode,...args)=>{
    const h=await open(file,mode,...args);
    if(published||!draft(file))return h;
    const creating=!!(mode&constants.O_EXCL);
    if(creating){
      writer=h;creates++;
      const write=h.writeFile.bind(h),sync=h.sync.bind(h);
      h.writeFile=async(...args)=>{writes++;return write(...args);};
      h.sync=async()=>{await sync();synced=true;};
    }else{
      opens++;
      assert(writer.fd>=0);
    }
    const stat=h.stat.bind(h),read=h.read.bind(h);
    h.stat=async(...args)=>{
      const st=await stat(...args);
      if(creating&&synced&&!started){started=true;return st;}
      return flags(st);
    };
    h.read=async(...args)=>{
      assert(writer.fd>=0);
      const result=await read(...args);
      const n=creating?'original'+(++originals):'path'+(++reads);
      if(wrong===n)result.buffer[0]^=1;
      return result;
    };
    return h;
  });
  return {apply,async check(done=false){
    assert.equal(creates,1);assert.equal(writes,before?0:1);assert.equal(writer.fd,-1);
    if(done)assert.equal(await fs.readFile(target,'utf8'),p.sample);
    else await assert.rejects(fs.stat(target),{code:'ENOENT'});
    await assert.rejects(apply(),/预览已过期或无效/);
    assert.equal((await invoke('preview',{})).existing,done?1:0);
    return {reads,opens,originals};
  }};
}
test('新建 NFO 指纹稳定时只独立读一次，不做额外核对',async t=>{
  const {apply,check}=await prepare(t,{stable:true});
  assert.equal((await apply()).created,1);
  assert.deepEqual(await check(true),{reads:1,opens:1,originals:0});
});
for(const atReader of [false,true]){
  test('独占新建 NFO 的'+(atReader?'复核句柄':'目录项')+'首次 ctime 收敛，保留原句柄两次核对内容，另开两次读回',async t=>{
    const {apply,check}=await prepare(t,{atReader});
    assert.equal((await apply()).created,1);
    assert.deepEqual(await check(true),{reads:3,opens:3,originals:2});
  });
}
const stopped={code:'PROTECTED',message:/已核实 0 份/};
for(const key of ['dev','ino','size','mtimeNs','mode','uid','gid','nlink','birthtimeNs','ctimeNs']){
  test('新建 NFO 首次检查遇 '+key+' 不符或时间倒退仍停止，保留文件不重写',async t=>{
    const {apply,check}=await prepare(t,{change:s=>({[key]:s[key]+(key==='ctimeNs'?-1n:1n)})});
    await assert.rejects(apply(),stopped);
    assert.equal((await check()).opens,0);
  });
}
for(const wrong of ['original1','original2','path1','path2','path3']){
  test('新建 NFO 任何一次读回内容不符均保留现场并停止 '+wrong,async t=>{
    const {apply,check}=await prepare(t,{wrong});
    await assert.rejects(apply(),stopped);
    await check();
  });
}
for(const [label,params] of [
  ['写入前 ctime 前进后又回退',{before:true}],['末次 ctime 继续增长',{late:s=>({ctimeNs:s.ctimeNs+2n})}],
  ['末次 mtime 改变',{late:s=>({mtimeNs:s.mtimeNs+1n})}]
]){
  test('独占新建 NFO 保护 '+label,async t=>{
    const {apply,check}=await prepare(t,params);
    await assert.rejects(apply(),stopped);
    await check();
  });
}

// 刚创建的文件仍为零字节。由目录项先呈现新 ctime，后续所有读数必须一致。
async function empty(t,{change,late,dirChange=false,wrong,revoked=false,drift}={}){
  const a=await fixture();t.after(()=>a.clean());
  const task=a.current(),target=path.join(task.dir,task.episodes[0].file).replace(/[.]mp4$/,'.nfo');
  const invoke=(op,body)=>a.invoke('episodenfo'+op,body,0,()=>!revoked||!opens);
  const open=fs.open,ls=fs.lstat;
  let writer,observed=false,writes=0,creates=0,opens=0,paths=0,originals=0;
  let folder,dirChecks=0,held=0,fresh=0,videos=0;
  const p=await invoke('preview',{}),apply=()=>invoke('apply',{token:p.token});
  function advance(st,first=false){
    if(!observed||writes||typeof st.ctimeNs!=='bigint')return st;
    const extra=first?change?.(st):opens===2?late?.(st):null;
    return Object.assign(Object.create(Object.getPrototypeOf(st)),st,{ctimeNs:st.ctimeNs+(drift?0n:1n)},extra);
  }
  t.mock.method(fs,'lstat',async(file,...args)=>{
    const st=await ls(file,...args);
    if(file===task.dir&&dirChange&&observed&&!writes&&typeof st.ino==='bigint')st.ino++;
    if(file===task.dir&&drift&&writer?.fd>=0&&!writes&&typeof st.ino==='bigint'){
      dirChecks++;
      if(dirChecks===1||drift==='persistent'||drift==='late'&&opens===2)st.ino++;
      if(drift==='link'&&dirChecks===1)st.isDirectory=()=>false;
    }
    if(!draft(file)||!writer||writes||typeof st.ctimeNs!=='bigint')return st;
    const first=!observed;observed=true;
    return advance(st,first);
  });
  t.mock.method(fs,'open',async(file,mode,...args)=>{
    const h=await open(file,mode,...args);
    if(drift&&file===task.dir&&(mode&constants.O_DIRECTORY)){
      if(!writer)folder=h;
      const stat=h.stat.bind(h);
      h.stat=async(...args)=>{
        const st=await stat(...args);
        if(writer?.fd>=0&&!writes){
          assert(folder.fd>=0);
          if(h===folder)held++;else fresh++;
          if((drift==='held'&&h===folder)||(drift==='fresh'&&h!==folder))st.ino++;
          if(drift==='permission'&&h!==folder)st.mode^=1n;
          if(drift==='link-count'&&h!==folder)st.nlink++;
        }
        return st;
      };
    }
    if(drift&&writer?.fd>=0&&!writes&&file===path.join(task.dir,task.episodes[0].file)){
      const stat=h.stat.bind(h);
      h.stat=async(...args)=>{
        const st=await stat(...args);
        if(typeof st.ino==='bigint'){
          videos++;
          if(drift==='video')st.ino++;
        }
        return st;
      };
    }
    if(!draft(file)||writes)return h;
    const creating=!!(mode&constants.O_EXCL);
    if(creating){
      creates++;writer=h;
      const write=h.writeFile.bind(h);
      h.writeFile=async(...args)=>{writes++;return write(...args);};
    }else{
      assert(writer.fd>=0);opens++;
    }
    const stat=h.stat.bind(h),read=h.read.bind(h);
    h.stat=async(...args)=>advance(await stat(...args));
    h.read=async(...args)=>{
      const result=await read(...args);
      if(!writes){
        assert(writer.fd>=0);assert.equal(args[2],1);assert.equal(args[3],0);
        const name=creating?'original'+(++originals):'path'+(++paths);
        if(name===wrong)result.bytesRead=1;
      }
      return result;
    };
    return h;
  });
  return {apply,async check(done=false){
    assert.equal(creates,1);assert.equal(writes,done?1:0);assert.equal(writer.fd,-1);
    if(done)assert.equal(await fs.readFile(target,'utf8'),p.sample);
    else await assert.rejects(fs.stat(target),{code:'ENOENT'});
    if(!revoked){
      await assert.rejects(apply(),/预览已过期或无效/);
      assert.equal((await invoke('preview',{})).existing,done?1:0);
    }
    return {opens,paths,originals,dirChecks,held,fresh,videos};
  }};
}
test('独占新建零字节 NFO 仅 ctime 单向收敛，复核原句柄和两次独立打开的 EOF 后首次写入',async t=>{
  const {apply,check}=await empty(t);
  assert.equal((await apply()).created,1);
  const result=await check(true);
  assert.equal(result.opens,2);assert.equal(result.paths,2);assert(result.originals>=2);
});
test('创建后首次目录标识波动，仅同一个原目录、原分集和独占空文件稳定才首次写入',async t=>{
  const {apply,check}=await empty(t,{drift:'once'});
  assert.equal((await apply()).created,1);
  const r=await check(true);
  assert(r.dirChecks>=3&&r.held>=3&&r.fresh>=2&&r.videos>=2);
  assert.equal(r.opens,2);assert.equal(r.paths,2);assert(r.originals>=2);
});
for(const [label,params] of [
  ['目录持续不符',{drift:'persistent'}],['目录复核后再次变化',{drift:'late'}],
  ['目录变成链接',{drift:'link'}],['原目录句柄变化',{drift:'held'}],
  ['另开目录不符',{drift:'fresh'}],['目录权限变化',{drift:'permission'}],
  ['创建后目录链接数再次变化',{drift:'link-count'}],
  ['原分集变化',{drift:'video'}],['空文件同时出现 ctime 差异',{change:st=>({ctimeNs:st.ctimeNs+1n})}],
  ['目标被替换',{change:st=>({ino:st.ino+1n})}],['目标增加链接',{late:()=>({nlink:2n})}],
  ['原文件出现字节',{wrong:'original1'}],['另开文件出现字节',{wrong:'path2'}],
  ['写前权限被撤销',{revoked:true}]
]){
  test('首次目录标识波动后拒绝写入，'+label,async t=>{
    const {apply,check}=await empty(t,{drift:'once',...params});
    await assert.rejects(apply(),stopped);
    const result=await check();
    assert(result.dirChecks>=1);
  });
}
for(const key of ['dev','ino','size','mtimeNs','mode','uid','gid','nlink','birthtimeNs','ctimeNs']){
  test('独占空文件写前拒绝 '+key+' 不符或回退，不重建、不写入',async t=>{
    const {apply,check}=await empty(t,{change:s=>({[key]:s[key]+(key==='ctimeNs'?-1n:1n)})});
    await assert.rejects(apply(),stopped);
    assert.equal((await check()).opens,0);
  });
}
for(const [label,params] of [
  ['目录身份变化',{dirChange:true}],['权限被撤销',{revoked:true}],
  ['原句柄非空',{wrong:'original1'}],['独立读非空',{wrong:'path2'}],
  ['复核遇到链接',{late:s=>({nlink:2n})}],['复核遇到替换',{late:s=>({ino:s.ino+1n})}],
  ['复核遇到符号链接',{late:()=>({isFile:()=>false})}],
  ['复核时间继续变化',{late:s=>({ctimeNs:s.ctimeNs+2n})}]
]){
  test('独占空文件在写前复核期间停止且正式名仍空缺，'+label,async t=>{
    const {apply,check}=await empty(t,params);
    await assert.rejects(apply(),stopped);
    await check();
  });
}
