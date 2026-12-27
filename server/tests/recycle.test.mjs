import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {openDb} from '../db.mjs';
import {createDownloads} from '../downloads.mjs';
import {createOffline} from '../offline.mjs';
import {createSubscriptions} from '../subscriptions.mjs';
import {createServer} from '../http.mjs';
import {createTVAccounts} from '../tv-accounts.mjs';

const source='hongguo',group=(seriesId,ids=['a','b'],includeMerged=true)=>({source,seriesId,ids,includeMerged});
const admin={uid:1,admin:true,adult:true},writer={uid:2,admin:false,adult:false};
async function fixture(t,{huge=false,adult=false,merged=false,mixed=false}={}){
  const root=await fs.mkdtemp(path.join(tmpdir(),'ak-recycle-'));
  const db=openDb(root),dir=path.join(root,'shorts'),tasks=[],state=path.join(root,'downloads');
  await fs.mkdir(state);
  await fs.writeFile(path.join(state,'settings.json'),JSON.stringify({subdir:'shorts'}));
  const p=(season,file)=>path.join(dir,String(season),file);
  async function file(season,file,bytes){
    await fs.writeFile(p(season,file),file+season);if(bytes)await fs.truncate(p(season,file),bytes);
    const st=await fs.lstat(p(season,file));
    return {status:'done',file,bytes:st.size,modified:st.mtimeMs};
  }
  for(const season of ['1','2','3']){
    await fs.mkdir(p(season,''),{recursive:true});
    const episodes=[];
    for(const [index,epId]of ['a','b'].entries()){
      const record=merged&&season==='2'?{status:'done',file:'',inMerged:true}:
        await file(season,epId+'.mp4',huge&&!index&&season==='1'?1024**3+1:0);
      episodes.push({epId,index,number:[147,149][index],name:'第 '+[147,149][index]+' 集',...record});
    }
    const owner={source,seriesId:season,dir:p(season,''),title:'剧目'+season,adult:adult&&season==='1',
      status:'done',createdAt:1,id:'dl-s'+season+'-abcdef',episodes,merged:{status:'none',file:''}};
    if(mixed){
      if(season==='2')owner.source='hema';
      owner.library={root:dir,seriesDir:dir,seriesName:'合辑',groupId:'intended-group',season:Number(season)};
    }
    await fs.writeFile(p(season,'notes.txt'),'用户资料');
    if(merged&&season==='2')owner.merged=await file(season,'movie.mp4');
    if(merged&&season==='1')tasks.push({...owner,id:'dl-merge-abcdef',createdAt:2,mergeOnly:true,keepEpisodes:true,
      episodes:episodes.map(e=>({...e,file:'',inMerged:true})),merged:await file(season,'movie.mp4')});
    tasks.push(owner);
  }
  await fs.writeFile(path.join(state,'tasks.json'),JSON.stringify({version:1,tasks}));
  const f={db,root,dir,p,checkpoints:0,identity:{}};
  const restart=async()=>{
    f.offline?.stop();await f.downloads?.shutdown();
    f.downloads=createDownloads({dataDir:root,log(){}});
    await f.downloads.ready;
    f.offline=createOffline({dataDir:root,db,downloads:f.downloads,canManage:true,...f.identity,checkpoint:async()=>{f.checkpoints++;if(f.fail)throw Error('备份失败');}});
    await f.offline.cleanupsReady;
  };
  t.after(async()=>{f.offline?.stop();await f.downloads?.shutdown();db.close();await fs.rm(root,{recursive:true,force:true});});
  await restart();
  const call=(name,data={},user=admin)=>f.offline.recycle(name,{...data,adult:!!user.adult},user);
  const config=async (patch={},user=admin)=>{
    const {volumes:[v]}=await call('list');
    return call('settings',{volume:v.id,revision:v.revision,enabled:true,days:7,limitGiB:20,automatic:false,...patch},user);
  };
  const plan=(groups)=>f.offline.action(1,'preview',{groups});
  const confirm=({token})=>f.offline.action(1,'confirm',{token});
  const move=async groups=>confirm(await plan(groups));
  const preview=(ids,kind='restore',user=admin)=>call('preview',{ids,kind},user);
  const apply=({token},user=admin,permanent=false)=>call('apply',{token,permanent},user);
  const pressed=async (ids,kind='restore',user=admin)=>apply(await preview(ids,kind,user),user,kind==='purge');
  const ledger=()=>db.prepare('SELECT * FROM offline_recycle_records ORDER BY rowid').all();
  const listing=async ()=>(await f.offline.list(1,{view:'shelf'})).items;
  const inspect=id=>f.downloads.inspectSeries(source,id,{source,id,episodes:[{id:'a'},{id:'b'}]});
  return Object.assign(f,{restart,call,config,plan,confirm,move,preview,apply,pressed,ledger,listing,inspect});
}

