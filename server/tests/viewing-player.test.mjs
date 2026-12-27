import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {createViewing} from '../viewing.mjs';

const source=readFileSync(new URL('../../web/viewing-player.js',import.meta.url),'utf8');
const grant=(overrides={})=>({allowed:true,reason:'',remainingMs:null,untilMs:null,limited:false,...overrides});
const denied=reason=>grant({allowed:false,limited:true,reason,untilMs:0});
const flush=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(){
  let clock=0,serial=0;
  const pending=new Map(),posts=[],stops=[];
  const env={user:'u1',auth:'one',limited:false,video:{paused:false,readyState:4,playbackRate:1}};
  const document={hidden:false},window={};
  vm.runInNewContext(source,{window,document,performance:{now:()=>clock},
    setTimeout(fn,ms){pending.set(++serial,{fn,at:clock+ms});return serial;},
    clearTimeout:id=>pending.delete(id)});
  const advance=async ms=>{
    const target=clock+ms;
    for(;;){
      const first=[...pending.entries()].sort((a,b)=>a[1].at-b[1].at)[0];
      if(!first||first[1].at>target)break;
      pending.delete(first[0]);clock=first[1].at;
      first[1].fn();await flush();
    }
    clock=target;
  };
  const watch=sessionId=>({owner:env.user,elapsed:0,
    signal:{sessionId,id:'0123',source:'local',title:'示例',adult:true,episodeId:'not-sent',cover:'private'}});
  const manager=window.createViewingPlayer({$:()=>env.video,owner:()=>env.user,login:()=>env.auth,
    sampleNow:w=>env.sampleNow?.(w),
    limited:()=>env.limited,stop:message=>{stops.push(message);env.onStop?.();},
    postJson:(path,body,options)=>new Promise((resolve,reject)=>{
      posts.push({path,body:structuredClone(body),options,resolve,reject,actor:env.user});
      if(env.pulse)resolve(env.pulse(body));
    })});
  return {...manager,env,watch,posts,stops,advance,document,pending,now:()=>clock};
}

test('真正起播时开始，短看也独立累计，暂停/关闭不重复、不写历史',async()=>{
  const f=fixture(),w=f.watch('session-1');
  f.sample(w,false);assert.equal(f.posts.length,0);
  f.sample(w,true);f.sample(w,true);
  assert.equal(f.posts.length,1);
  assert.deepEqual(f.posts[0].body,{source:'local',id:'0123',title:'示例',adult:true,
    session:'session-1',elapsedMs:0,active:true,seq:1});
  f.posts[0].resolve(grant());await flush();
  f.document.hidden=true;
  w.elapsed=2150.9;await f.advance(4999);f.sample(w,true);assert.equal(f.posts.length,1);
  await f.advance(1);assert.equal(f.posts.length,2);
  w.elapsed=2549.9;f.sample(w,false);f.sample(w,false);f.end(w);f.end(w);
  assert.deepEqual(f.posts.map(p=>[p.body.elapsedMs,p.body.active,p.body.seq]),[[0,true,1],[2150,true,2],[2549,false,3]]);
  assert.ok(f.posts.every(p=>p.path==='/api/me/viewing/pulse'));
  assert.equal(f.posts[2].options.keepalive,true);
  assert.equal(f.pending.size,0);
  f.posts[1].resolve(denied('daily'));await flush();assert.deepEqual(f.stops,[]);
});

test('跨集切换补报本集，旧集的答复和过期样本都不能停止新集',async()=>{
  const f=fixture(),old=f.watch('first'),next=f.watch('second');
  f.sample(old,true);old.elapsed=975;f.sample(next,true);
  f.posts[0].resolve(denied('window'));f.posts[1].resolve(denied('daily'));
  f.sample(old,true);f.end(old);await flush();
  assert.deepEqual(f.posts.map(p=>[p.body.session,p.body.active,p.body.seq]),[['first',true,1],['first',false,2],['second',true,1]]);
  assert.deepEqual(f.stops,[]);
  f.posts[2].resolve(denied('window'));await flush();
  assert.match(f.stops[0],/时段/);assert.equal(f.stops.length,1);
  assert.equal(f.posts.at(-1).body.active,false);
  assert.equal(f.pending.size,0);
});

test('暂停取消旧期限，恢复沿用递增序号，服务端剩余额度截止只停止一次',async()=>{
  const f=fixture(),w=f.watch('resume');
  f.sample(w,true);
  f.posts[0].resolve(grant({limited:true,remainingMs:1400,untilMs:1400}));await flush();
  await f.advance(500);w.elapsed=500;f.sample(w,false);
  await f.advance(5000);assert.deepEqual(f.stops,[]);
  f.sample(w,true);
  f.posts[1].resolve(denied('window'));await f.advance(210);
  f.posts[2].resolve(grant({limited:true,remainingMs:900,untilMs:900}));await flush();
  await f.advance(689);assert.deepEqual(f.stops,[]);
  f.env.onStop=()=>{w.elapsed=1400;f.sample(w,false);f.end(w);};
  await f.advance(1);
  assert.equal(f.stops.length,1);assert.match(f.stops[0],/今日|当天/);
  assert.deepEqual(f.posts.map(p=>p.body.seq),[1,2,3,4]);
  assert.equal(f.posts.at(-1).body.elapsedMs,1400);
  await f.advance(12000);assert.equal(f.stops.length,1);
});

