import test from 'node:test';
import assert from 'node:assert/strict';
import {setup,source,key,markers} from './release24-acl-fixture.mjs';

const count=async(t,options)=>{
  const a=await setup(options);t.after(()=>a.close());return a;
};
const table={
  admin:['watch','progress','personal','playlists','playlistNames','subscribe','admin','download','tasks','files','share'],
  member:['watch','progress','personal','playlists','playlistNames','subscribe'],
  trusted:['watch','progress','personal','playlists','playlistNames','subscribe','download','tasks','files','share'],
  guest:['watch'],anonymous:['watch'],child:['watch','progress'],
};
const safe=ms=>({timeout:ms});
const any=(r,allowed)=>allowed?r.status===200:r.status===403;
const catalog=(a,id)=>a.details.find(t=>t.id===String(id));
const resource=(a,id)=>'downloads/'+a.task(id).id+'/episodes/0';
const media=(a,id)=>['offline/poster/'+a.task(id).id,resource(a,id),resource(a,id)+'/preview.jpg',resource(a,id)+'/hls/480/index.m3u8'];
const blocked=[markers[1],markers[2],'隐私词条','个人收藏','私人片单','未授权'];
function redacted(text,forbidden=blocked){for(const s of forbidden)assert(!text.includes(s),'不应返回 '+s);}
const parseSegment=(manifest,playlist)=>{
  const line=playlist.split('\n').find(x=>x.trim()&&!x.startsWith('#'));
  assert(line,'缺少分片路径');
  return new URL(line,'http://localhost/api/'+manifest).pathname;
};