test('C03.1 单集、整季、整部可恢复，重启、单独长视频与仅有长视频，用户文件和已有排除保留',async t=>{
  const f=await fixture(t,{merged:true});
  await f.config();
  const plan=await f.plan([group('1',['a'],false)]);
  assert.equal(plan.recycle.days,7);assert.equal(plan.recycle.released,0);
  await f.confirm(plan);const [one]=(await f.call('list')).items;
  assert.equal(one.count,1);assert.equal(one.bytes,6);
  await assert.rejects(f.downloads.remove('dl-s1-abcdef'),{code:'PROTECTED'});
  assert.equal((await f.inspect('1')).canceled.includes('a'),true);
  await f.move([group('1',['b'])]);await f.move([group('2',[]),group('3')]);
  await f.restart();
  for(const s of ['1','2','3']){
    assert.deepEqual(await fs.readdir(f.p(s,'')),['notes.txt']);
    assert.deepEqual((await f.inspect(s)).canceled,['a','b']);
  }
  assert.ok((await f.listing()).every(s=>!s.ready&&!s.merged));
  const list=(await f.call('list')).items;
  const season=list.find(r=>r.seriesId==='1'&&r.id!==one.id);
  await f.pressed([season.id]);
  assert.equal(await fs.readFile(f.p(1,'b.mp4'),'utf8'),'b.mp41');
  assert.equal(await fs.readFile(f.p(1,'movie.mp4'),'utf8'),'movie.mp41');
  assert.ok((await f.listing()).find(s=>s.seriesId==='1').cleaned.some(([id])=>id==='a'));
  await f.pressed([one.id]);
  await f.pressed(list.filter(item=>item.seriesId!=='1').map(item=>item.id));
  await f.restart();
  const items=await f.listing();
  assert.deepEqual(items.map(s=>s.ready).sort(),[0,2,2]);
  assert.equal(items.filter(s=>s.merged).length,2);
  assert.equal(await fs.readFile(f.p(2,'movie.mp4'),'utf8'),'movie.mp42');
  assert.equal(f.ledger().every(r=>r.state==='restored'),true);
  assert.ok(f.checkpoints>=3);
});

test('C03.1 手动排除继续阻止真实订阅补集，取消后从回收区恢复不重建订阅',async t=>{
  const f=await fixture(t);await f.config();
  await f.move([group('1')]);let attempts=0;
  const catalog={detail:async(_,id)=>({source,id,builtin:true,title:'剧目',finished:true,subscriptionComplete:true,totalEpisodes:2,episodes:[{id:'a'},{id:'b'}]})};
  const blocked=()=>{attempts++;throw Error('不得重下');};
  const sub=createSubscriptions({db:f.db,catalog,canDownload:true,downloads:{...f.downloads,create:blocked,mergeSeries:blocked}});
  try{
    await sub.save(0,{source,id:'1',fillMissing:true,mergeOnFinish:true,retryFailed:true});
    await sub.check(0,source,'1');
    assert.equal(attempts,0);
    sub.remove(0,source,'1');
    await f.pressed([f.ledger()[0].id]);assert.equal(sub.has(0,source,'1'),false);
    assert.deepEqual((await f.inspect('1')).done.sort(),['a','b']);
  }finally{sub.stop();}
});

