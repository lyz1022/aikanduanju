import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {openDb} from '../db.mjs';
import {createServer} from '../http.mjs';
import {UserStore} from '../users.mjs';
import {createFamily} from '../permissions.mjs';

function setup(t){
  const root=mkdtempSync(path.join(tmpdir(),'ak-family-')),db=openDb(root),users=new UserStore(db);
  const accounts=[null];
  for(let i=1;i<=4;i++){
    db.prepare('INSERT INTO users VALUES(?,?,?,?,1)').run(i,'actor'+i,'','');
    accounts.push(users.auth(users.issueToken(i)));
  }
  const source='hongguo';
  const tasks=['101','102','103'].map((seriesId,i)=>({id:'dl-test'+i+'-abcdef',source,seriesId,title:['已核准','未核准','分级隐藏'][i],
    library:{groupId:'g'+i,season:1},libraryData:{adult:i===2},status:'done',
    episodes:[{epId:'episode'+i,number:1,index:0,status:'done',file:'clip.mp4',bytes:16}]}));
  const media=(_,res)=>{res.writeHead(200,{'Cache-Control':'private,max-age=3600'});res.end('local');};
  const downloads={shelfTasks:()=>tasks,servePoster:media,serveFile:media};
  const sources={get:id=>({id,builtin:true}),activeId:source,list:()=>({sources:[{id:source},{id:'huangguo'}]})};
  const siteAccess={enabled:false,setEnabled(v){this.enabled=v;}};
  const family=createFamily({db,users,sources,downloads});
  const admin=accounts[1],member=accounts[2],child=accounts[3],guest=accounts[4];
  const enable=()=>family.change(admin,{action:'enable'},true);
  const grant=(uid,role,grants=[])=>family.change(admin,{action:'role',uid,role,grants},true);
  const allow=(uid,seriesId,value=true)=>family.change(admin,{action:'approval',uid,source,seriesId,value},true);
  const calls=[];
  const offline={list:async()=>({items:tasks.map(task=>({...task,seriesName:task.title,upcoming:[{title:'未核准'}],
    dir:'/private',cover:'https://invalid.example',remoteCover:'https://invalid.example',episodes:task.episodes.map(ep=>({...ep,
      file:'/api/downloads/'+task.id+'/episodes/0',status:'ready'}))})),storage:{free:10}}),
    action(uid,op){calls.push([uid,op]);return {ok:true};}};
  const subscriptions={has:()=>true,list:()=>[],save:async(uid,b)=>{calls.push([uid,b.delivery]);return b;}};
  const server=createServer({webDir:root,family,users,downloads,sources,siteAccess,token:'test-site-only',offline,subscriptions});
  t.after(async()=>{server.closeAllConnections();if(server.listening)await new Promise(resolve=>server.close(resolve));db.close();rmSync(root,{recursive:true,force:true});});
  const req=async(user,url,body,other={},method=body?'POST':'GET')=>{
    if(!server.listening)await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/'+url,{method,
      headers:{'content-type':'application/json',...(user&&{'x-auth-token':user.token}),...other},
      body:body&&JSON.stringify(body)});
    const text=await res.text();
    return {status:res.status,text,data:text.startsWith('{')?JSON.parse(text):{},headers:res.headers};
  };
  return {tasks,source,req,admin,member,child,guest,db,users,downloads,family,siteAccess,enable,grant,allow,calls};
}
test('C01 首次启用需重新核实站点所有者，不能从 URL 或仅仅登录获得，保留原站点免 Token',async t=>{
  const {family,req,admin,member,siteAccess,db}=setup(t);
  assert.equal(family.enabled(),false);
  assert.equal((await req(admin,'family?at=test-site-only',{action:'enable'})).status,403);
  assert.equal((await req(admin,'family',{action:'enable'},{'x-owner-token':'test-site-only'})).status,200);
  assert.equal(family.enabled(),true);assert.equal(siteAccess.enabled,false);
  assert.equal((await req(member,'family',{action:'role',uid:2,role:'admin',grants:[]},{'x-owner-token':'test-site-only'})).status,403);
  assert.equal((await req(admin,'family',{action:'role',uid:1,role:'guest',grants:[]},{'x-owner-token':'test-site-only'})).status,403);
  assert.equal((await req(admin,'auth/me',{},{} ,'DELETE')).status,403);
  assert.equal((await req(member,'settings/token',{enabled:true})).status,403);
  assert.equal(siteAccess.enabled,false);
  const audit=JSON.stringify(db.prepare('SELECT * FROM family_audit').all());
  assert.ok(!audit.includes('test-site-only')&&!audit.includes(admin.token));
});
test('C01 家庭操作矩阵和撤权，成员只能提交本人只提醒订阅，访客不产生服务端记录',async t=>{
  const {enable,grant,family,req,admin,member,child,guest,source,calls}=setup(t);
  enable();grant(2,'member');grant(3,'child');
  const rules={admin:[true,true,true,true],member:[true,false,false,false],child:[false,false,false,false],guest:[false,false,false,false]};
  for(const [role,user] of [['admin',admin],['member',member],['child',child],['guest',guest],['guest',null]]){
    assert.deepEqual(['subscribe','download','files','admin'].map(action=>family.can(user?.id||0,action)),rules[role]);
    assert.equal((await req(user,'offline/confirm',{token:'abc'})).status,role==='admin'?200:403);
    assert.equal((await req(user,'subscriptions',{source,id:'101',delivery:'notify'})).status,rules[role][0]?200:403);
    assert.equal((await req(user,'subscriptions',{source,id:'101'})).status,role==='admin'?200:403);
    assert.equal((await req(user,'offline/progress',{id:'ep'})).status,role==='guest'?403:role==='child'?403:200);
  }
  grant(2,'member',['download','files']);
  assert.equal((await req(member,'subscriptions',{source,id:'101',delivery:'auto'})).status,200);
  assert.equal((await req(member,'offline/confirm',{token:'abc'})).status,200);
  grant(2,'member');
  assert.equal((await req(member,'offline/confirm',{token:'abc'})).status,403);
  assert.equal((await req(member,'offline/settings',{foo:true})).status,403);
  assert.equal(calls.filter(r=>r[1]==='confirm').length,2);
});
test('C02 受限账号及匿名范围按季复核，片库、海报、原片、预览、分片和旧链接不泄露',async t=>{
  const {enable,grant,allow,req,child,admin,tasks}=setup(t);
  enable();grant(3,'child');
  assert.throws(()=>allow(3,'103'));allow(3,'101');
  for(const route of ['offline?adult=1&view=shelf','offline?view=season&source=hongguo&seriesId=101']){
    const {data,text}=await req(child,route);
    assert.deepEqual(data.items.map(r=>r.seriesId),['101']);
    for(const denied of ['未核准','分级隐藏','invalid.example','/private','storage'])assert.ok(!text.includes(denied));
  }
  assert.deepEqual((await req(null,'offline?view=shelf')).data.items,[]);
  for(const resource of ['cover?url=x','media?url=x','tc/123/1/0.ts','stream/123','hls.m3u8','play?id=1',
    'detail?id=102','downloads','sources/active','downloads/dl-test1-abcdef/episodes/0/hls/720/0.ts']){
    assert.equal((await req(child,resource)).status,403,resource);
  }
  for(const i of [0,1,2]){
    const id=tasks[i].id;
    for(const resource of ['offline/poster/'+id,'downloads/'+id+'/episodes/0','downloads/'+id+'/episodes/0/preview.jpg',
      'downloads/'+id+'/episodes/0/hls/720/index.m3u8']){
      const res=await req(child,resource);
      assert.equal(res.status,i?403:200,resource);
      if(!i)assert.match(res.headers.get('cache-control'),/no-store/);
    }
  }
  const path='downloads/'+tasks[0].id+'/episodes/0';
  tasks[0].libraryData.adult=true;assert.equal((await req(child,path)).status,403);
  tasks[0].libraryData.adult=false;allow(3,'101',false);assert.equal((await req(child,path)).status,403);
  assert.equal((await req(admin,path)).status,200);
});

