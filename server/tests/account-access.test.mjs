import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readdirSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {openDb} from '../db.mjs';
import {UserStore} from '../users.mjs';
import {createFamily} from '../permissions.mjs';
import {createAccountAccess} from '../account-access.mjs';
import {createTVAccounts} from '../tv-accounts.mjs';
import {createPlaySessions} from '../play-sessions.mjs';

const initial='adminadmin', secret='only-local-123', changed='replaced-456';
function fixture(t) {
  const dataDir=mkdtempSync(join(tmpdir(),'account-access-'));
  const db=openDb(dataDir),users=new UserStore(db);
  t.after(()=>{db.close();rmSync(dataDir,{recursive:true,force:true});});
  const entries=[{id:'__all'},{id:'hongguo',name:'红果'},{id:'hema'},{id:'huangtao'},{id:'custom',name:'18+ 内容'},{id:'archive'},{id:'external'}];
  const sources={list:()=>({sources:entries}),get:id=>entries.find(s=>s.id===id)};
  let stamp=Date.now();
  const context={db,users,sources,dataDir,now:()=>stamp};
  const start=(legacyMode)=>createAccountAccess({...context,legacyMode});
  return {...context,entries,start,tick:ms=>stamp+=ms};
}

function account(access,name='admin',pass=initial){
  return access.auth(access.login(name,pass).token);
}
function change(access,admin,body){
  return access.change(admin,{revision:access.revision(),...body});
}
const noSecrets=(out,...keys)=>assert.ok(keys.every(k=>!JSON.stringify(out).includes(k)),'响应中不能有凭据或其摘要');
const code=code=>({code});

test('首次启动只创建主管理员，不落凭据文件；可跳过改密，重复启动不改口令和新会话',t=>{
  const {start,db,dataDir}=fixture(t);
  const a=start(),id=a.primaryId();
  assert.ok(id>0&&a.primary(id)&&!a.primary(0)&&!a.primary(String(id)));
  assert.equal(a.members().length,1);
  assert.equal(a.members()[0].username,'admin');
  assert.equal(db.prepare('SELECT enabled FROM family_state').get().enabled,1);
  assert.equal(db.prepare('SELECT count(*) n FROM auth_tokens').get().n,0);
  assert.equal(readdirSync(dataDir).some(f=>f.includes('admin')),false);
  const x=a.login('admin',initial),admin=a.auth(x.token);
  assert.equal(x.passwordSuggested,true);
  assert.equal(x.mustChangePassword,false);
  assert.equal(admin.passwordSuggested,true);
  assert.equal(a.profile(id).actions.includes('admin'),true);
  assert.deepEqual(a.platforms().map(p=>[p.id,p.adult]),[['hongguo',false],['hema',false],['huangtao',true],['custom',true]]);
  assert.ok(a.canPlatform(id,'huangtao')&&!a.canPlatform(id,'__all')&&!a.canPlatform(0,'hongguo'));
  const before=db.prepare('SELECT * FROM users').all(),revision=a.revision();
  const b=start();
  assert.equal(b.revision(),revision);
  assert.equal(b.auth(x.token)?.id,id);
  assert.deepEqual(before,db.prepare('SELECT * FROM users').all());
  noSecrets([b.members(),b.profile(id),db.prepare('SELECT * FROM family_audit').all()],initial,admin.token,before[0].phash,before[0].salt);
});