test('C03.2 配额按同一卷计算，超限和停用、检查点失败不能绕过回收',async t=>{
  const f=await fixture(t,{huge:true});
  await f.config({limitGiB:1});
  await assert.rejects(f.move([group('1')]),/容量|上限/);
  assert.equal((await fs.lstat(f.p(1,'a.mp4'))).size,1024**3+1);
  f.fail=true;await assert.rejects(f.move([group('2')]),/备份/);f.fail=false;
  const candidate=await f.plan([group('2')]);
  await f.config({enabled:false});
  await assert.rejects(f.confirm(candidate),/暂停|停用|关闭|已变/);
  await assert.rejects(f.move([group('2')]),/暂停|停用|关闭/);
  assert.equal((await f.inspect('2')).done.length,2);
  assert.equal(f.ledger().length,0);
});

test('C03.2 到期默认不自动释放，永久清理需独立授权和确认，释放后保留排除',async t=>{
  const f=await fixture(t);
  await assert.rejects(f.config({},writer),{code:'PROTECTED'});
  await assert.rejects(f.config({automatic:true}),{code:'PROTECTED'});
  await f.config();await f.move([group('1')]);
  const [row]=f.ledger();assert.equal(row.state,'stored');
  await assert.rejects(f.preview([row.id],'purge',writer),{code:'PROTECTED'});
  const preview=await f.preview([row.id],'purge'); assert.equal(preview.count,2);
  await assert.rejects(f.apply(preview,writer,true),{code:'PROTECTED'});
  await assert.rejects(f.apply(preview),{code:'PROTECTED'});
  await f.offline.sweepRecycle(Date.now()+9*86400e3);
  assert.equal(f.ledger()[0].state,'stored');
  const result=await f.pressed([row.id],'purge');
  assert.equal(result.removedBytes,12);assert.ok(Number.isFinite(result.freeChange));
  assert.equal(f.ledger()[0].state,'purged');
  assert.deepEqual((await f.inspect('1')).canceled,['a','b']);
  await f.config({automatic:true,authorizeExpiry:true});await f.move([group('3')]);
  await f.offline.sweepRecycle(Date.now()+9*86400e3);
  assert.equal(f.ledger()[1].state,'purged');
});

test('C03.3 目标有同名文件、卷更换、硬链接与撤权都不能覆盖',async t=>{
  const f=await fixture(t,{adult:true});await f.config();await f.move([group('1',['a'],false)]);
  const [row]=f.ledger();assert.deepEqual((await f.call('list',{},writer)).items,[]);
  await assert.rejects(f.preview([row.id],'restore',writer));
  const prior=await f.preview([row.id]);
  await fs.writeFile(f.p(1,'a.mp4'),'user');
  await assert.rejects(f.apply(prior));assert.equal(await fs.readFile(f.p(1,'a.mp4'),'utf8'),'user');
  const area=path.join(f.dir,'.aikan-recycle');
  const file=(await fs.readdir(area,{recursive:true})).find(f=>f.endsWith('.asset'));
  await fs.link(path.join(area,file),f.p(2,'same.link'));
  await assert.rejects(f.preview([row.id],'purge'));
  assert.equal((await fs.readFile(f.p(2,'same.link'),'utf8')),'a.mp41');
  await fs.rename(area,area+'.old');await fs.mkdir(area);
  await assert.rejects(f.preview([row.id],'purge'));
  await assert.rejects(f.move([group('3')]));
});

test('C03.3 确认后中断，重启只按回执关闭，原文件和已移入文件分别核对',async t=>{
  const f=await fixture(t);await f.config();
  const rename=fs.rename;let moved=0;
  const mock=t.mock.method(fs,'rename',async(from,to)=>{
    await rename(from,to);
    if(to.endsWith('.asset')&&++moved===1)throw Error('模拟中断');
  });
  await assert.rejects(f.move([group('1')]));mock.mock.restore();
  assert.equal(moved,1);await f.restart();
  const [r]=f.ledger();assert.equal(r.state,'stored');
  assert.equal((await f.listing()).find(s=>s.seriesId==='1').ready,1);
  await f.pressed([r.id]);
  assert.equal((await f.inspect('1')).done.length,2);
});

