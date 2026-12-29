// 正式账号制的补充分项。旧模式回滚夹具见 release24-acl.test.mjs。
import test from 'node:test';
import assert from 'node:assert/strict';
import {setup,key,source,markers} from './release24-acl-fixture.mjs';

const byRole={
  admin:['admin','download','tasks','files','share','subscribe','personal','progress','tv'],
  member:['download','subscribe','personal','progress','tv'],
  trusted:['download','tasks','files','share','subscribe','personal','progress','tv'],
  guest:[],child:['progress'],anonymous:[]
};
const fresh=async t=>{
  const a=await setup({accounts:true});
  t.after(a.close);
  await a.family.library.ready;
  const role=a.actors.member;
  a.access.change(a.actors.admin,{uid:role.id,action:'update',revision:a.access.revision(),
    grants:['download','subscribe'],platforms:[source]});
  a.actors.member=a.access.auth(a.access.login('test_member','test-only-member').token);
  for(const login of [a.actors.trusted,a.actors.member])a.family.claimLocal(login.id,source,'1000000101');
  return a;
};
const approve=async(a,id,yes=true)=>{
  const {actors:{admin,child},access}=a;
  const r=await a.req(admin,'family',{action:'approval',uid:child.id,source,seriesId:String(id),value:yes,revision:access.revision()});
  assert.equal(r.status,200);
};
const change=async(a,actor,body)=>{
  const {actors:{admin},access}=a;
  const r=await a.req(admin,'accounts',{uid:actor.id,action:'update',role:'member',revision:access.revision(),...body});
  assert.equal(r.status,200);
};
test('C01.2 账号制六个身份逐项核对浏览、下载、订阅、整理、账号管理、系统和电视权限', {timeout:60000}, async t=>{
  const a=await fresh(t),{actors,req}=a;
  const task=a.task(1000000101).id;
  const rows=[
    ['user','family/session',{}],['admin','accounts'],['user','sources'],
    ['user','offline?view=shelf&adult=1'],['user','offline/calendar?adult=1'],['user','inbox?adult=1'],
    ['tv','me/tv-accounts'],['personal','me/play-sessions'],['personal','me/favorites'],
    ['personal','for-you',{mode:'local',candidates:[]}],['progress','me/history'],
    ['subscribe','subscriptions'],['subscribe','subscriptions/preview',{source,id:'1000000101',delivery:'notify'}],
    ['download','subscriptions/preview',{source,id:'1000000101',delivery:'auto'}],
    ['download','downloads/storage-budget',{source,id:'1000000101',ids:['ep1000000101'],operation:'download'}],
    ['download','downloads?view=summary'],['download','downloads/'+task+'/timeline'],
    ['files','offline/fieldeditor',{...key,mode:'read',scope:'season'}],
    ['files','offline/episodenfopreview',key],['files','offline/versionlist',key],['files','recycle'],
    ['admin','downloads/settings'],['admin','offline/versionpolicy',{...key,seriesId:'1000000102',enabled:false,confirm:true}],
    ['admin','offline/episodenfopolicy',{enabled:false,confirm:true}],['admin','play-metrics'],['admin','backups'],
    ['removed','auth/register',{username:'不可创建',password:'only-test-password'}],
    ['removed','family/register',{username:'不可创建',password:'only-test-password',role:'member'}],
    ['removed','settings/token',{enabled:false}]
  ];
  const mismatches=[];
  for(const [role,actor] of Object.entries(actors)){
    const responses=[];
    for(const [action,path,body] of rows){
      const result=await req(actor,path,body);
      responses.push(result.status);
      const expected=!actor?401:action==='user'||byRole[role].includes(action)?200:403;
      if(result.status!==expected)mismatches.push([role,path,expected,result.status,result.data?.code]);
      if(path==='accounts'&&role!=='admin')assert(!result.text.includes('test_admin'));
      if(!actor)for(const title of markers)assert(!result.text.includes(title));
    }
    console.log('C01.2 账号制',role,responses.length,responses.join(','));
  }
  assert.deepEqual(mismatches,[]);
  assert.equal(a.access.members().length,5);
  assert.equal(a.siteAccess.enabled,false);
});
test('C02.1 账号制核准、撤销和账号切换，旧媒体链接与管理授权同步失效',{timeout:60000},async t=>{
  const a=await fresh(t),{req,actors:{admin,member,child,guest}}=a;
  const links=async id=>{
    const task=a.task(id).id;
    const media='downloads/'+task+'/episodes/0';
    const manifest=media+'/hls/480/index.m3u8';
    const result=await req(admin,manifest);
    assert.equal(result.status,200);
    const part=result.text.split('\n').find(v=>v.trim()&&!v.startsWith('#'));
    assert(part);
    return ['offline/poster/'+task,media,media+'/preview.jpg',manifest,new URL(part,a.base+'/api/'+manifest).pathname];
  };
  const first=await links(1000000101),hidden=await links(1000000102);
  const verify=async(who,paths,status,headers)=>{
    for(const route of paths){
      const r=await req(who,route,undefined,headers);
      assert.equal(r.status,status,route+' '+r.data?.code);
      if(status===200)assert.equal(r.headers.get('cache-control'),'private, no-store');
      else for(const title of markers)assert(!r.text.includes(title));
    }
  };
  await verify(member,first,200);await verify(guest,first,403);await verify(null,first,401);
  await verify(child,first,403);
  await approve(a,1000000101);
  await verify(child,first,200);await verify(child,hidden,403);
  const shelf=await req(child,'offline?view=shelf&adult=1');
  assert.deepEqual(shelf.data.items.map(r=>r.seriesId),['1000000101']);
  await approve(a,1000000101,false);
  await verify(child,first,403);
  await approve(a,1000000101);
  const previous=(await req(admin,'family/session',{})).headers.get('set-cookie').split(';')[0];
  await verify(null,hidden,200,{cookie:previous});
  const moved=await req(admin,'family/child',{uid:child.id});
  assert.equal(moved.status,200);
  const cookie=moved.headers.get('set-cookie').split(';')[0];
  await verify(null,hidden,403,{cookie});await verify(null,first,200,{cookie});
  await verify(null,hidden,401,{cookie:previous});await verify(admin,first,401);
  assert.equal((await req(child,'family/child',{uid:admin.id})).status,403);
  console.log('C02.1 原片、封面、预览、清单与分片按会话即时复核，新旧票据互斥');
});
test('R07 账号制跨用户隐私、平台撤权、存量订阅、主管理员原库归属与电视管理',{timeout:60000},async t=>{
  const a=await fresh(t),{req,actors:{admin,member,trusted},access,users}=a;
  const payload={source,id:'1000000101',delivery:'notify'};
  const personal=await req(member,'subscriptions',payload);
  assert.equal(personal.status,200);
  const old=await req(admin,'subscriptions',{...payload,id:'1000000102'});
  assert.equal(old.status,200);
  assert(a.db.prepare("SELECT 1 FROM subscriptions WHERE owner=0 AND vod_id='1000000102'").get());
  for(const [actor,id] of [[member,'1000000101'],[admin,'1000000102']]){
    const d=a.details.find(d=>d.id===id);
    const item={source,id,title:d.title,pos:20,dur:65,episodeId:'ep'+id,epName:'第一集',at:Date.now()};
    users.putHistory(actor.id,item);users.addFavorite(actor.id,item);
    assert.equal((await req(actor,'me/playlists',{scope:'u'+actor.id,action:'create',name:'私人片单'+actor.id,item})).status,200);
    const r=await req(actor,'me/tv-accounts',{scope:'u'+actor.id,action:'create',name:'屏幕'+actor.id,avatar:actor.id,
      pin:'342158',sync:false,platforms:[source]});
    assert.equal(r.status,200);
  }
  for(const [actor,other] of [[member,admin],[admin,member]]){
    for(const path of ['subscriptions','me/history','me/favorites','me/tv-accounts']){
      const r=await req(actor,path);
      assert.equal(r.status,200);
      assert(!r.text.includes(path==='me/tv-accounts'?'屏幕'+other.id:markers[actor===admin?0:1]));
      assert(r.text.includes(path==='me/tv-accounts'?'屏幕'+actor.id:markers[actor===admin?1:0]),path);
    }
    const list=await req(actor,'me/playlists');
    assert.equal(list.status,200);assert(!list.text.includes('私人片单'+other.id));
    const tv=(await req(other,'me/tv-accounts')).data.items[0];
    assert.equal((await req(actor,'me/tv-accounts',{scope:'u'+actor.id,action:'disable',id:tv.id,revision:tv.revision})).status,403);
  }
  await change(a,member,{grants:['download','subscribe'],platforms:['hema']});
  assert.equal((await req(member,'me/history')).status,401);
  const account=access.auth(access.login('test_member','test-only-member').token);
  for(const path of ['me/history','me/favorites','subscriptions','offline?view=shelf','me/tv-accounts']){
    const r=await req(account,path);
    assert.equal(r.status,200);assert(!r.text.includes(markers[0]),path);
  }
  assert.equal(users.listHistory(account.id,5).length,1);
  assert(a.db.prepare('SELECT 1 FROM subscriptions WHERE owner=? AND vod_id=?').get(account.id,'1000000101'));
  assert.equal((await req(account,'subscriptions',payload)).status,403);
  assert.equal((await req(account,'downloads/'+a.task('1000000101').id+'/episodes/0')).status,403);
  assert.equal((await req(account,'offline/poster/'+a.task('1000000101').id)).status,403);
  const previous=await req(trusted,'offline/fieldeditor',{...key,mode:'read',scope:'season'});
  assert.equal(previous.status,200);
  const plan=await req(trusted,'offline/fieldeditor',{...key,scope:'season',mode:'preview',version:previous.data.version,
    fields:{title:{value:'未授权的变更'}}});
  assert.equal(plan.status,200);
  await change(a,trusted,{platforms:['hema'],grants:['files','tasks','download','subscribe']});
  const updated=access.auth(access.login('test_trusted','test-only-trusted').token);
  const attempt={...key,mode:'apply',scope:'season',token:plan.data.token};
  assert.equal((await req(trusted,'offline/fieldeditor',attempt)).status,401);
  assert.equal((await req(updated,'offline/fieldeditor',attempt)).status,403);
  assert.equal((await req(admin,'offline/fieldeditor',{...key,mode:'read',scope:'season'})).data.fields.title.value,markers[0]);
  console.log('R07 主管理员沿用 owner=0，账号与平台撤权不删记录，撤权前管理预览不可复用');
});

test('已授权共享季可读取海报核验，不能越权写入，读取不挤占管理审计', {timeout:60000},async t=>{
  const a=await fresh(t),{actors:{admin,member,trusted},req}=a;
  const status=who=>req(who,'offline/postercheck',key);
  assert.equal((await status(null)).status,401);
  assert.equal((await status(member)).status,403);
  assert.equal((await req(trusted,'offline/postercheck',{...key,seriesId:'1000000102'})).status,403);
  assert.equal((await req(admin,'offline/postercheck',{...key,seriesId:'1000000102'})).status,200);
  for(const actor of [admin,trusted]){
    const check=await status(actor);
    assert.equal(check.status,200);
    assert.equal(check.data.state,'ok');
    assert(!check.text.includes(a.root));
    assert.equal((await req(actor,'offline/posterfill',{...key,proof:check.data.proof})).status,403);
  }
  assert.equal(a.db.prepare("SELECT count(*) n FROM family_audit WHERE op='offline/postercheck'").get().n,0);
});
