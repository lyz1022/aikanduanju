import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {openDb} from '../db.mjs';
import {createPlaylists} from '../playlists.mjs';

const demo=(id,over={})=>({source:'hongguo',id,title:'剧 '+id,...over});
function fixture(t){
  const dir=mkdtempSync(path.join(tmpdir(),'ak-lists-'));
  const db=openDb(dir);
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  db.exec("INSERT INTO users VALUES (1,'one','','',0),(2,'two','','',0),(3,'kid','','',0)");
  const actions={1:new Set(['playlists','share','watch','playlistNames']),2:new Set(['playlists','watch','playlistNames']),3:new Set(['watch']),0:new Set(['watch'])};
  const flags={family:false,local:true};
  const known=new Set(),sources=new Map([['hongguo',{name:'红果'}],['other',{name:'其他'}],['huangguo',{name:'分级'}]]);
  const tasks=[];
  const ctx={db,sources,downloads:{shelfTasks:()=>tasks},knownMature:k=>known.has(k),
    familyEnabled:()=>flags.family,localEnabled:()=>flags.local,can:(user,op)=>!!actions[user]?.has(op),
    allowed:(uid,item)=>uid!==3||item.source==='hongguo'&&item.id==='1'&&!item.adult};
  let lists=createPlaylists(ctx);
  const get=(uid=1,adult=false)=>lists.list(uid,adult);
  const send=(uid,action,listId,body={})=>lists.action(uid,{scope:'u'+uid,action,listId,...body});
  const create=(name='晚饭后')=>send(1,'create',null,{name}).created;
  const add=(listId,item,adult=false)=>send(1,'add',listId,{item,adult});
  const guest=keys=>lists.guest({scope:'guest',keys});
  return {get,send,add,create,db,flags,actions,tasks,known,sources,guest,restart:()=>{lists=createPlaylists(ctx);}};
}
test('B09.1 收藏与片单独立，按来源与剧号去重，重登后顺序、名称及稍后再看保留',t=>{
  const {db,get,send,add,create,restart}=fixture(t);
  db.exec("INSERT INTO subscriptions VALUES (1,'hongguo','1','v',1,'{}','{}',1,1)");
  db.exec("INSERT INTO favorites(user_id,source,vod_id,created_at) VALUES(1,'hongguo','1',1)");
  const id=create();
  add(id,demo('1'));add(id,demo('2'));add(id,demo('1'));
  add(id,demo('1',{source:'other'}));add('later',demo('1'));
  send(1,'rename',id,{name:'  晚安  '});
  send(1,'move',id,{item:demo('1',{source:'other'}),direction:-1});
  restart();
  const own=get().lists;
  assert.equal(own[0].id,'later');assert.equal(own[0].items.length,1);
  assert.equal(own[1].name,'晚安');assert.equal(own[1].shared,false);
  assert.deepEqual(own[1].items.map(x=>x.source+x.id),['hongguo1','other1','hongguo2']);
  send(1,'remove',id,{item:demo('1')});
  assert.equal(get().lists[1].items.length,2);
  assert.equal(get().lists[0].items.length,1);
  for(const table of ['subscriptions','favorites'])assert.equal(db.prepare('SELECT count(*) n FROM '+table).get().n,1);
  assert.throws(()=>send(1,'delete',id));
  assert.throws(()=>send(1,'delete','later'));
  const clean=create('移除');send(1,'delete',clean);
  assert.equal(get().lists.length,2);
  db.exec('DELETE FROM users WHERE id=1');
  assert.throws(()=>get(1));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM playlist_items').get().n,0);
});
test('B09.2 账号切换、访客、越权修改和陈旧请求不出现旧账号数据',t=>{
  const {get,send,add,create,guest}=fixture(t);
  const id=create();add(id,demo('1'));
  assert.deepEqual(get(2).lists.map(s=>s.items),[[]]);
  assert.throws(()=>send(2,'rename',id,{name:'冒用'}));
  assert.throws(()=>send(2,'rename',id,{name:'冒用',scope:'u1'}));
  assert.throws(()=>send(2,'create',null,{name:'冒用',scope:'u1'}));
  assert.throws(()=>send(0,'create',null,{name:'访客'}));
  assert.throws(()=>get(0));
  assert.equal(guest([demo('1')]).items.length,1);
  assert.equal('lists' in guest([]),false);
  assert.equal(get(1).lists[1].name,'晚饭后');
});
test('B09.3 同意共享前不开放，撤销与重复检查、已失效请求、只读及受限成员均按当前权限',t=>{
  const {get,send,add,create,flags,actions,tasks}=fixture(t);
  const id=create('未知分级剧');
  const share=shared=>send(1,'share',id,{shared});
  add(id,demo('1',{cover:'https://invalid.example/private.jpg'}));
  add(id,demo('2',{title:'不适合',cover:'https://invalid.example/limited.jpg'}));
  add(id,demo('3',{source:'huangguo',adult:true}),true);
  tasks.push({id:'dl-test-abc123',source:'hongguo',seriesId:'1',title:'核准剧',episodes:[{file:'v.mp4',status:'done',bytes:100}]});
  assert.throws(()=>share(true));
  flags.family=true;
  assert.equal(get(2,true).lists.length,1);
  share(true);
  const lists=get(2);
  assert.equal(lists.lists.length,2);assert.equal(lists.lists[1].items.length,2);
  assert.equal(lists.lists[1].readOnly,true);
  assert.doesNotMatch(JSON.stringify(lists),/invalid\.example/);
  const kid=get(3,true);
  const shown=kid.lists.find(r=>r.id===id);
  assert.equal(shown.items.length,1);assert.equal(shown.items[0].title,'核准剧');
  assert.doesNotMatch(JSON.stringify(kid),/private|limited|未知分级剧|不适合|huangguo|position|total|hidden|owner/);
  for(const action of ['remove','rename','delete','move','add','share'])assert.throws(
    ()=>send(2,action,id,{name:'改',direction:-1,item:demo('1'),shared:true}));
  const open=()=>send(2,'open',id,{item:demo('1')});
  assert.equal(open().target.kind,'local');
  assert.throws(()=>send(3,'open',id,{item:demo('2')}));
  actions[3].delete('watch');assert.throws(()=>get(3));
  actions[1].delete('share');assert.throws(open);assert.equal(get(2).lists.length,1);
  actions[1].add('share');share(false);assert.throws(open);
  share(true);flags.family=false;assert.throws(open);assert.equal(get(2).lists.length,1);
});
test('B09.3 最新分级和显示变化只改变可见项，排序保持被隐藏项原位，空共享不泄露数量',t=>{
  const {get,send,add,create,flags,known,tasks}=fixture(t);
  const id=create();flags.family=true;
  for(const ref of ['1','2','3'])add(id,demo(ref));
  send(1,'share',id,{shared:true});
  known.add('hongguo|2');
  send(1,'move',id,{direction:-1,item:demo('3')});
  assert.deepEqual(get(1,true).lists[1].items.map(o=>o.id),['3','2','1']);
  assert.deepEqual(get(2).lists[1].items.map(o=>o.id),['3','1']);
  assert.throws(()=>send(1,'remove',id,{item:demo('2')}));
  tasks.push({source:'hongguo',seriesId:'1',libraryData:{adult:true}});
  known.add('hongguo|3');
  assert.deepEqual(get(1).lists[1].items,[]);
  assert.equal(get(2).lists.length,1);
  assert.equal(get(2,true).lists[1].items.length,3);
  assert.equal(get(1,true).lists[1].items.length,3);
});
test('B09 离线上架证据按来源与实际可播记录核对，源下架不清条目或失去本地入口',t=>{
  const {sources,flags,tasks,add,get,send,guest}=fixture(t);
  add('later',demo('4',{cover:'https://poster.example/demo.jpg?at=should-not-leak'}));
  const open=()=>send(1,'open','later',{item:demo('4')});
  assert.equal(open().target.kind,'online');
  sources.delete('hongguo');
  assert.equal(open().target.kind,'unavailable');
  const file={epId:'1',bytes:3,file:'file.mp4',status:'done'};
  tasks.push({id:'dl-test-123abc',source:'other',seriesId:'4',episodes:[file]});
  assert.equal(open().target.kind,'unavailable');
  tasks.push({id:'dl-test-abc123',source:'hongguo',seriesId:'4',episodes:[file]});
  assert.deepEqual(open().target,{kind:'local',source:'hongguo',id:'4'});
  assert.equal(guest([demo('4')]).items[0].kind,'local');
  assert.match(get().lists[0].items[0].cover,/^\/api\/offline\/poster\//);
  file.superseded=true;assert.equal(open().target.kind,'unavailable');
  assert.doesNotMatch(JSON.stringify(get()),/should-not-leak/);
  file.superseded=false;flags.local=false;
  assert.equal(open().target.kind,'unavailable');
});

test('B09 HTTP 陈旧授权、跨账号写、仅访客只读投影、撤权后旧打开链接均按当前会话重查',async t=>{
  const {createServer}=await import('../http.mjs');
  const {UserStore}=await import('../users.mjs');
  const {db,actions,flags,sources}=fixture(t);
  const users=new UserStore(db),token=users.issueToken(1),second=users.issueToken(2);
  flags.family=true;
  const playlists=createPlaylists({db,sources,familyEnabled:()=>flags.family,can:(u,p)=>actions[u].has(p)});
  const server=createServer({playlists,users,sources,webDir:process.cwd(),siteAccess:{enabled:false},token:'site-only'});
  await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
  t.after(()=>new Promise(ok=>server.close(ok)));
  const req=async(tok,body,guest=false)=>{
    const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/'+(guest?'playlists/guest':'me/playlists'),{
      method:body?'POST':'GET',headers:{'content-type':'application/json',...(tok&&{'x-auth-token':tok})},body:body&&JSON.stringify(body)});
    return {status:response.status,json:await response.json(),cache:response.headers.get('cache-control')};
  };
  const privateList=await req(token,{scope:'u1',action:'create',name:'私有',item:demo('1')});
  assert.equal(privateList.status,200);assert.equal(privateList.cache,'no-store');
  const listId=privateList.json.created;
  const open={scope:'u2',action:'open',listId,item:demo('1')};
  assert.equal((await req(second,open)).status,403);
  assert.equal((await req(second,{scope:'u1',action:'rename',listId,name:'冒用'})).status,401);
  assert.equal((await req(token,{scope:'u1',action:'share',listId,shared:true})).status,200);
  assert.equal((await req(second,open)).json.target.kind,'online');
  assert.equal((await req(null,{scope:'guest',keys:[demo('1')]},true)).status,200);
  assert.equal((await req(second,{scope:'guest',keys:[demo('1')]},true)).status,401);
  actions[1].delete('share');
  assert.equal((await req(second,open)).status,403);
  users.logout(second);
  assert.equal((await req(second)).status,401);
  assert.equal((await req(null)).status,401);
});