test('C03.2 永久释放以实测卷可用变化记录，硬链接与替换内容均不能清空',async t=>{
  const f=await fixture(t);await f.config();await f.move([group('1',['a'],false)]);
  const [row]=f.ledger(),base=path.join(f.dir,'.aikan-recycle',row.id);
  const name=path.join(base,(await fs.readdir(base))[0]);
  const plan=await f.preview([row.id],'purge');
  const extra=f.p(2,'copy.mp4');await fs.link(name,extra);
  await assert.rejects(f.apply(plan,admin,true));assert.equal(f.ledger()[0].state,'stored');
  assert.equal((await fs.readFile(extra,'utf8')),'a.mp41');
  await fs.unlink(extra);
  await fs.writeFile(name,'XXXXXX');
  await assert.rejects(f.pressed([row.id],'purge'));assert.equal(f.ledger()[0].state,'stored');
});
test('C03.3 还原时同名文件抢先出现，原文件不动，不将无关文件当作已恢复',async t=>{
  const f=await fixture(t);await f.config();await f.move([group('1',['a'],false)]);
  const [row]=f.ledger(),file=f.p(1,'a.mp4');
  const method=fs.link;
  const interceptor=t.mock.method(fs,'link',async(from,to)=>{
    if(to===file)await fs.writeFile(to,'手工保留',{flag:'wx'});
    return method(from,to);
  });
  await assert.rejects(f.pressed([row.id]));interceptor.mock.restore();await f.restart();
  assert.equal(await fs.readFile(file,'utf8'),'手工保留');
  assert.equal(f.ledger()[0].state,'held');
  await assert.rejects(f.move([group('2')]),/待核对/);
  await assert.rejects(f.pressed([row.id],'review'));
});
test('C03.3 恢复排他链接后中断，重启保留双链接，只有再次确认才收口',async t=>{
  const f=await fixture(t);await f.config();await f.move([group('1',['a'],false)]);
  const [row]=f.ledger();
  const method=fs.link;
  const interceptor=t.mock.method(fs,'link',async(from,to)=>{
    await method(from,to);
    if(to===f.p(1,'a.mp4'))throw Error('模拟中断');
  });
  await assert.rejects(f.pressed([row.id]));interceptor.mock.restore();
  await f.restart();assert.equal(f.ledger()[0].state,'held');
  assert.equal((await fs.stat(f.p(1,'a.mp4'))).nlink,2);
  const p=await f.preview([row.id],'review');
  assert.equal(p.kind,'review');
  assert.equal((await fs.stat(f.p(1,'a.mp4'))).nlink,2);
  await f.apply(p);assert.equal(f.ledger()[0].state,'restored');
  assert.equal((await fs.stat(f.p(1,'a.mp4'))).nlink,1);
  assert.deepEqual((await f.inspect('1')).done.sort(),['a','b']);
});
test('C03.3 排除版本改变且剧目重命名，旧预览不能覆盖或撤回新排除',async t=>{
  const f=await fixture(t);await f.config();await f.move([group('1',['a'],false)]);
  const [r]=f.ledger();
  const p=await f.preview([r.id]);
  const k=JSON.stringify(['clean',source,'1','a']);
  f.db.prepare('UPDATE offline_state SET value=? WHERE k=?').run('1234',k);
  await assert.rejects(f.apply(p),/已变化/);
  assert.equal(f.db.prepare('SELECT value FROM offline_state WHERE k=?').get(k).value,'1234');
  assert.equal((await f.listing()).find(s=>s.seriesId==='1').ready,1);
});
test('C03.3 真实 HTTP 普通验证关闭时仍保护策略、永久释放和跨人回执',async t=>{
  const f=await fixture(t);const sources={get:()=>({id:source}),activeId:source,list:()=>({sources:[]})};
  const users={auth:token=>({id:token==='owner'?1:2,token})};
  const svc=createServer({sources,users,downloads:f.downloads,offline:f.offline,webDir:f.root,siteAccess:{enabled:false},token:'local-only'});
  await new Promise(ok=>svc.listen(0,'127.0.0.1',ok));
  t.after(()=>new Promise(ok=>{svc.closeAllConnections();svc.close(ok);}));
  async function req(route,body,owner=false,member='owner'){
    const r=await fetch('http://127.0.0.1:'+svc.address().port+'/api/recycle'+route,{
      method:body?'POST':'GET',headers:{'content-type':'application/json','x-auth-token':member,...(owner&&{'x-owner-token':'local-only'})},
      body:body&&JSON.stringify(body)});
    return {code:r.status,res:await r.json()};
  }
  const {res:{volumes:[v]}}=await req('');
  const conf={volume:v.id,revision:v.revision,enabled:true,days:7,limitGiB:20,automatic:false};
  assert.equal((await req('/settings',conf)).code,403);
  assert.equal((await req('/settings',conf,true)).code,200);
  await f.move([group('1')]);
  const {res:{items:[r]}}=await req('');
  assert.equal(JSON.stringify(r).includes(f.root),false);
  assert.equal((await req('/preview',{kind:'purge',ids:[r.id]})).code,403);
  const preview=await req('/preview',{kind:'restore',ids:[r.id]});
  assert.equal((await req('/apply',{token:preview.res.token},false,'other')).code,403);
  assert.equal((await req('/apply',{token:preview.res.token})).code,200);
});

