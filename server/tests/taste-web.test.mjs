import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const source=readFileSync(new URL('../../web/app.js',import.meta.url),'utf8');
const archive=source.slice(source.indexOf("  const archivedSource ="),source.indexOf("  function isAdult(item)"));
const script=archive+source.slice(source.indexOf("  const tasteKey="),source.indexOf("  let tasteBatch="));
function fixture() {
  const rows=new Map(),requests=[];
  let owner='guest',adult=false,send=async()=>({ok:true});
  const ctx={tasteOwner:()=>owner,adultEnabled:()=>adult,tasteHistory:()=>[{id:'old'}],
    localStorage:{getItem:k=>rows.get(k),setItem:(k,v)=>rows.set(k,v)},LIST_TIMEOUT_MS:100,
    postJson:(path,body)=>{requests.push({path,body});return send();}};
  vm.runInNewContext(script,ctx);
  return {ctx,requests,login:x=>{owner=x;},adult:x=>{adult=x;},respond:x=>{send=x;}};
}
test('推荐请求上传访客数据但不串入个人账号，重复观看快照只取最新',async()=>{
  const f=fixture(),e={source:'demo',id:'1',kind:'watch',episodeId:'ep',sessionId:'p',watchedMs:12000};
  f.ctx.recordTaste(e);
  f.ctx.recordTaste({...e,watchedMs:26000});
  await f.ctx.tasteRequest('/api/for-you',{batch:1,exclude:['demo|2']});
  const guest=f.requests[0].body;
  assert.equal(guest.owner,'guest');
  assert.equal(guest.guest.events.length,1);
  assert.equal(guest.guest.events[0].watchedMs,26000);
  assert.equal(guest.exclude[0],'demo|2');
  f.login('u1');
  await f.ctx.recordTaste(e);
  assert.equal(f.requests[1].body.owner,'u1');
  assert.equal(f.requests[1].body.guest,undefined);
  assert.equal(f.requests[1].body.seeds,undefined);
});
test('访客偏好只保存在本浏览器，迟到响应不跨身份或显示范围写入',async()=>{
  const f=fixture();
  f.respond(async()=>({patch:{scope:0,prefs:{liked:['仙侠']}}}));
  await f.ctx.tasteRequest('/api/taste',{change:{type:'genres'}});
  assert.equal(f.ctx.tasteRead('guest').prefs[0].liked[0],'仙侠');
  let release;
  f.respond(()=>new Promise(r=>{release=r;}));
  const pending=f.ctx.tasteRequest('/api/taste',{change:{type:'reset'}});
  f.login('u2');release({patch:{scope:0,prefs:{liked:[]}}});
  await assert.rejects(pending,/状态已变化/);
  assert.equal(f.ctx.tasteRead('guest').prefs[0].liked[0],'仙侠');
});

test('发送失败保留独立账号队列，只允许同一已核实身份重试',async()=>{
  const f=fixture(),event={source:'demo',id:'x',kind:'watch',episodeId:'e',sessionId:'s',at:42,watchedMs:12000};
  f.login('u1');f.respond(async()=>{throw Error('offline');});
  await f.ctx.recordTaste(event);
  assert.equal(f.ctx.tasteRead('u1').events.length,1);
  f.login('u2');f.respond(async()=>({ok:true}));
  await f.ctx.flushTaste();
  assert.equal(f.requests.length,1);
  await f.ctx.recordTaste({...event,id:'y'});
  assert.equal(f.requests[1].body.owner,'u2');
  assert.equal(f.requests[1].body.change.events[0].id,'y');
  f.login('u1');await f.ctx.flushTaste();
  assert.equal(f.requests[2].body.owner,'u1');
  assert.equal(f.requests[2].body.change.events[0].id,'x');
  assert.equal(f.ctx.tasteRead('u1').events.length,0);
});

test('归档前的偏好保留在原队列，不上传、不阻塞活跃来源的个性化记录',async()=>{
  const f=fixture();
  for(const owner of ['guest','u1']){
    f.login(owner);
    const event=source=>({source,id:'x',kind:'watch',episodeId:'e',sessionId:'s',at:42,watchedMs:12000});
    f.ctx.tasteWrite(owner,{events:[event('niuniu'),event('hongguo')]});
    if(owner==='guest')await f.ctx.tasteRequest('/api/for-you',{batch:1});
    else await f.ctx.flushTaste();
    const payload=f.requests.at(-1).body;
    assert.equal(payload.owner,owner);
    const rows=owner==='guest'?payload.guest.events:payload.change.events;
    assert.deepEqual(Array.from(rows,row=>row.source),['hongguo']);
    assert.equal(f.ctx.tasteRead(owner).events[0].source,'niuniu');
  }
});