test('B09 未授权的创建和加入整体回滚，已有私有片单不会被新提交更换成其他标题',t=>{
  const {get,send,db,create,add}=fixture(t);
  assert.throws(()=>send(1,'create',null,{name:'拒绝的片单',item:demo('9',{adult:true})}));
  assert.equal(db.prepare("SELECT COUNT(*) n FROM playlists WHERE name='拒绝的片单'").get().n,0);
  const a=create();add(a,demo('1'));
  add(a,demo('1',{title:'其他标题'}));
  assert.equal(get().lists[1].items[0].title,'剧 1');
  assert.throws(()=>send(1,'add',a,{item:demo('https://private.invalid/')}),'链接不能作为作品身份');
  assert.throws(()=>send(1,'create',null,{name:' '}));
  assert.equal(get().lists.length,2);
});

test('B09 公开候选后来出现新分级，已共享的普通来源不泄露目录元数据',t=>{
  const {db,sources,actions}=fixture(t);
  db.exec('CREATE TABLE taste_catalog(k TEXT PRIMARY KEY,entry TEXT,stamp INTEGER)');
  const pl=createPlaylists({db,sources,can:(uid,action)=>actions[uid].has(action),familyEnabled:()=>true,allowed:()=>true});
  const created=pl.action(1,{scope:'u1',action:'create',name:'今晚',item:demo('1')}).created;
  pl.action(1,{scope:'u1',action:'share',shared:true,listId:created});
  db.prepare('INSERT INTO taste_catalog VALUES(?,?,1)').run('hongguo|1',JSON.stringify(demo('1',{title:'受限短剧',adult:true})));
  assert.equal(pl.list(2).lists.length,1);
  assert.equal(pl.list(2,true).lists[1].items[0].adult,true);
});