test('C03/C01 家庭仅文件权限者可预览和复原，策略与永久释放仅管理员，撤权后旧预览立即失效',async t=>{
  const {createFamily}=await import('../permissions.mjs');
  const {UserStore}=await import('../users.mjs');
  const f=await fixture(t);const sources={get:id=>({id}),activeId:source,list:()=>({sources:[]})};
  const users=new UserStore(f.db),accounts=[];
  for(let uid=1;uid<=3;uid++){
    f.db.prepare('INSERT INTO users VALUES(?,?,?,?,1)').run(uid,'member'+uid,'','');
    accounts.push(users.auth(users.issueToken(uid)));
  }
  const [owner,member,child]=accounts;
  const family=createFamily({db:f.db,users,downloads:f.downloads,sources});
  family.change(owner,{action:'enable'},true);
  const role=(uid,role,grants=[])=>family.change(owner,{action:'role',uid,role,grants},true);
  role(2,'member',['files']);role(3,'child');
  const svc=createServer({sources,users,downloads:f.downloads,offline:f.offline,family,webDir:f.root,siteAccess:{enabled:false},token:'local-only'});
  await new Promise(ok=>svc.listen(0,'127.0.0.1',ok));
  t.after(()=>new Promise(ok=>{svc.closeAllConnections();svc.close(ok);}));
  const req=async(user,route='',body)=>{
    const r=await fetch('http://127.0.0.1:'+svc.address().port+'/api/recycle'+route,{
      method:body?'POST':'GET',headers:{'content-type':'application/json','x-auth-token':user.token,'x-owner-token':'local-only'},
      body:body&&JSON.stringify(body)});
    return {code:r.status,res:await r.json()};
  };
  const {res:{volumes:[v]}}=await req(owner);
  const conf={volume:v.id,revision:v.revision,enabled:true,days:7,limitGiB:20,automatic:false};
  assert.equal((await req(member,'/settings',conf)).code,403);
  assert.equal((await req(owner,'/settings',conf)).code,200);
  await f.move([group('1')]);
  assert.equal((await req(child)).code,403);
  const {res:{items:[r]}}=await req(member);
  assert.equal((await req(member,'/preview',{kind:'purge',ids:[r.id]})).code,403);
  const preview=await req(member,'/preview',{kind:'restore',ids:[r.id]});
  assert.equal(preview.code,200);
  role(2,'member');
  assert.equal((await req(member,'/apply',{token:preview.res.token})).code,403);
  assert.equal(f.ledger()[0].state,'stored');
});