test('旧账号同名不提权，个人有效自动订阅按需保留下载能力；共享及个人原始资料不迁移',t=>{
  const {start,db,users}=fixture(t);
  const accounts=['ADMIN','admin_2','notify','paused','manual','idle','mature','unknown','active'].map(n=>users.register(n,secret));
  const [same,,notify,paused,manual,idle,mature,unknown,active]=accounts;
  const add=(owner,enabled,settings,source='hongguo',state={})=>db.prepare(
    "INSERT INTO subscriptions VALUES(?,?,'123','rev',?,?,?,2,1)").run(owner,source,enabled,JSON.stringify(settings),JSON.stringify(state));
  add(0,1,{autoUpdate:true});
  add(active.user.id,0,{fillMissing:true},'hongguo',{dispatch24:1});
  add(notify.user.id,1,{delivery:'notify',autoUpdate:true});
  add(paused.user.id,0,{autoUpdate:true});
  add(manual.user.id,1,{delivery:'manual',retryFailed:true});
  add(idle.user.id,1,{autoUpdate:false});
  add(mature.user.id,1,{autoUpdate:true},'huangtao');
  add(unknown.user.id,1,{autoUpdate:true},'unknown');
  db.prepare("INSERT INTO history(user_id,source,vod_id,pos,updated_at) VALUES(?,'hongguo','123',56.7,22)").run(same.user.id);
  db.prepare("INSERT INTO favorites(user_id,source,vod_id,created_at) VALUES(?,'hongguo','123',33)").run(same.user.id);
  const snapshot=()=>['history','favorites','subscriptions'].map(t=>db.prepare('SELECT * FROM '+t).all());
  const before=snapshot(),a=start();
  assert.deepEqual(snapshot(),before);
  assert.equal(a.members().find(i=>a.primary(i.id)).username,'admin_3');
  assert.equal(a.login('ADMIN',secret).user.id,same.user.id);
  for(const row of accounts){
    const uid=row.user.id,p=a.profile(uid);
    assert.equal(a.auth(row.token),null);
    assert.equal(p.role,'member');
    assert.deepEqual(p.platforms,['hongguo','hema']);
    assert.ok(!p.actions.includes('admin'));
    assert.equal(p.actions.includes('subscribe'),uid===active.user.id);
    assert.equal(p.actions.includes('download'),uid===active.user.id);
    assert.ok(!a.canPlatform(uid,'huangtao'));
  }
});

test('保护既有角色、管理员口令、儿童核准和 guest 边界；restricted 旧普通账号等待授权',t=>{
  const f=fixture(t),{users,db,start}=f;
  const [admin,member,child,guest]=['old_admin','old_user','old_child','old_guest'].map(n=>users.register(n,secret));
  createFamily(f);
  db.exec('UPDATE family_state SET enabled=1,revision=40');
  for(const [row,role,flags] of [[admin,'admin',[]],[member,'member',['share']],[child,'child',[]]])
    db.prepare('INSERT INTO family_roles VALUES(?,?,?)').run(row.user.id,role,JSON.stringify(flags));
  db.prepare("INSERT INTO family_visible VALUES(?,'hongguo','123','g',1)").run(child.user.id);
  const a=start();
  assert.equal(a.revision(),41);
  assert.equal(a.primaryId(),admin.user.id);
  assert.equal(a.members().length,4);
  assert.equal(a.auth(admin.token),null);
  assert.equal(a.login('old_admin',secret).passwordSuggested,false);
  assert.deepEqual(a.profile(member.user.id).grants,['share']);
  assert.deepEqual(a.profile(child.user.id).actions,['watch','progress']);
  assert.deepEqual(a.profile(guest.user.id).platforms,[]);
  assert.equal(db.prepare('SELECT count(*) n FROM family_visible').get().n,1);
  const restricted=fixture(t);
  const old=restricted.users.register('restricted',secret);
  const ar=restricted.start('restricted');
  assert.equal(ar.profile(old.user.id).enabled,false);
  assert.throws(()=>ar.login('restricted',secret),code('UNAUTHORIZED'));
  assert.equal(ar.members().length,2);
});

test('管理员显式授权，越权、错误参数、过期修订和自我降权全部回滚，重启保持授权',t=>{
  const {start,db,entries}=fixture(t),a=start(),admin=account(a);
  const rev=a.revision();
  change(a,admin,{action:'create',username:'normal',password:secret,role:'member'});
  const member=account(a,'normal',secret),uid=member.id;
  assert.deepEqual(a.profile(uid).platforms,[]);
  assert.deepEqual(a.profile(uid).grants,[]);
  assert.ok(!a.canPlatform(uid,'hongguo'));
  assert.throws(()=>change(a,member,{action:'disable',uid:admin.id}),code('PROTECTED'));
  assert.throws(()=>change(a,{...member,id:admin.id},{action:'enable',uid}),code('PROTECTED'));
  const invalid=[
    {action:'update',uid,revision:rev,platforms:['hongguo']},{action:'disable',uid:admin.id},
    {action:'update',uid:admin.id,role:'member'},{action:'reset',uid:admin.id,password:secret},
    {action:'create',username:'evil',password:secret,role:'admin'},{action:'create',username:'bad1',password:secret,role:'child',platforms:['huangtao']},
    {action:'update',uid,grants:['admin']},{action:'update',uid,role:'admin'},
    {action:'update',uid,platforms:['__all']},{action:'update',uid,platforms:['not-a-source']},
    {action:'update',uid,grants:['download','files'],role:'child'},{action:'disable',uid:0},
    {action:'update',uid,revision:undefined,grants:['download','files']},
  ];
  for(const body of invalid)assert.throws(()=>change(a,admin,body));
  assert.equal(a.revision(),rev+1);
  assert.equal(a.members().length,2);
  assert.equal(a.auth(member.token).id,uid);
  change(a,admin,{action:'update',uid,grants:['download','subscribe','tasks'],platforms:['hongguo','custom'],adult:true});
  assert.equal(a.auth(member.token),null);
  assert.ok(a.canPlatform(uid,'custom'));
  assert.ok(!a.canPlatform(uid,'hema'));
  assert.deepEqual(start().profile(uid),a.profile(uid));
  entries.find(x=>x.id==='hongguo').adult=true;
  assert.equal(a.canPlatform(uid,'hongguo'),false);
  assert.equal(db.prepare('SELECT count(*) n FROM auth_tokens').get().n,1);
  noSecrets([a.members(),db.prepare('SELECT * FROM family_audit').all()],secret,initial,admin.token);
});