test('C02 切入儿童后此前家长登录失效。媒体票据仅供读取，仍受角色和作品撤权约束',async t=>{
  const {enable,grant,allow,req,admin,users,tasks}=setup(t);
  enable();grant(3,'child');allow(3,'101');
  const cookie=(await req(admin,'family/session',{})).headers.get('set-cookie').split(';')[0];
  const media='downloads/'+tasks[1].id+'/episodes/0';
  assert.equal((await req(null,media,null,{cookie})).status,200);
  assert.equal((await req(null,'settings/token',{enabled:true},{cookie})).status,403);
  const childSession=(await req(admin,'family/child',{uid:3},{cookie})).data;
  assert.ok(childSession.token);
  assert.equal(users.auth(admin.token),null);
  assert.equal((await req(null,media,null,{cookie})).status,403);
  assert.equal((await req(childSession,media)).status,403);
  assert.equal((await req(childSession,'family',{action:'role',uid:3,role:'admin'})).status,403);
  const fresh=await req(childSession,'family/session',{});
  assert.equal(fresh.data.role,'child');
  assert.deepEqual(fresh.data.visible,[['hongguo','101']]);
});
test('C01/C02 降权立即收窄个人档案和分集权限，普通账号不被授予管理入口',async t=>{
  const {enable,grant,allow,req,member,users,source,tasks}=setup(t);
  users.putHistory(member.id,{source,id:'101',pos:35,title:'可见一',cover:'https://invalid.example/a'});
  users.putHistory(member.id,{source,id:'102',pos:55,title:'隐藏二'});
  enable();grant(member.id,'member');
  assert.equal((await req(member,'me/history')).data.items.length,2);
  grant(member.id,'child');allow(member.id,'101');
  const history=await req(member,'me/history');
  assert.equal(history.data.items.length,1);assert.doesNotMatch(history.text,/隐藏二|invalid.example/);
  assert.equal((await req(member,'me/history',{source,id:'102',pos:150},{},'PUT')).status,403);
  assert.equal((await req(member,'offline/progress',{source,seriesId:'101',id:'episode1'})).status,403);
  assert.equal((await req(member,'offline/progress',{source,seriesId:'101',id:'episode0'})).status,200);
  const found=(await req(member,'search?q='+encodeURIComponent('核准'))).data;
  assert.deepEqual(found.items.map(r=>r.id),['101']);
  tasks[0].library.season=2;assert.deepEqual((await req(member,'search')).data.items,[]);
  assert.equal(users.listHistory(member.id).length,2);
});