test('C03/C04 双锁真实检查点与恢复对账，回收对象不拷进日备，排除版本留在备份中',async t=>{
  const {setup}=await import('./backup-fixture.mjs');
  const {createBackups}=await import('../backup.mjs');
  const f=setup(t);
  const downloads=createDownloads({dataDir:f.dataDir,log(){}});
  await downloads.ready;
  const backups=createBackups({...f.ctx,snapshot:downloads.backupWindow});
  const offline=createOffline({db:f.db,dataDir:f.dataDir,downloads,canManage:true,checkpoint:backups.checkpoint});
  try{
    await offline.cleanupsReady;
    const {volumes}=await offline.recycle('list',{},admin);
    const vol=volumes.find(v=>v.current);
    await offline.recycle('settings',{volume:vol.id,revision:vol.revision,enabled:true,days:7,limitGiB:20,automatic:false},admin);
    const {token}=await offline.action(0,'preview',{groups:[group('101',['01'],false)]});
    const result=await offline.action(0,'confirm',{token});assert.equal(result.released,0);
    assert.equal((await backups.status()).points.filter(p=>p.kind==='checkpoint').length,1);
    await backups.run();
    const [daily]=(await backups.status()).points.filter(p=>p.kind==='daily');
    const {manifest}=await backups.verify(daily.id);
    assert.equal(JSON.stringify(manifest.files).includes('.aikan-recycle'),false);
    assert.equal(manifest.audit.tables.offline_recycle_records.n,1);
    assert.equal(manifest.audit.excluded,2);
    const {items:[row]}=await offline.recycle('list',{},admin);
    const restore=await offline.recycle('preview',{kind:'restore',ids:[row.id]},admin);
    await offline.recycle('apply',{token:restore.token},admin);
    assert.equal(await fs.readFile(path.join(f.tasks[0].dir,'1.mp4'),'utf8'),'video1');
    const held=f.db.prepare('SELECT value FROM offline_state WHERE k=?');
    assert.equal(held.get(JSON.stringify(['clean','hongguo','101','148'])).value,'true');
    assert.equal(held.get(JSON.stringify(['clean','hongguo','101','01'])),undefined);
  }finally{offline.stop();await backups.stop();await downloads.shutdown();}
});

test('C03.3 注入跨卷设备号和跨卷文件系统错误，绝不拷贝回退或清除原件',async t=>{
  const f=await fixture(t);await f.config();
  const lstat=fs.lstat,rename=fs.rename;
  const device=t.mock.method(fs,'lstat',async(file,options)=>{
    const s=await lstat(file,options);
    if(options?.bigint&&file===f.p(1,'a.mp4'))s.dev+=10n;
    return s;
  });
  await assert.rejects(f.plan([group('1')]),/所在卷/);
  device.mock.restore();
  assert.equal(f.ledger().length,0);
  const fault=t.mock.method(fs,'rename',async(from,to)=>{
    if(to.endsWith('.asset'))throw Object.assign(Error('cross-volume'),{code:'EXDEV'});
    return rename(from,to);
  });
  await assert.rejects(f.move([group('1')]));fault.mock.restore();await f.restart();
  assert.equal(f.ledger()[0].state,'restored');
  assert.deepEqual((await f.inspect('1')).done.sort(),['a','b']);
  assert.equal(await fs.readFile(f.p(1,'a.mp4'),'utf8'),'a.mp41');
});

test('C03.2 同一卷多批记录到期只生成一份检查点',async t=>{
  const f=await fixture(t);await f.config({automatic:true,authorizeExpiry:true});
  await f.move([group('1')]);await f.move([group('2')]);
  const previous=f.checkpoints;await f.offline.sweepRecycle(Date.now()+9*86400e3);
  assert.equal(f.checkpoints-previous,1);
  assert.equal(f.ledger().filter(r=>r.state==='purged').length,2);
});

test('C03.3 原目录被换成符号链接，恢复被拒且不向外写入',async t=>{
  const f=await fixture(t);await f.config();await f.move([group('1')]);
  const [row]=f.ledger(),p=await f.preview([row.id]);
  await fs.rename(f.p(1,''),f.p('original',''));
  const other=path.join(f.root,'user-files');
  await fs.mkdir(other);await fs.symlink(other,f.p(1,''));
  await assert.rejects(f.apply(p),/符号链接|变化|无法核实目录/);
  assert.deepEqual(await fs.readdir(other),[]);
  assert.equal(f.ledger()[0].state,'stored');
});