test('订阅、任务、文件管理必须显式授权下载，重复提交的非法创建或修改不改变会话和版本',t=>{
  const {start}=fixture(t),a=start(),admin=account(a);
  const member={action:'create',role:'member',username:'member',password:secret,platforms:['hongguo']};
  const {uid}=change(a,admin,{...member,grants:['download','share']});
  const old=account(a,'member',secret),rev=a.revision(),before=a.members();
  for(const grants of [['subscribe'],['tasks'],['files'],['share','tasks','tasks'],['subscribe','tasks','files']]){
    for(const body of [{...member,username:'denied',grants},{action:'update',uid,grants}]){
      for(let i=0;i<2;i++)assert.throws(()=>change(a,admin,body),code('BAD_INPUT'));
    }
  }
  assert.equal(a.revision(),rev);
  assert.deepEqual(a.members(),before);
  assert.equal(a.auth(old.token).id,uid);
  change(a,admin,{action:'update',uid,grants:['download','tasks','files','subscribe']});
  assert.equal(a.auth(old.token),null);
  for(const key of ['download','tasks','files','subscribe'])assert.ok(a.can(uid,key));
});

test('旧库单项授权在读取时收窄，不重写入库记录，不自动授予下载',t=>{
  const {start,db}=fixture(t),a=start(),admin=account(a);
  const {uid}=change(a,admin,{action:'create',username:'legacy',password:secret,role:'member',grants:['share']});
  const legacy=JSON.stringify(['subscribe','files','tasks','share']);
  db.prepare('UPDATE family_roles SET grants=? WHERE uid=?').run(legacy,uid);
  for(const check of [a,start(),start()]){
    assert.deepEqual(check.profile(uid).grants,['share']);
    assert.ok(check.can(uid,'share'));
    for(const key of ['download','tasks','files','subscribe'])assert.equal(check.can(uid,key),false);
    assert.equal(db.prepare('SELECT grants FROM family_roles WHERE uid=?').get(uid).grants,legacy);
  }
});

