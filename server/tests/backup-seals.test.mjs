import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {setup} from './backup-fixture.mjs';
import {createBackups} from '../backup.mjs';

function start(t){
  const f=setup(t),api=createBackups({...f.ctx,log:()=>{}});
  t.after(()=>api.stop());
  return api;
}

// 先让同一文件句柄与路径一致地读到较早的 ctime，扫描后才同步到真实值。
// 数据、摘要、目录、数据库检查及发布走正式实现，夹具仅位于本机临时目录。
function lag(t,name,{published=false,change,second,third,firstOnly=false}={}){
  const open=fs.open,ls=fs.lstat;
  const matches=p=>typeof p==='string'&&p.includes(published?'/point-':'/.stage-point-')&&path.basename(p)===name;
  let reads=0,after=false;
  const early=st=>Object.assign(Object.create(Object.getPrototypeOf(st)),st,
    {ctimeNs:st.ctimeNs-1_000_000_000n},change?.(st));
  t.mock.method(fs,'lstat',async(p,...args)=>{
    const st=await ls(p,...args);
    return matches(p)&&reads===1&&!after&&typeof st.ctimeNs==='bigint'?early(st):st;
  });
  t.mock.method(fs,'open',async(p,...args)=>{
    if(typeof p==='string'&&p.includes('/payload/')&&reads===1)after=true;
    if(!matches(p)||typeof args[0]!=='number')return open(p,...args);
    if(++reads===2)await second?.(p);
    if(reads===3)await third?.(p);
    const h=await open(p,...args);
    if(reads===1){
      const stat=h.stat.bind(h),close=h.close.bind(h);
      h.stat=async(...args)=>early(await stat(...args));
      h.close=async()=>{await close();if(firstOnly)after=true;};
    }
    return h;
  });
  return ()=>reads;
}

for(const name of ['manifest.json','READY']){
  const stage=name==='READY'?'point-ready':'point-manifest';
  test('新备份 '+name+' 仅 ctime 延迟后必须独立复核两次',async t=>{
    const api=start(t),seen=lag(t,name);
    const point=await api.run();
    assert.equal(seen(),3);
    assert.equal((await api.verify(point.id)).digest,point.digest);
  });
  test('新检查点 '+name+' 初次读回后时间同步也需要完整复核',async t=>{
    const api=start(t),seen=lag(t,name,{firstOnly:true});
    const point=await api.checkpoint();
    assert.equal(seen(),3);
    assert.equal((await api.verify(point.id)).digest,point.digest);
  });
  test('已发布点 '+name+' 的 ctime 变化继续拒绝',async t=>{
    const api=start(t),point=await api.run(),seen=lag(t,name,{published:true});
    await assert.rejects(api.verify(point.id),{code:'PROTECTED'});
    assert.equal(seen(),1);
  });
  test(name+' 复核超时不再重试或发布，迟到的读回不改变失败状态',async t=>{
    const api=start(t),timer=setTimeout;
    t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>timer(fn,ms===5000?5:ms,...args));
    const seen=lag(t,name,{second:()=>new Promise(resolve=>timer(resolve,30))});
    await assert.rejects(api.run(),{code:'PROTECTED'});
    await new Promise(resolve=>timer(resolve,50));
    const state=await api.status();
    assert.equal(seen(),2);
    assert.equal(state.points.length,0);
    assert.equal(state.lastFailure.code,'TIMEOUT');
    assert.equal(state.lastFailure.stage,stage);
  });
  for(const key of ['ctimeNs','dev','ino','size','mtimeNs','uid','gid','birthtimeNs','mode','nlink']){
    test('新备份 '+name+' 拒绝 '+key+' 异常，阶段单列，保留现场',async t=>{
      const api=start(t);
      lag(t,name,{change:st=>({[key]:st[key]+1n})});
      await assert.rejects(api.run(),{code:'PROTECTED'});
      const state=await api.status();
      assert.equal(state.points.length,0);
      assert.equal(state.lastFailure.stage,stage);
      assert.equal(state.lastFailure.cleanupCode,'PROTECTED');
    });
  }
  for(const [type,action] of Object.entries({
    '换成同内容新文件':async p=>{await fs.copyFile(p,p+'.new');await fs.rename(p+'.new',p);},
    '增加硬链接':p=>fs.link(p,p+'.linked'),
    '原位覆盖内容':async p=>{const b=await fs.readFile(p);b[0]^=1;await fs.writeFile(p,b);},
    '更换父目录':async p=>{
      const dir=path.dirname(p);await fs.rename(dir,dir+'.old');await fs.mkdir(dir,{mode:0o700});
      await fs.rename(path.join(dir+'.old',name),p);
    }
  })){
    test(name+' 第二次复查时'+type+'一律不发布',async t=>{
      const api=start(t),seen=lag(t,name,{third:action});
      await assert.rejects(api.run(),{code:'PROTECTED'});
      assert.equal(seen(),3);
      assert.equal((await api.status()).lastFailure.stage,stage);
    });
  }
}

test('复核 READY 时清单遭到替换不能发布',async t=>{
  const api=start(t);
  lag(t,'READY',{third:async p=>{
    const file=path.join(path.dirname(p),'manifest.json');
    await fs.copyFile(file,file+'.new');await fs.rename(file+'.new',file);
  }});
  await assert.rejects(api.run(),{code:'PROTECTED'});
  assert.equal((await api.status()).lastFailure.stage,'point-manifest');
});

test('数据库查账失败仍单独标记 point-database',async t=>{
  const api=start(t),open=fs.open;
  let reading=false,changed=false;
  t.mock.method(fs,'open',async(p,...args)=>{
    const h=await open(p,...args);
    if(typeof p!=='string'||!p.includes('/.stage-point-')||typeof args[0]!=='number')return h;
    if(p.endsWith('/manifest.json'))reading=true;
    if(reading&&p.endsWith('/payload/hongguo.db')){
      const close=h.close.bind(h);
      h.close=async()=>{await close();await fs.writeFile(p,'invalid database');changed=true;};
    }
    return h;
  });
  await assert.rejects(api.run(),{code:'PROTECTED'});
  assert.ok(changed);
  assert.equal((await api.status()).lastFailure.stage,'point-database');
});