test('C03.3 永久释放暂存前被替换，保留异常文件待核，不删除替换件',async t=>{
  const f=await fixture(t);await f.config();await f.move([group('1',['a'],false)]);
  const [row]=f.ledger();const original=fs.rename;
  const fault=t.mock.method(fs,'rename',async(from,to)=>{
    if(to.endsWith('.hold')){
      await original(from,from+'.held-original');await fs.writeFile(from,'用户文件');
    }
    return original(from,to);
  });
  await assert.rejects(f.pressed([row.id],'purge'));fault.mock.restore();await f.restart();
  assert.equal(f.ledger()[0].state,'held');
  const area=path.join(f.dir,'.aikan-recycle',row.id),contents=await fs.readdir(area);
  const bytes=await Promise.all(contents.map(k=>fs.readFile(path.join(area,k),'utf8')));
  assert.deepEqual(bytes.sort(),['a.mp41','用户文件']);
});


test('C03.2 到期批次观察到新增硬链接时停止，未释放其他正常文件',async t=>{
  const f=await fixture(t);await f.config({automatic:true,authorizeExpiry:true});
  await f.move([group('1')]);await f.move([group('2')]);
  const [row]=f.ledger(),base=path.join(f.dir,'.aikan-recycle',row.id);
  const object=path.join(base,(await fs.readdir(base))[0]);
  await fs.link(object,f.p(3,'user.mp4'));
  await assert.rejects(f.offline.sweepRecycle(Date.now()+9*86400e3));
  assert.equal(f.ledger().every(row=>row.state==='stored'),true);
  assert.equal((await fs.stat(object)).nlink,2);
});

test('账号平台授权同时限制回收清单、统计、预览和执行，旧预览不能跨撤权使用',async t=>{
  const f=await fixture(t);
  await f.config();
  await f.move([group('1',['a'],false)]);
  const [record]=(await f.call('list')).items;
  let platform='hema';
  const actor={...writer,adult:true,permit:id=>platform===id};
  const hidden=await f.call('list',{},actor);
  assert.deepEqual(hidden.items,[]);
  assert.equal(hidden.volumes[0].bytes,0);
  await assert.rejects(f.preview([record.id],'restore',actor),{code:'PROTECTED'});
  platform=source;
  const visible=await f.call('list',{},actor);
  assert.equal(visible.items[0].id,record.id);
  assert.equal(visible.volumes[0].bytes,record.bytes);
  const plan=await f.preview([record.id],'restore',actor);
  const ledger=f.ledger(),before=f.checkpoints;
  platform='hema';
  await assert.rejects(f.apply(plan,actor),{code:'PROTECTED'});
  assert.deepEqual(f.ledger(),ledger);
  assert.equal(f.checkpoints,before);
  assert.ok((await f.inspect('1')).canceled.includes('a'));
  await assert.rejects(fs.stat(f.p('1','a.mp4')),{code:'ENOENT'});
  platform=source;
  await f.pressed([record.id],'restore',actor);
  assert.equal(await fs.readFile(f.p('1','a.mp4'),'utf8'),'a.mp41');
});

test('跨平台并季保留身份，整剧保护仅操作明确可见季，嵌套预览与确认都复核每个来源',async t=>{
  const f=await fixture(t,{mixed:true});
  let allowed=new Set([source]);
  const guard=Object.assign(admin=>!admin,{permit:s=>allowed.has(s)});
  const call=(op,body)=>f.offline.action(2,op,body,null,null,guard);
  const mixed=[group('1',['a'],false),{...group('2',['a'],false),source:'hema'}];
  await assert.rejects(call('preview',{groups:mixed}),{code:'PROTECTED'});
  allowed.add('hema');
  const plan=await call('preview',{groups:mixed});
  allowed.delete('hema');
  await assert.rejects(call('confirm',{token:plan.token}),{code:'PROTECTED'});
  for(const s of ['1','2','3'])assert.equal(await fs.readFile(f.p(s,'a.mp4'),'utf8'),'a.mp4'+s);
  const protect=(targets,keep=true)=>call('protect',{source,seriesId:'1',whole:true,keep,targets});
  const target=season=>({source:season===2?'hema':source,seriesId:String(season),season,groupId:'intended-group'});
  const kept=async()=> (await f.listing()).filter(r=>r.keep).map(r=>r.seriesId).sort();
  await assert.rejects(protect([target(1),target(2)]),{code:'PROTECTED'});
  await assert.rejects(protect([{...target(1),season:4}]));
  await assert.rejects(protect([{...target(1),groupId:'changed'}]));
  await assert.rejects(protect([target(3)]));
  assert.deepEqual(await kept(),[]);
  await protect([target(1),target(3)]);
  assert.deepEqual(await kept(),['1','3']);
  allowed.add('hema');
  await protect([target(1),target(2),target(3)]);
  assert.deepEqual(await kept(),['1','2','3']);
  await protect([target(1),target(3)],false);
  assert.deepEqual(await kept(),['2']);
  assert.equal((await f.listing()).every(r=>r.groupId==='intended-group'),true);
});