test('改密、重置、停用和撤权同时撤回网页与电视会话，保留历史、元数据及电视子账号',t=>{
  const f=fixture(t),a=f.start(),admin=account(a),{db}=f;
  change(a,admin,{action:'create',username:'normal',role:'member',password:secret,grants:['download'],platforms:['hongguo']});
  let member=account(a,'normal',secret);
  const uid=member.id;
  createTVAccounts(f);
  const sessions=createPlaySessions(db);
  db.prepare("INSERT INTO tv_accounts VALUES(1,'ref',?,'screen',0,'[]',0,1,'test','test',1,0,0,0)").run(uid);
  db.exec("INSERT INTO tv_history VALUES(1,'hongguo','123','{}',22)");
  db.prepare("INSERT INTO history(user_id,vod_id,pos,updated_at) VALUES(?,'123',42,22)").run(uid);
  function prepare(){
    sessions.open(member,{source:'hongguo',id:'123',episodeId:'e1',device:'phone'});
    db.exec("INSERT INTO tv_logins VALUES(1,'login',1)");
    return db.prepare('SELECT revision FROM tv_accounts').get().revision;
  }
  function verify(before){
    assert.equal(a.auth(member.token),null);
    assert.equal(db.prepare('SELECT count(*) n FROM tv_logins').get().n,0);
    assert.ok(db.prepare('SELECT revision FROM tv_accounts').get().revision>before);
    assert.equal(db.prepare('SELECT revoked FROM play_sessions').get().revoked,1);
    assert.equal(db.prepare('SELECT pos FROM history').get().pos,42);
    assert.equal(db.prepare('SELECT stamp FROM tv_history').get().stamp,22);
  }
  let before=prepare();
  const another=account(a,'normal',secret);
  for(const body of [{currentPassword:'wrong',newPassword:changed},{currentPassword:secret,newPassword:secret},{currentPassword:secret,newPassword:'bad'}])
    assert.throws(()=>a.password(member,body));
  assert.ok(a.auth(member.token)&&a.auth(another.token));
  const fresh=a.password(member,{currentPassword:secret,newPassword:changed});
  verify(before);
  assert.equal(a.auth(another.token),null);
  assert.equal(a.auth(fresh.token).passwordSuggested,false);
  assert.throws(()=>a.password(member,{currentPassword:changed,newPassword:secret}));
  member=a.auth(fresh.token);
  before=prepare();
  change(a,admin,{action:'reset',uid,password:secret});
  verify(before);
  assert.throws(()=>a.login('normal',changed));
  member=account(a,'normal',secret);
  assert.equal(member.passwordSuggested,true);
  before=prepare();
  change(a,admin,{action:'update',uid,platforms:[]});
  verify(before);
  member=account(a,'normal',secret);
  before=prepare();
  change(a,admin,{action:'disable',uid});
  verify(before);
  assert.throws(()=>a.login('normal',secret),code('UNAUTHORIZED'));
  assert.deepEqual(a.profile(uid).actions,[]);
  change(a,admin,{action:'enable',uid});
  assert.ok(account(a,'normal',secret));
  const next=a.password(admin,{currentPassword:initial,newPassword:changed});
  assert.equal(a.auth(admin.token),null);
  assert.equal(f.start().auth(next.token).passwordSuggested,false);
  assert.throws(()=>a.login('admin',initial),code('UNAUTHORIZED'));
});