test('R07 真实片单、消息、核准与共享撤销，旧私有片单名和成员候选不向儿童泄露',async t=>{
  const {createPlaylists}=await import('../playlists.mjs');
  const {createNoticeCenter}=await import('../notice-center.mjs');
  const {enable,grant,allow,db,source,family,downloads}=setup(t);
  const sources={get:id=>({id})};
  const ctx={db,downloads,sources,allowed:family.allowed,can:family.can,familyEnabled:family.enabled};
  const lists=createPlaylists(ctx),notices=createNoticeCenter(ctx);
  t.after(()=>notices.stop());
  const send=(uid,action,other)=>lists.action(uid,{scope:'u'+uid,action,...other});
  const item=id=>({source,id,title:'旧片名'+id});
  const own=send(3,'create',{name:'旧私密片单',item:item('102')}).created;
  assert.ok(own);
  enable();grant(3,'child');grant(2,'member',['share']);allow(3,'101');
  const listId=send(2,'create',{name:'外部自定义名',item:item('101')}).created;
  send(2,'add',{listId,item:item('102')});
  send(2,'share',{listId,shared:true});
  for(const seriesId of ['101','102','103'])notices.inbox.record({kind:'download',source,seriesId,version:seriesId,sequence:1});
  const before=lists.list(3,true);
  assert.doesNotMatch(JSON.stringify(before),/旧私密片单|外部自定义名|旧片名|未核准|分级隐藏/);
  assert.deepEqual(before.lists.flatMap(l=>l.items.map(r=>r.id)),['101']);
  const message=notices.list(3,true);
  assert.equal(message.items.length,1);assert.equal(message.items[0].title,'已核准');
  assert.throws(()=>send(3,'remove',{listId,item:item('101')}));
  grant(2,'member');
  assert.ok(!lists.list(3,true).lists.some(l=>l.id===listId));
  allow(3,'101',false);
  assert.deepEqual(notices.list(3,true).items,[]);
  assert.equal(notices.action(3,{scope:'u3',action:'open',id:message.items[0].id}).changed,true);
});

test('C01 队列管理独立授权不等于提交下载、修改全站设置或删除记录',async t=>{
  const {member,enable,grant,req}=setup(t);enable();grant(2,'member',['tasks']);
  for(const [path,method] of [['downloads','POST'],['downloads/settings','GET'],['downloads/settings','POST'],
    ['downloads/dl-test0-abcdef','DELETE'],['offline/restore','POST'],['settings/token','POST']]){
    const res=await req(member,path,method==='POST'?{}:null,{},method);
    assert.equal(res.status,403,path);
  }
});

test('R07 儿童不能提交旧整库清空、按剧删除、改写偏好或退出其他设备',async t=>{
  const {req,enable,grant,allow,users,child}=setup(t);
  users.putHistory(3,{source:'hongguo',id:'101',title:'核准',pos:29});
  users.putHistory(3,{source:'hongguo',id:'102',title:'不显示',pos:30});
  enable();grant(3,'child');allow(3,'101');
  for(const path of ['me/history','me/history/hongguo/102','me/history/hongguo/101'])
    assert.equal((await req(child,path,null,{},'DELETE')).status,403);
  assert.equal((await req(child,'me/prefs',{rate:1.5},{},'PUT')).status,403);
  assert.equal((await req(child,'me/play-sessions/revoke',{id:'1'})).status,403);
  assert.equal(users.listHistory(3).length,2);
});