test('C01.2 六种实际身份逐格请求，含资料编辑、版本、分集 NFO、备份和电视入口',safe(60000),async t=>{
  const a=await count(t);
  const {req,actors}=a;
  const routes=[
    ['watch','offline?view=shelf&adult=1'],
    ['watch','offline/calendar?adult=1'],
    ['watch','inbox?adult=1'],
    ['personal','me/tv-accounts'],
    ['personal','me/play-sessions'],
    ['personal','me/favorites'],
    ['personal','for-you',{mode:'local',candidates:[]}],
    ['progress','me/history'],
    ['subscribe','subscriptions'],
    ['subscribe','subscriptions/preview',{source,id:'1000000101',delivery:'notify'}],
    ['download','subscriptions/preview',{source,id:'1000000101',delivery:'auto'}],
    ['download','downloads/storage-budget',{source,id:'1000000101',operation:'download',ids:['ep1000000101']}],
    ['tasks','downloads?view=summary'],
    ['tasks','downloads/'+a.task(1000000101).id+'/timeline'],
    ['files','offline/fieldeditor',{...key,mode:'read',scope:'season'}],
    ['files','offline/episodenfopreview',key],
    ['files','offline/versionlist',key],
    ['files','recycle'],
    ['admin','downloads/settings'],
    ['admin','offline/versionpolicy',{...key,enabled:false,confirm:true}],
    ['admin','offline/episodenfopolicy',{enabled:false,confirm:true}],
    ['admin','settings/token',{enabled:false}],
    ['admin','play-metrics'],
    ['admin','backups'],
    ['admin','backups/run',{}]
  ];
  const mismatches=[];
  for(const [label,actor] of Object.entries(actors)){
    const profile=await req(actor,'family');
    assert.equal(profile.status,200);
    assert.deepEqual(profile.data.actions.sort(),[...table[label]].sort());
    if(label!=='admin')assert(!Object.hasOwn(profile.data,'members')&&!Object.hasOwn(profile.data,'library'));
    const status=[];
    for(const [action,route,body] of routes){
      const r=await req(actor,route,body);
      status.push(r.status);
      const expected=table[label].includes(action)?route==='backups/run'?202:200:
        actor===null&&route==='me/tv-accounts'?401:403;
      if(r.status!==expected)mismatches.push([label,action,route.split('?')[0],r.status,r.data?.code]);
    }
    console.log('C01.2',label,status.join(','));
  }
  assert.deepEqual(mismatches,[]);
  assert.equal(a.siteAccess.enabled,false);
});
test('C01.2 操作授权单独生效，撤权后不能复用管理预览或获取其他能力',safe(60000),async t=>{
  const a=await count(t),{actors:{member},req,grant}=a;
  const active=async flag=>{
    grant('member','member',flag?[flag]:[]);
    const meta=await req(member,'offline/fieldeditor',{...key,mode:'read',scope:'season'});
    const tasks=await req(member,'downloads?view=summary');
    const budget=await req(member,'downloads/storage-budget',{source,id:'1000000101',operation:'download',ids:['ep1000000101']});
    for(const [cap,result] of Object.entries({files:meta,tasks,download:budget}))assert(any(result,cap===flag),cap+' / '+flag+' '+result.status);
    assert.equal((await req(member,'backups')).status,403);
    assert.equal((await req(member,'settings/token',{enabled:true})).status,403);
    return meta;
  };
  await active('tasks');await active('download');await active('share');
  const {version}= (await active('files')).data;
  const plan=await req(member,'offline/fieldeditor',{...key,mode:'preview',scope:'season',version,fields:{title:{value:'废弃的编辑'}}});
  assert.equal(plan.status,200);
  const nfo=await req(member,'offline/episodenfopreview',key);
  assert.equal(nfo.status,200);
  await active();
  for(const [route,params] of [
    ['offline/fieldeditor',{scope:'season',mode:'apply',token:plan.data.token}],
    ['offline/episodenfoapply',{token:nfo.data.token}],['offline/confirm',{token:'not-a-plan'}],
    ['offline/versionapply',{token:'not-a-plan'}],['recycle/apply',{token:'not-a-plan'}],
    ['backups/preview',{mode:'all'}],['offline/episodenfopolicy',{enabled:true,confirm:true}]
  ])assert.equal((await req(member,route,{...key,...params})).status,403,route);
  assert.equal((await req(a.actors.admin,'offline/fieldeditor',{...key,scope:'season',mode:'read'})).data.fields.title.value,markers[0]);
  assert.equal(a.siteAccess.enabled,false);
});
test('C02.1 原片、海报、抽帧预览、HLS 清单和真实分片按当前账号及季授权回查',safe(60000),async t=>{
  const a=await count(t),{actors:{admin,member,child,guest},req}=a;
  const previous=(await req(admin,'family/session',{})).headers.get('set-cookie').split(';')[0];
  for(const id of [1000000101,1000000102,1000000103,1000000104]){
    const routes=media(a,id),manifest=routes.at(-1);
    const playlist=await req(admin,manifest);
    assert.equal(playlist.status,200);
    const segment=parseSegment(manifest,playlist.text);
    routes.push(segment);
    for(const route of routes){
      const original=await req(admin,route);
      assert.equal(original.status,200,route);
      assert.equal(original.headers.get('cache-control'),'private, no-store');
      if(route===segment)assert.equal(original.bytes[0],71);
      if(route===routes[0]||route===routes[2])assert.deepEqual([...original.bytes.subarray(0,2)],[255,216]);
      for(const actor of [member,child,guest,null]){
        const allowed=actor===member||id===1000000104||actor===child&&id===1000000101;
        const r=await req(actor,route);
        assert.equal(r.status,allowed?200:403,route+' '+actor?.username);
        if(allowed)assert.equal(r.headers.get('cache-control'),'private, no-store');
        else redacted(r.text);
      }
    }
    console.log('C02.1',id,'五种链接逐角色复核通过');
  }
  assert.equal((await req(null,resource(a,1000000102),undefined,{cookie:previous})).status,200);
  const moved=await req(admin,'family/child',{uid:child.id});
  assert.equal(moved.status,200);
  const cookie=moved.headers.get('set-cookie').split(';')[0];
  for(const path of media(a,1000000102)){
    for(const c of [cookie,previous])assert.equal((await req(null,path,undefined,{cookie:c})).status,403);
    assert.equal((await req(admin,path)).status,401);
  }
  assert.equal((await req(null,resource(a,1000000101),undefined,{cookie})).status,200);
});
test('R07 旧版站点免登录兼容夹具，个人历史、订阅、片单、偏好、消息和核准数量隔离',safe(60000),async t=>{
  const a=await count(t,{enable:false}),{req,actors:{admin,member,child,guest}}=a;
  assert.equal((await req(null,'downloads/settings')).status,200);
  for(const [actor,id] of [[admin,'1000000102'],[member,'1000000101'],[child,'1000000102']]){
    a.users.putHistory(actor.id,{source,id,title:catalog(a,id).title,pos:21,dur:70,episodeId:'ep'+id});
    assert.equal((await req(actor,'subscriptions',{source,id,delivery:'notify'})).status,200);
    const r=await req(actor,'me/playlists',{scope:'u'+actor.id,action:'create',name:'私人片单'+actor.id,item:{source,id,title:catalog(a,id).title}});
    assert.equal(r.status,200);
  }
  await a.activate();
  assert.equal(a.siteAccess.enabled,false);
  for(const [actor,id] of [[admin,'1000000102'],[member,'1000000101']]){
    const history=await req(actor,'me/history');
    const sub=await req(actor,'subscriptions');
    const lists=await req(actor,'me/playlists');
    assert.deepEqual(history.data.items.map(x=>x.id),[id]);
    assert.deepEqual(sub.data.items.map(x=>x.id),[id]);
    assert(lists.text.includes('私人片单'+actor.id));
    assert(!lists.text.includes('私人片单'+(actor===admin?member:admin).id));
  }
  for(const actor of [guest,child,null]){
    const expected=actor===child?['1000000101','1000000104']:['1000000104'];
    for(const path of ['home','category?tid=x','recommend','search?q=','offline?view=shelf&adult=1','inbox?adult=1']){
      const r=await req(actor,path);
      assert.equal(r.status,200,path);redacted(r.text);
      if(path.startsWith('inbox'))assert.deepEqual(r.data.items.map(i=>i.title).sort(),expected.map(id=>catalog(a,id).title).sort());
      else assert.deepEqual(r.data.items.map(i=>i.seriesId||i.id).sort(),expected);
    }
    const filtered=await req(actor,'search?q='+encodeURIComponent(markers[1]));
    assert.equal(filtered.data.items.length,0);
    const shelf=await req(actor,'offline/shelf',{adult:true,anchors:[{...key,id:'ep1000000101'}]});
    redacted(shelf.text);
    assert.deepEqual(shelf.data.items.map(i=>i.seriesId).sort(),expected);
    assert.equal(shelf.data.storage,undefined);
    assert.equal((await req(actor,'subscriptions')).status,403);
    assert.equal((await req(actor,'for-you',{mode:'local',candidates:[]})).status,403);
    assert.equal((await req(actor,'me/play-sessions')).status,403);
    if(actor)redacted((await req(actor,'me/playlists')).text);
  }
  assert.equal((await req(child,'me/history')).data.items.length,0);
  assert.equal(a.users.listHistory(child.id,10).length,1);
  assert.equal((await req(child,'me/history',{source,id:'1000000102',episodeId:'ep1000000102',pos:32,dur:63},{},'PUT')).status,403);
  assert.equal((await req(guest,'me/history')).status,403);
});

