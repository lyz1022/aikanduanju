import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync,mkdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SourceManager} from '../sources/manager.mjs';
import {openDb} from '../db.mjs';
import {UserStore} from '../users.mjs';
import {createAccountAccess} from '../account-access.mjs';
import {createSubscriptions} from '../subscriptions.mjs';
import {createPlayMetrics} from '../play-metrics.mjs';

const archived='niuniu';
function fixture(t){
  const dataDir=mkdtempSync(join(tmpdir(),'aikan-retire-'));
  const db=openDb(dataDir);
  t.after(()=>{db.close();rmSync(dataDir,{recursive:true,force:true});});
  return {db,dataDir};
}

test('归档从注册表移除旧镜像脚本与同 ID 本地副本，旧选择仅读取，更新和重新导入均受限',async t=>{
  const {dataDir}=fixture(t);
  const builtinDir=join(dataDir,'builtin'),userDir=join(dataDir,'sources');
  for(const dir of [builtinDir,userDir])mkdirSync(dir);
  const config=join(dataDir,'config.json'),text=JSON.stringify({activeId:archived,other:'保留'});
  writeFileSync(config,text);
  const code='const meta={id:"niuniu",name:"历史源",version:"1.1.1"}; var spider={meta, home(){},category(){},detail(){},play(){},search(){}};';
  for(const file of [join(builtinDir,'old.js'),join(userDir,'custom.js')])writeFileSync(file,code);
  const m=new SourceManager({builtinDir,dataDir,disabledSources:''});
  try{
    m.scan();
    assert.equal(m.list().active,'hongguo');
    assert.equal(m.get(archived),null);
    assert.throws(()=>m.setActive(archived),{code:'NOT_FOUND'});
    await assert.rejects(m.install({code}),{code:'PROTECTED'});
    await assert.rejects(m.checkUpdate(archived),{code:'NOT_JS'});
    assert.deepEqual(m.logs(archived),[]);
    assert.equal(readFileSync(config,'utf8'),text);
    assert.equal(readFileSync(join(userDir,'custom.js'),'utf8'),code);
  }finally{m.close();}
});

test('旧授权不显示，调整其他平台后仍留在原账号，新授予被拒绝',t=>{
  const {db}=fixture(t);
  const sources={list:()=>({sources:[{id:'hongguo'},{id:'hema'}]})};
  const access=createAccountAccess({db,users:new UserStore(db),sources});
  const admin=access.auth(access.login('admin','adminadmin').token);
  const change=body=>access.change(admin,{revision:access.revision(),...body});
  const {uid}=change({action:'create',role:'member',username:'reader',password:'only-local-123',platforms:['hongguo']});
  db.prepare('UPDATE family_accounts SET platforms=? WHERE uid=?').run(JSON.stringify(['hongguo',archived]),uid);
  assert.deepEqual(access.profile(uid).platforms,['hongguo']);
  assert.throws(()=>change({action:'update',uid,platforms:[archived]}),{code:'BAD_INPUT'});
  change({action:'update',uid,platforms:['hema']});
  assert.deepEqual(access.profile(uid).platforms,['hema']);
  const grants=JSON.parse(db.prepare('SELECT platforms FROM family_accounts WHERE uid=?').get(uid).platforms);
  assert.deepEqual(grants.sort(),['hema',archived]);
});

test('旧订阅保留且不再唤醒，满一页的过期记录不挡现役平台巡检',async t=>{
  const {db}=fixture(t);
  const requests=[];
  const sub=createSubscriptions({db,now:()=>2000000,downloads:{async inspectSeries(){
    return {done:[],failed:[],canceled:[],active:false,merged:false};
  }},catalog:{async detail(source,id){
    requests.push(source);
    return {source,id,title:'含牛牛二字的其他剧',episodes:[{id:'1'}],finished:false};
  }}});
  try{
    for(let i=1;i<=17;i++)await sub.save(0,{source:'hema',id:String(i),fillMissing:false});
    db.prepare("UPDATE subscriptions SET source=?, next_check=1 WHERE vod_id<>'17'").run(archived);
    db.exec("UPDATE subscriptions SET next_check=2 WHERE vod_id='17'");
    const old=db.prepare('SELECT * FROM subscriptions WHERE source=? ORDER BY vod_id');
    const before=old.all(archived);
    requests.length=0;
    sub.retryStarted(archived,'1');
    await sub.scan();
    assert.deepEqual(requests,['hema']);
    assert.deepEqual(sub.list(0).map(t=>t.source),['hema']);
    await assert.rejects(sub.save(0,{source:archived,id:'1'}),{code:'PROTECTED'});
    assert.equal(before.length,16);
    assert.deepEqual(old.all(archived),before);
  }finally{sub.stop();}
});

test('播放统计不展示已归档平台或归入其他平台，保留原聚合记录',t=>{
  const {db}=fixture(t);
  const metrics=createPlayMetrics({db});
  try{
    const data={epoch:metrics.config().epoch,route:'direct',kind:'frame',ms:40};
    metrics.sample({...data,source:'hema'});
    db.prepare('UPDATE play_metric_counts SET source=?').run(archived);
    assert.equal(metrics.sample({...data,source:archived}).accepted,false);
    assert.deepEqual(metrics.report({adult:true}).rows,[]);
    assert.equal(db.prepare('SELECT sum(n) AS n FROM play_metric_counts WHERE source=?').get(archived).n,1);
  }finally{metrics.stop();}
});