test('跨端调整后按新时段停止；新请求在途不能续长上一个截止时间',async()=>{
  const f=fixture(),w=f.watch('allowance');
  f.sample(w,true);f.posts[0].resolve(grant());await flush();
  w.elapsed=4950;await f.advance(5000);
  f.posts[1].resolve(grant({limited:true,remainingMs:15000,untilMs:5600}));await flush();
  w.elapsed=9880;await f.advance(5000);assert.equal(f.posts.length,3);
  await f.advance(600);assert.match(f.stops[0],/时段/);
  f.posts[2].resolve(grant());await flush();assert.equal(f.pending.size,0);
});

test('更换会话或账号不发送旧数据，重置后旧限额和旧答复失效，访客不记入账号',async()=>{
  const f=fixture(),a=f.watch('old'),b=f.watch('new');
  f.sample(a,true);f.env.auth='rotated';f.end(a);
  f.posts[0].resolve(denied('daily'));await flush();assert.equal(f.posts.length,1);
  f.sample(b,true);f.posts[1].resolve(grant({limited:true,untilMs:100}));await flush();
  f.env.user='u2';f.reset();f.sample(b,true);await f.advance(1000);
  f.env.user='guest';f.sample(f.watch('guest'),true);
  assert.equal(f.posts.length,2);assert.deepEqual(f.stops,[]);assert.equal(f.pending.size,0);
});

test('受限账号网络失败、无响应或答复无效时保护，无时限账号不中断',async()=>{
  for(const mode of ['reject','hang','malformed','server','free']){
    const f=fixture(),w=f.watch(mode);
    f.env.limited=!['free','server'].includes(mode);
    f.sample(w,true);
    if(mode==='server'){
      f.posts[0].resolve(grant({limited:true,untilMs:30000}));await flush();await f.advance(5000);
    }
    if(mode==='malformed')f.posts.at(-1).resolve({});
    else if(mode!=='hang')f.posts.at(-1).reject(new Error('offline'));
    await flush();await f.advance(5100);
    if(mode==='free'){assert.deepEqual(f.stops,[]);assert.equal(f.posts.length,2);}
    else {assert.equal(f.stops.length,1,mode);assert.match(f.stops[0],/网络|核实/);}
    f.end(w);assert.equal(f.pending.size,0);
  }
});

test('同账号电视实耗 55 秒，网页短看到限；用真实计时服务验证暂停不扣时且不留逐剧记录',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec("CREATE TABLE users(id INTEGER PRIMARY KEY);INSERT INTO users VALUES (1),(2);"+
    "CREATE TABLE family_roles(uid INTEGER PRIMARY KEY,role TEXT);INSERT INTO family_roles VALUES (2,'member')");
  const f=fixture(),epoch=Date.UTC(2026,1,3,1);
  let tv=0;
  const service=createViewing({db,access:{primary:id=>id===1,can:()=>true,canPlatform:()=>true},
    now:()=>epoch+tv+f.now()});
  service.configure(1,{uid:2,revision:0,minutes:1,start:null,end:null});
  for(const [i,ms] of [0,15000,30000,45000,55000].entries()){
    tv=ms;
    service.pulse({uid:2,login:'test-tv',sync:false},{session:'tv-test',seq:i+1,active:ms<55000,
      elapsedMs:ms,source:'local',id:'0123',title:'示例',adult:false});
  }
  f.env.limited=true;f.env.user='u2';
  f.env.pulse=body=>service.pulse({uid:2,login:'test-web'},body);
  const w=f.watch('web-test');
  f.sample(w,true);await flush();
  assert.equal(service.status(2).remainingMs,5000);
  await f.advance(3000);w.elapsed=3000;f.sample(w,false);await flush();
  await f.advance(8000);
  assert.equal(service.status(2).remainingMs,2000);
  f.sample(w,true);await flush();
  await f.advance(1999);assert.deepEqual(f.stops,[]);
  w.elapsed=5000;await f.advance(1);
  assert.match(f.stops[0],/今日/);
  assert.equal(service.report(2).todayMs,60000);
  assert.deepEqual(service.report(2,{adult:true}).titles,[]);
  assert.equal(service.report(1).todayMs,0);
});

test('跨午夜期限由服务器重算，暂停中的视频不应被到期答复关闭',async()=>{
  const f=fixture(),w=f.watch('midnight');
  f.sample(w,true);
  f.posts[0].resolve(grant({limited:true,remainingMs:3000,untilMs:null}));await flush();
  await f.advance(5000);assert.equal(f.stops.length,0);
  f.env.video.paused=true;
  f.posts[1].resolve(denied('daily'));await flush();
  assert.equal(f.stops.length,0);assert.equal(f.posts.at(-1).body.active,false);
  f.end(w);assert.equal(f.pending.size,0);
});

test('心跳先按实际播放采样，回调重入不重复，采样中暂停或切集不再发送旧活跃状态',async()=>{
  const f=fixture(),w=f.watch('one'),next=f.watch('two');
  let calls=0;
  f.env.pulse=()=>grant();
  f.env.sampleNow=watch=>{
    assert.equal(watch,w);
    ++calls;
    if(calls===1){w.elapsed=4996;f.sample(w,true);}
    else if(calls===2){w.elapsed=7432;f.sample(w,false);}
    else f.sample(next,true);
  };
  f.sample(w,true);await flush();
  f.document.hidden=true;
  await f.advance(10000);await f.advance(10000);
  assert.equal(calls,2);
  assert.deepEqual(f.posts.map(p=>[p.body.active,p.body.elapsedMs]),[[true,0],[true,4996],[false,7432]]);
  f.sample(w,true);await f.advance(5000);
  assert.deepEqual(f.posts.slice(-3).map(p=>[p.body.session,p.body.active]),[['one',true],['one',false],['two',true]]);
  f.env.video.paused=true;await f.advance(5000);
  assert.equal(calls,3);
  assert.equal(f.posts.at(-1).body.active,false);
  assert.equal(f.pending.size,0);
});
