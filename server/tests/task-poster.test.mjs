// 红果样本用签名参数、无标准扩展名的图片。只走本机临时片库和回环图床。
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createPosterCache} from '../poster-cache.mjs';
import {createServer} from '../http.mjs';
import {task,episode,fixture} from './task-fixture.mjs';
import {setup} from './release24-acl-fixture.mjs';

const jpg=await fs.readFile(new URL('../../web/posters/home.webp',import.meta.url));
const source='hongguo',seriesId='7191234567890123456';
const signed='https://cdn.example.org/poster~tplv.image?sign=task-secret&expires=123';
const auth={authorization:'Bearer test'};
async function listen(server){
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  return 'http://127.0.0.1:'+server.address().port;
}
async function station(t,raw=signed){
  const hits=[],lookups=[];
  const upstream=http.createServer((req,res)=>{
    hits.push(req.url);
    if(req.url.startsWith('/expired'))return res.writeHead(403).end();
    if(req.url.startsWith('/video'))return res.writeHead(200,{'content-type':'video/mp4'}).end('not a cover');
    res.writeHead(200,{'content-type':'image/webp','content-length':jpg.length});res.end(jpg);
  });
  await listen(upstream);
  t.after(()=>upstream.close());
  t.mock.method(https,'request',o=>{
    assert.equal(o.hostname,'cdn.example.org');
    return http.request({hostname:'127.0.0.1',port:upstream.address().port,path:o.path});
  });
  const row=task(1,[episode(0,'pending')],{status:'queued',seriesId,restoreQueued:true,cover:raw});
  const f=await fixture(t,[row],[row.id]);
  const cache=createPosterCache({dir:path.join(f.options.dataDir,'online-posters')});
  await cache.status();
  const catalog={detail:async(s,id,options)=>{lookups.push({s,id,options});return {source:s,id,cover:signed};}};
  const server=createServer({downloads:f.downloads,sources:{get:()=>({builtin:true})},catalog,token:'test',webDir:process.cwd(),posterCache:cache});
  const base=await listen(server);
  t.after(async()=>{await new Promise(r=>server.close(r));await cache.close();});
  const cover=(await f.summary()).tasks[0].cover;
  const get=(url=cover,headers=auth)=>fetch(base+url,{headers,redirect:'error'});
  return {...f,get,cache,hits,lookups,catalog,cover,local:'/api/offline/poster/'+row.id};
}

test('排队、下载、暂停、完成和失败的任务摘要不传签名，按浏览器可访问的本站地址取图',async t=>{
  const {groupSummary}=await import('../task-groups.mjs');
  for(const status of ['queued','running','paused','merging','done','failed']){
    const row=task(1,[episode(0,status==='queued'?'pending':'done')],{status,cover:signed,seriesId});
    const url='/api/offline/poster/'+row.id;
    const summary={...row,progress:{},...(status!=='queued'&&{cover:url+'?v=123',remoteCover:signed})};
    const out=await groupSummary([row],{rows:new Map([[row.id,summary]]),excluded:()=>false,verify:async()=>new Set()});
    assert.equal(out.cover,url+(status==='queued'?'?':'?v=123&')+'fallback=1');
    assert.doesNotMatch(JSON.stringify(out),/task-secret|cdn.example.org|expires=/);
  }
});

test('旧任务只有本地路径且缺少原图地址时，可按本季剧号找回原图',async()=>{
  const {groupSummary}=await import('../task-groups.mjs');
  const row=task(1,[episode(0,'done')],{status:'done',seriesId,cover:''});
  const url='/api/offline/poster/'+row.id;
  const summary={...row,progress:{},cover:url,remoteCover:''};
  const out=await groupSummary([row],{rows:new Map([[row.id,summary]]),excluded:()=>false,verify:async()=>new Set()});
  assert.equal(out.cover,url+'?fallback=1');
  assert.ok(!out.remoteCover);
});