test('已看清理沿用旧库 0 身份，新模式由主管理员替代，仍须所有个人和获授权独立电视已看',async t=>{
  const f=await fixture(t),{db}=f;
  db.exec("INSERT INTO users VALUES(1,'master','','',1),(2,'reader','','',2)");
  const k=JSON.stringify([source,'1','a']),now=Date.now(),old=now-40*86400000;
  const seen=(uid,value=true,at=old)=>db.prepare("INSERT OR REPLACE INTO offline_seen VALUES(?,?,?,?,?,?)")
    .run(uid,k,Number(value),at,value?90:45,90);
  const read=async()=> (await f.offline.list(1,{view:'season',source,seriesId:'1'})).items[0].episodes.find(e=>e.id==='a');
  const cleanable=async expected=>assert.equal((await read()).cleanable,expected);
  seen(1);seen(2);
  await cleanable(false);
  seen(0);await cleanable(true);
  seen(0,false,now);
  f.identity.primaryId=1;
  const permission=new Set([1]);
  f.identity.tvPlatform=(uid,s)=>permission.has(uid)&&s===source;
  await f.restart();
  await cleanable(true);
  assert.equal((await read()).seenAt,old);
  seen(0);seen(1,false);await cleanable(false);
  seen(1);seen(2,false);await cleanable(false);
  seen(2);
  createTVAccounts({db});
  const tv=(id,sync,platforms,owner=1,enabled=1)=>db.prepare(
    "INSERT INTO tv_accounts VALUES(?,?,?,?,0,?,?,?,'test','test',1,0,0,0)")
      .run(id,'ref'+id,owner,'screen'+id,JSON.stringify(platforms),sync,enabled);
  tv(1,1,[source]);tv(2,0,['hema']);tv(3,0,[source],2);tv(4,0,[source],1,0);
  await cleanable(true);
  tv(5,0,[source]);await cleanable(false);
  seen(-5);await cleanable(true);
  await f.config();
  const plan=await f.offline.action(1,'preview',{groups:[group('1',['a'],false)],watchedOnly:true});
  permission.add(2);
  await assert.rejects(f.confirm(plan),/观看记录|文件状态/);
  assert.equal((await fs.stat(f.p('1','a.mp4'))).size,6);
  assert.equal(f.ledger().length,0);
  seen(-3);await cleanable(true);
  db.exec("UPDATE tv_accounts SET grants='not-json' WHERE id=5");
  await cleanable(false);
  db.prepare('UPDATE tv_accounts SET grants=? WHERE id=5').run(JSON.stringify([source]));
  seen(-3,true,now);seen(0,false,now);
  await f.offline.action(1,'settings',{autoClean:true,keepDays:30});
  await f.offline.maintain();
  assert.equal(f.ledger().length,0);
  seen(-3);
  await f.offline.maintain();
  const list=(await f.call('list')).items;
  assert.equal(list.length,1);
  assert.equal(list[0].count,1);
  await f.pressed([list[0].id]);
  assert.equal(await fs.readFile(f.p('1','a.mp4'),'utf8'),'a.mp41');
  f.identity.primaryId=999;
  await f.restart();await cleanable(false);
});