test('R07 电视管理同账号隔离、仅授权平台、降权和移除平台后旧海报、预览及 HLS 分片失效',safe(60000),async t=>{
  const a=await count(t),{req,actors:{admin,member,child,guest}}=a;
  const create=async(actor,name)=>{
    const r=await req(actor,'me/tv-accounts',{action:'create',name,avatar:4,pin:'000123',platforms:[source],sync:false});
    assert.equal(r.status,200);
    const id=r.data.items.find(x=>x.name===name).id;
    const login=await req(null,'tv/login',{id,pin:'000123'});
    assert.equal(login.status,200);
    assert.deepEqual(login.data.permissions.platforms.map(s=>s.id),[source]);
    return {id,token:login.data.token};
  };
  const owner=await create(admin,'客厅样机'),second=await create(member,'书房样机');
  for(const [who,own,other] of [[admin,owner,second],[member,second,owner]]){
    const list=(await req(who,'me/tv-accounts')).data;
    assert.deepEqual(list.items.map(x=>x.id),[own.id]);
    for(const patch of [{action:'pin',pin:'640731'},{action:'update',name:'跨账号',avatar:5,platforms:['hema']},{action:'disable'}])
      assert.equal((await req(who,'me/tv-accounts',{...patch,id:other.id})).status,403);
    assert.equal((await req(own,'tv/me')).status,200);
    for(const endpoint of ['backups','me/tv-accounts','play-metrics','subscriptions','downloads','recycle','settings/token','me/playlists'])
      assert.equal((await req(own,endpoint)).status,403,endpoint);
    for(const [route,body] of [['offline/episodenfopreview',key],['offline/versionlist',key],['offline/fieldeditor',{...key,mode:'read',scope:'season'}]])
      assert.equal((await req(own,route,body)).status,403,route);
  }
  for(const viewer of [child,guest]){
    assert.equal((await req(viewer,'me/tv-accounts',{action:'create',name:'不可创建',avatar:1,pin:'600300',platforms:[source]})).status,403);
  }
  const title=await req(second,'tv/detail?source=hongguo&id=1000000101');
  assert.equal(title.status,200);
  const start=await req(second,'tv/play',{source,id:'1000000101',episodeId:'ep1000000101'});
  assert.equal(start.status,200);assert.equal(start.data.local,true);
  assert.equal((await req(second,'tv/home?source=hema')).status,403);
  assert.equal((await req(second,'tv/me?adult=1')).data.permissions.adult,false);
  const links=media(a,1000000101);
  const manifest=await req(second,links.at(-1));
  assert.equal(manifest.status,200);links.push(parseSegment(links.at(-1),manifest.text));
  for(const media of links){
    const res=await req(second,media);
    assert.equal(res.status,200);
    assert.match(res.headers.get('cache-control'),/no-store/);
  }
  const change=await req(member,'me/tv-accounts',{action:'update',id:second.id,name:'书房样机',avatar:4,platforms:['hema']});
  assert.equal(change.status,200);
  for(const link of links)assert.equal((await req(second,link)).status,403);
  assert.equal((await req(second,'tv/detail?source=hongguo&id=1000000101')).status,403);
  assert.equal((await req(owner,links[0])).status,200);
  a.grant('member','child');
  assert.equal((await req(second,'tv/me')).status,401);
  assert.equal((await req(member,'me/tv-accounts')).status,403);
  assert.equal((await req(owner,'tv/me')).status,200);
});