test('在册任务先用本地，再查已有持久缓存；普通离线读取保持只读，外部不能指定其他目标',async t=>{
  const c=await station(t);
  assert.equal(c.cover,c.local+'?fallback=1');
  assert.equal((await c.get(c.cover,{})).status,401);
  assert.equal((await c.get(c.local)).status,404);
  assert.equal((await c.get('/api/offline/poster/dl-other-aaaaaa?fallback=1')).status,404);
  assert.equal(c.hits.length,0);
  await c.cache.put('image:'+signed,jpg,'image/webp');
  const res=await c.get(c.cover+'&u=https%3A%2F%2Fother.invalid');
  assert.equal(res.status,200);assert.equal(res.headers.get('x-poster-cache'),'hit');
  assert.deepEqual(Buffer.from(await res.arrayBuffer()),jpg);
  const file=path.join(c.dir,'poster.webp');
  await fs.writeFile(file,jpg);
  const local=await c.get();
  assert.equal(local.status,200);assert.equal(local.headers.get('content-type'),'image/jpeg');
  assert.equal(local.headers.get('x-poster-cache'),null);
  assert.deepEqual(await fs.readFile(file),jpg);
  assert.equal(c.hits.length+c.lookups.length,0);
});

test('未命中缓存时仅取在册的完整地址，再次打开不重取，不改任务和原文件',async t=>{
  const c=await station(t);
  const initial=await fs.readFile(c.state);
  for(let i=0;i<3;i++)await c.summary();
  assert.equal(c.hits.length,0);
  const res=await c.get();
  assert.equal(res.status,200);assert.equal(res.headers.get('location'),null);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()),jpg);
  for(let i=0;i<40&&!(await c.cache.status()).count;i++)await delay(15);
  assert.equal((await c.get()).headers.get('x-poster-cache'),'hit');
  assert.deepEqual(c.hits,['/poster~tplv.image?sign=task-secret&expires=123']);
  assert.deepEqual(await fs.readFile(c.state),initial);
  assert.deepEqual(await fs.readdir(c.dir),[]);
});

test('签名失效时只重取同剧资料，拒绝不同剧号的候选和非图片响应',async t=>{
  const c=await station(t,'https://cdn.example.org/expired?sig=hidden');
  const res=await c.get();
  assert.equal(res.status,200);assert.deepEqual(Buffer.from(await res.arrayBuffer()),jpg);
  assert.deepEqual(c.lookups,[{s:source,id:seriesId,options:{metadataOnly:true,verifyIdentity:true}}]);
  assert.equal(c.hits.length,2);
  await t.test('不同剧号不可替代',async tt=>{
    const other=await station(tt,'https://cdn.example.org/video?id=1');
    other.catalog.detail=async()=>({source,id:'1',cover:signed});
    const bad=await other.get();
    assert.equal(bad.status,404);assert.equal(other.hits.length,1);
    assert.equal((await other.cache.status()).count,0);
  });
});

test('开启备用取图不扩大成员、儿童或其他账号的海报权限',async t=>{
  const a=await setup({accounts:true});t.after(a.close);
  await a.family.library.ready;
  const {member,trusted}=a.actors;
  const url='offline/poster/'+a.task('1000000101').id+'?fallback=1';
  for(const actor of [member,trusted])assert.equal((await a.req(actor,url)).status,403);
});

test('儿童获准本地观看也不能由备用图触发站外请求',async t=>{
  const a=await setup();t.after(a.close);
  const url='offline/poster/'+a.task('1000000101').id+'?fallback=1';
  assert.equal((await a.req(a.actors.child,url)).status,200);
  t.mock.method(a.downloads,'servePoster',async()=>{throw Object.assign(Error('missing'),{code:'NOT_FOUND'});});
  const origin=t.mock.method(a.downloads,'posterOrigin',()=>null);
  assert.equal((await a.req(a.actors.child,url)).status,404);
  assert.equal(origin.mock.callCount(),0);
});