test('失败限流跨用户名大小写，成功及冷却恢复；迁移异常原样回滚',t=>{
  const f=fixture(t),a=f.start();
  for(let i=0;i<5;i++)assert.throws(()=>a.login(i%2?'Admin':' admin ','wrong-pw'),code('UNAUTHORIZED'));
  assert.throws(()=>a.login('admin',initial),code('RATE_LIMITED'));
  f.tick(61000);
  assert.ok(account(a));
  const old=fixture(t),original=old.users.register('kept',secret);
  old.db.exec("CREATE TRIGGER reject_admin BEFORE INSERT ON users BEGIN SELECT RAISE(ABORT,'fixture only'); END");
  assert.throws(()=>old.start());
  assert.equal(old.users.auth(original.token)?.id,original.user.id);
  assert.equal(old.db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='family_accounts'").get().n,0);
});

test('敏感操作凭据复验必须属于当前会话，改密失败 403，不能通过验证临时创建会话',t=>{
  const {db,start}=fixture(t),a=start(),admin=account(a);
  change(a,admin,{action:'create',username:'member',role:'member',password:secret,platforms:['hongguo']});
  const m=account(a,'member',secret);
  assert.equal(a.verify({...admin,token:m.token},initial),false);
  assert.equal(a.verify(admin,initial),true);
  assert.equal(a.verify(admin,secret),false);
  assert.throws(()=>a.password(admin,{currentPassword:secret,newPassword:changed}),code('PROTECTED'));
  assert.equal(a.verify(admin,initial),true);
  assert.equal(db.prepare('SELECT count(*) n FROM auth_tokens').get().n,2);
  const before=a.revision();
  const userBefore=db.prepare('SELECT * FROM users').all();
  db.exec("CREATE TRIGGER fail_log BEFORE INSERT ON family_audit BEGIN SELECT RAISE(ABORT,'fixture only'); END");
  for(const op of [
    ()=>a.password(admin,{currentPassword:initial,newPassword:changed}),
    ()=>change(a,admin,{action:'reset',uid:m.id,password:changed}),
    ()=>change(a,admin,{action:'disable',uid:m.id}),
    ()=>change(a,admin,{action:'create',username:'another',role:'member',password:secret}),
  ])assert.throws(op,/fixture only/);
  assert.equal(a.revision(),before);
  assert.ok(a.auth(admin.token)&&a.auth(m.token)&&a.verify(m,secret));
  assert.deepEqual(db.prepare('SELECT * FROM users').all(),userBefore);
});

test('电视正在验证 PIN 时父账号撤权，旧电视令牌和未返回的请求同时失效，恢复后历史保留',async t=>{
  const f=fixture(t),a=f.start(),admin=account(a);
  change(a,admin,{action:'create',username:'member',role:'member',password:secret,platforms:['hongguo','hema']});
  const m=account(a,'member',secret);
  const family={enabled:()=>true,can:(uid,action)=>a.profile(uid).actions.includes(action),
    canPlatform:a.canPlatform,audit:()=>{}};
  const tv=createTVAccounts({...f,family});
  const entry=await tv.change(m,{action:'create',name:'客厅',pin:'654321',avatar:1,platforms:['hongguo']});
  const credentials={id:entry.items[0].id,pin:'654321'};
  const token=await tv.login(credentials);
  assert.equal(tv.authenticate(token).owner,m.id);
  const pending=tv.login(credentials);
  change(a,admin,{action:'disable',uid:m.id});
  await assert.rejects(pending,code('PROTECTED'));
  assert.throws(()=>tv.authenticate(token),code('UNAUTHORIZED'));
  assert.equal(tv.choices().items.length,0);
  change(a,admin,{action:'enable',uid:m.id});
  assert.equal(tv.choices().items.length,1);
  assert.throws(()=>tv.authenticate(token),code('UNAUTHORIZED'));
  const next=await tv.login(credentials);
  assert.equal(tv.authenticate(next).owner,m.id);
  assert.throws(()=>change(a,admin,{action:'update',uid:m.id,role:'child',grants:[]}),code('PROTECTED'));
  assert.equal(tv.authenticate(next).owner,m.id);
  change(a,admin,{action:'disable',uid:m.id});
  assert.equal(tv.choices().items.length,0);
  assert.throws(()=>tv.authenticate(next),code('UNAUTHORIZED'));
});

test('儿童核准与平台授权分别管理，禁止转为普通成员且不丢失原核准，权限按注册表即时收窄',t=>{
  const f=fixture(t);
  f.sources.registry=new Map(f.entries.map(item=>[item.id,item]));
  const a=f.start(),admin=account(a);
  change(a,admin,{action:'create',username:'little',password:secret,role:'child',platforms:['hongguo']});
  const child=account(a,'little',secret);
  assert.deepEqual(a.profile(child.id).actions,['watch','progress']);
  const {db}=f;
  db.prepare("INSERT INTO family_visible VALUES(?,'hongguo','123','g',1)").run(child.id);
  assert.throws(()=>change(a,admin,{action:'update',uid:child.id,role:'member'}),code('PROTECTED'));
  assert.equal(db.prepare('SELECT count(*) n FROM family_visible').get().n,1);
  assert.equal(a.auth(child.token).id,child.id);
  assert.equal(a.canPlatform(child.id,'hongguo'),true);
  f.sources.registry.delete('hongguo');
  assert.equal(a.canPlatform(child.id,'hongguo'),false);
  assert.deepEqual(a.profile(child.id).platforms,[]);
  assert.equal(a.canPlatform(admin.id,'hongguo'),false);
});

test('成人显示关闭时保留原有成员的分级平台，拒绝暗授，儿童不能继承分级平台或旧权限',t=>{
  const f=fixture(t),a=f.start(),admin=account(a);
  const create={action:'create',username:'member',role:'member',password:secret,platforms:['hongguo','custom']};
  assert.throws(()=>change(a,admin,create),code('PROTECTED'));
  const {uid}=change(a,admin,{...create,adult:true});
  const update={action:'update',uid,role:'member',platforms:['hema'],grants:['download','files'],adult:false};
  change(a,admin,update);
  assert.deepEqual(a.profile(uid).platforms,['hema','custom']);
  assert.throws(()=>change(a,admin,{...update,platforms:['hema','huangtao']}),code('PROTECTED'));
  assert.deepEqual(a.profile(uid).platforms,['hema','custom']);
  change(a,admin,{...update,adult:true});
  assert.deepEqual(a.profile(uid).platforms,['hema']);
  change(a,admin,{...update,adult:true,platforms:['hema','custom']});
  assert.throws(()=>change(a,admin,{action:'update',role:'child',uid,platforms:['custom'],adult:true}),code('PROTECTED'));
  assert.throws(()=>change(a,admin,{action:'update',role:'child',uid}),code('PROTECTED'));
  assert.deepEqual(a.profile(uid).platforms,['hema','custom']);
  assert.deepEqual(a.profile(uid).grants,['download','files']);
  change(a,admin,{action:'update',role:'member',uid,platforms:['hema'],adult:true,grants:[]});
  assert.deepEqual(a.profile(uid).platforms,['hema']);
  assert.deepEqual(a.profile(uid).grants,[]);
});

test('逐条操作鉴权不查询平台列表，启停、撤权与完整资料保持一致',t=>{
  const f=fixture(t),a=f.start(),admin=account(a);
  const {uid}=change(a,admin,{action:'create',role:'member',username:'operator',password:secret,
    grants:['download','subscribe','files'],platforms:['hongguo']});
  const list=f.sources.list;
  function verify(){
    for(const account of [admin.id,uid,0,null,-1]){
      const actions=a.profile(account).actions;
      f.sources.list=()=>assert.fail('检查单项权限不应读取平台列表');
      try{
        for(const action of ['admin','watch','download','tasks','files','subscribe','tv','unknown'])
          assert.equal(a.can(account,action),actions.includes(action));
      }finally{f.sources.list=list;}
    }
  }
  verify();
  change(a,admin,{action:'update',uid,grants:['download']});
  verify();
  change(a,admin,{action:'disable',uid});
  verify();
});

test('来源事故只给有权的原订阅人和管理员，撤权后原入口失效，共享订阅策略归站点而非个人',async t=>{
  const {createNoticeCenter}=await import('../notice-center.mjs');
  const f=fixture(t),a=f.start(),admin=account(a);
  const {uid}=change(a,admin,{action:'create',username:'subscriber',role:'member',password:secret,
    grants:['download','subscribe'],platforms:['hongguo']});
  const tasks=[{id:'dl-fixture-012345',source:'hongguo',seriesId:'101',title:'样本剧',library:{season:1,groupId:'g'},
    episodes:[{epId:'one',status:'done',file:'s1.mp4',bytes:99}]}];
  const downloads={shelfTasks:()=>tasks,noticeAttention:()=>true};
  const family=createFamily({...f,access:a,downloads});
  const subscriptions={
    releasePolicy:owner=>({auto:owner===0}),
    policy:owner=>({effective:{retryFailed:owner===0}}),
  };
  const center=createNoticeCenter({...f,subscriptions,downloads,access:a,can:family.can,allowed:family.allowed});
  t.after(()=>center.stop());
  const insert=f.db.prepare("INSERT INTO subscriptions VALUES(?,'hongguo','101','rev',1,'{}','{}',2,1)");
  insert.run(uid);insert.run(0);
  const incident={kind:'source',source:'hongguo',sequence:1,version:'event',incident:'test',subscriptions:[['101',1]]};
  center.inbox.record(incident);
  center.inbox.record({...incident,owner:uid});
  const item=center.list(uid).items[0];
  assert.equal(item.kind,'source');
  assert.equal(center.list(admin.id).items.length,1);
  change(a,admin,{action:'update',uid,grants:[]});
  assert.deepEqual(center.list(uid).items,[]);
  assert.equal(center.action(uid,{action:'open',scope:'u'+uid,id:item.id}).changed,true);
  change(a,admin,{action:'update',uid,grants:['download','subscribe'],platforms:['hema']});
  assert.deepEqual(center.list(uid).items,[]);
  change(a,admin,{action:'update',uid,platforms:['hongguo']});
  assert.equal(center.list(uid).items.length,1);
  center.inbox.record({kind:'storage',reason:'space',sequence:1,version:'space'});
  center.inbox.record({kind:'attention',source:'hongguo',seriesId:'101',taskId:tasks[0].id,sequence:2,version:'partial'});
  center.inbox.record({kind:'released',source:'hongguo',seriesId:'102',groupId:'g',parentIds:['101'],season:2,sequence:3,version:'released'});
  const adminMessages=center.list(admin.id).items;
  assert.ok(adminMessages.some(r=>r.kind==='storage'));
  assert.match(adminMessages.find(r=>r.kind==='released').subtitle,/按订阅规则追季/);
  assert.match(adminMessages.find(r=>r.kind==='attention').subtitle,/按订阅间隔复查/);
  assert.match(center.list(uid).items.find(r=>r.kind==='released').subtitle,/可查看分集/);
  assert.ok(!center.list(uid).items.some(r=>r.kind==='storage'||r.kind==='attention'));
});