test('R07 对应受限范围之外的个人片单、设备、历史和订阅不能经旧会话和跨账号请求修改',safe(60000),async t=>{
  const a=await count(t),{req,actors:{admin,member,trusted,child,guest}}=a;
  const shared=await req(trusted,'me/playlists',{scope:'u'+trusted.id,action:'create',name:'私人片单分享',
    item:{source,id:'1000000101',title:markers[0]}});
  assert.equal(shared.status,200);
  const listId=shared.data.created;
  assert.equal((await req(trusted,'me/playlists',{scope:'u'+trusted.id,action:'add',listId,item:{source,id:'1000000102',title:markers[1]}})).status,200);
  assert.equal((await req(trusted,'me/playlists',{scope:'u'+trusted.id,action:'share',listId,shared:true})).status,200);
  for(const actor of [admin,member,child,guest]){
    const r=await req(actor,'me/playlists',{scope:'u'+actor.id,action:'remove',listId,item:{source,id:'1000000101'}});
    assert([400,403,404].includes(r.status),actor.username+' '+r.status);
  }
  const sanitized=await req(child,'me/playlists?adult=1');
  redacted(sanitized.text);
  assert.deepEqual(sanitized.data.lists.flatMap(l=>l.items.map(i=>i.id)),['1000000101']);
  a.grant('trusted','member');
  assert(!(await req(child,'me/playlists?adult=1')).data.lists.some(l=>l.id===listId));
  const complete=await req(trusted,'me/playlists');
  assert.equal(complete.data.lists.find(l=>l.id===listId).items.length,2);
  for(const actor of [child,guest]){
    for(const [path,body,method] of [['me/prefs',{},'PUT'],['me/history',undefined,'DELETE'],
      ['me/play-sessions/revoke',{id:'1'}],['subscriptions',{source,id:'1000000102',delivery:'notify'}],
      ['offline/progress',{source,seriesId:'1000000102',id:'ep1000000102',pos:21,dur:65}],['offline/progress',{source,seriesId:'1000000101',id:'ep1000000102',pos:21,dur:65}]]){
      const r=await req(actor,path,body,{},method);
      assert.equal(r.status,403,path);
    }
  }
});
