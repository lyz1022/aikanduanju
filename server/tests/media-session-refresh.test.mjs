import test from 'node:test';
import assert from 'node:assert/strict';
import {setup,key} from './release24-acl-fixture.mjs';

async function fixture(t){
  const a=await setup({accounts:true});
  t.after(a.close);
  await a.family.library.ready;
  const task=a.task(key.seriesId).id;
  const refresh=(actor,cookie)=>a.req(actor,'family/session',{},cookie?{cookie}:{});
  const media=cookie=>Promise.all([
    a.req(null,'offline/poster/'+task,undefined,{cookie}),
    a.req(null,'downloads/'+task+'/episodes/0',undefined,{cookie,range:'bytes=0-63'}),
  ]);
  return {...a,refresh,media};
}
function ticket(result){
  assert.equal(result.status,200);
  const cookie=result.headers.get('set-cookie');
  assert.ok(/^ak_media=[a-f0-9]{48}; HttpOnly; SameSite=Strict; Path=\/api\/; Max-Age=86400/.test(cookie));
  return cookie.split(';')[0];
}
function expectMedia(pair,denied){
  assert.deepEqual(pair.map(row=>row.status),denied?[denied,denied]:[200,206]);
  if(!denied){
    assert(pair[0].bytes.length>0);assert.equal(pair[1].bytes.length,64);
    for(const row of pair)assert.equal(row.headers.get('cache-control'),'private, no-store');
  }
}

test('同次登录轮询家庭状态时，已经发出的海报和视频分段仍可读取，不续期登录',{timeout:30000},async t=>{
  const {actors:{admin},family,db,refresh,media,req}=await fixture(t);
  const cookie=ticket(await refresh(admin));
  expectMedia(await media(cookie));
  const stored=()=>db.prepare('SELECT created_at,expires_at FROM auth_tokens WHERE token=?').get(admin.token);
  const before=stored();
  // 两个 HTTP 请求已携带同一张票据到达服务端。在片库就绪点等待刷新结束，稳定覆盖并发窗口。
  const library=family.library,ready=library.ready;
  const arrivals=Promise.withResolvers(),release=Promise.withResolvers();
  let count=0,response;
  library.ready={then(ok,bad){
    release.promise.then(ok,bad);
    if(++count===2)arrivals.resolve();
  }};
  const pending=media(cookie);
  try{
    await arrivals.promise;
    library.ready=ready;
    response=await refresh(admin,cookie);
  }finally{
    library.ready=ready;release.resolve();
  }
  expectMedia(await pending);
  assert.equal(response.status,200);
  assert(!response.headers.has('set-cookie'));
  assert.deepEqual(stored(),before);
  assert.equal((await req(null,'auth/me',undefined,{cookie})).status,401);
  db.prepare('UPDATE auth_tokens SET expires_at=1 WHERE token=?').run(admin.token);
  expectMedia(await media(cookie),401);
  assert.equal((await refresh(admin,cookie)).status,401);
});

test('同账号重新登录、切换账号、退出或撤销权限后不沿用旧媒体票据',{timeout:30000},async t=>{
  const {actors:{admin,trusted,child},family,access,req,media,refresh}=await fixture(t);
  const old=ticket(await refresh(admin));
  const again=await req(null,'auth/login',{username:admin.username,password:'test-only-admin'},{cookie:old});
  const current=ticket(again);
  assert(current!==old);
  assert(access.auth(admin.token)); // 旧登录仍可用，但在本浏览器被替换的旧媒体票据应失效。
  expectMedia(await media(old),401);expectMedia(await media(current));
  family.claimLocal(trusted.id,key.source,key.seriesId);
  const switched=ticket(await refresh(trusted,current));
  assert(switched!==current);
  expectMedia(await media(current),401);expectMedia(await media(switched));
  assert.equal((await req(admin,'accounts',{action:'update',uid:trusted.id,role:'member',grants:['download'],
    platforms:['hema'],revision:access.revision()})).status,200);
  expectMedia(await media(switched),401);
  const approve=value=>req(admin,'family',{action:'approval',uid:child.id,revision:access.revision(),...key,value});
  assert.equal((await approve(true)).status,200);
  const kid=ticket(await refresh(child));
  expectMedia(await media(kid));
  assert.equal((await approve(false)).status,200);
  expectMedia(await media(kid),403);
  assert.equal((await req(child,'auth/logout',{}, {cookie:kid})).status,200);
  expectMedia(await media(kid),401);
});
