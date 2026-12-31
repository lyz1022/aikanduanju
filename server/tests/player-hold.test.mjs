import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";

const app = readFileSync(new URL("../../web/app.js", import.meta.url), "utf8");

function block(start, end) {
  const a = app.indexOf("function " + start + "(");
  const b = app.indexOf(end, a + 1);
  assert.ok(a >= 0 && b > a);
  return app.slice(a, b);
}

// 使用真实的画面事件处理与倍速重设逻辑，时钟、视频与事件接收器由测试提供。
function fixture(rate = 1.25) {
  const timers = new Set();
  let now = 0;
  const advance = ms => {
    now += ms;
    for (const task of timers) if (task.at <= now) { timers.delete(task); task.run(); }
  };
  function element() {
    const events = {};
    const classes = new Set();
    return {
      setAttribute(key, value) { this[key] = String(value); },
      addEventListener(name, fn) { (events[name] ||= []).push(fn); },
      emit(type, fields) {
        const e = { type, target:video, pointerId:1, button:0, isPrimary:true, clientX:110, clientY:180,
          preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; }, ...fields };
        for (const fn of events[type] || []) fn(e);
        return e;
      },
      classList: {
        add: key => classes.add(key), remove: key => classes.delete(key),
        contains: key => classes.has(key), toggle: (key, on) => on ? classes.add(key) : classes.delete(key)
      }
    };
  }
  const video = Object.assign(element(), { playbackRate: rate, setPointerCapture() {} });
  const stage = Object.assign(element(), { getBoundingClientRect: () => ({ bottom: 540, height: 540, left:0, right:390 }) });
  const els = { pEpisodePanel:element(), pSeekHint:{...element(),style:{setProperty(){}}}, player: element(), btnRate: element(), pHoldRate: element(), pStage: stage, video };
  els.pSeekHint.classList.add("hidden");
  els.pHoldRate.classList.add("hidden");
  const calls = [], box = element();
  const ctx = {
    window: element(), document: element(), state: { rate, line:0, epIdx:1, detail:{lines:[{episodes:[{},{},{}]}]} }, $: id => els[id],
    Date: { now: () => now }, rateSetAt: 0,
    setTimeout(run, delay) { const task = { run, at: now + delay }; timers.add(task); return task; },
    clearTimeout: task => timers.delete(task),
    bindProgressBar() {}, fsBox: () => box, showPlayerUi() { box.classList.remove("ui-idle"); }, syncHlsBuffer() {}, syncRateMenu() {},
    nextEpisode: () => calls.push("next"), prevEpisode: () => calls.push("prev"),
    toggleFullscreen: () => calls.push("fullscreen"), togglePlay: () => calls.push("toggle"),
    toast: () => calls.push("notice")
  };
  vm.runInNewContext(block("playerSpace", "function compactPictureMenu(") +
    block("rateLabel", "function pushRate(") +
    block("reassertRate", "\n  }\n") + "\n  }\n" +
    block("bindPlayerChrome", "function bindPlayerEvents("), ctx);
  ctx.bindPlayerChrome();
  const promote = () => {
    els.video = Object.assign(element(), { playbackRate: rate, setPointerCapture() {} });
    ctx.bindHoldVideo(els.video);
    return els.video;
  };
  return { ...els, ctx, calls, stage, advance, promote };
}

test("鼠标和触控长按 400ms 临时 2×，松手恢复，不改偏好或触发单击", () => {
  for (const pointerType of ["mouse", "touch"]) {
    const { ctx, stage, advance, calls, video, btnRate, pHoldRate } = fixture();
    stage.emit("pointerdown", { pointerType });
    advance(399);
    assert.equal(video.playbackRate, 1.25);
    advance(1);
    assert.equal(video.playbackRate, 2);
    assert.equal(btnRate.textContent, "2×");
    assert.equal(btnRate["aria-label"], "播放倍速 2×");
    assert.equal(pHoldRate.classList.contains("hidden"), false);
    assert.equal(ctx.state.rate, 1.25);
    assert.ok(stage.emit("contextmenu").defaultPrevented);
    advance(500);
    video.playbackRate = 1;
    ctx.reassertRate();
    assert.equal(video.playbackRate, 2);
    ctx.window.emit("pointerup");
    stage.emit("click");
    stage.emit("dblclick");
    advance(300);
    assert.equal(video.playbackRate, 1.25);
    assert.equal(btnRate.textContent, "1.25×");
    assert.ok(pHoldRate.classList.contains("hidden"));
    assert.deepEqual(calls, []);
  }
});

test("保留短按、双击全屏和右键，滑动、暂停及操作区不触发倍速", () => {
  const { ctx, stage, calls, advance, video } = fixture(1);
  const tap = detail => {
    stage.emit("pointerdown");
    advance(90);
    ctx.window.emit("pointerup");
    stage.emit("click", { detail });
  };
  tap(1); advance(250);
  tap(1); tap(2); stage.emit("dblclick"); advance(250);
  assert.deepEqual(calls, ["toggle", "fullscreen"]);
  for (const p of [{ button: 2 }, { isPrimary: false }, { target: {} }, { clientY: 500 }]) {
    stage.emit("pointerdown", p);
    advance(500);
    assert.equal(video.playbackRate, 1);
  }
  assert.ok(!stage.emit("contextmenu").defaultPrevented);
  stage.emit("pointerdown");
  stage.emit("pointermove", { clientX: 160 });
  advance(500);
  ctx.window.emit("pointerup"); stage.emit("click");
  advance(250);
  assert.equal(video.playbackRate, 1);
  assert.deepEqual(calls, ["toggle", "fullscreen"]);
  video.paused = true;
  stage.emit("pointerdown"); advance(500);
  assert.equal(video.playbackRate, 1);
});

test("取消、拖动、失焦、切后台和媒体切换均能撤销计时及临时倍速", () => {
  for (const delay of [200, 500]) {
    for (const action of ["pointercancel", "pointermove", "lostpointercapture", "pause", "ended", "seeking",
      "emptied", "error", "blur", "pagehide", "visibilitychange", "fullscreenchange", "stop"]) {
      const { stage, advance, ctx, video, pHoldRate } = fixture(1.5);
      stage.emit("pointerdown");
      advance(delay);
      if (action === "stop") ctx.stopRateHold();
      else if (action === "visibilitychange" || action === "fullscreenchange") {
        ctx.document.hidden = action === "visibilitychange";
        ctx.document.emit(action);
      } else if (["blur", "pagehide", "pointercancel"].includes(action)) ctx.window.emit(action);
      else if (["pointermove", "lostpointercapture"].includes(action)) stage.emit(action, { clientY:300 });
      else video.emit(action);
      advance(600);
      assert.equal(video.playbackRate, 1.5, action);
      assert.ok(pHoldRate.classList.contains("hidden"), action);
    }
  }
});

test("短按后立即长按，取消上一次等待双击的暂停计时，恢复后下一次轻点有效", () => {
  for (const pointerType of ["mouse", "touch"]) {
    const { ctx, stage, calls, advance, video } = fixture(1.5);
    stage.emit("pointerdown", { pointerType });
    ctx.window.emit("pointerup");
    stage.emit("click", { detail:1 });
    advance(100);
    stage.emit("pointerdown", { pointerType });
    advance(450);
    assert.deepEqual(calls, []);
    assert.equal(video.playbackRate, 2);
    ctx.window.emit("pointerup");
    stage.emit("lostpointercapture");
    stage.emit("click", { detail:2 });
    stage.emit("dblclick", { detail:2 });
    advance(250);
    assert.equal(video.playbackRate, 1.5);
    assert.deepEqual(calls, []);
    // 浏览器可能仍把下一次轻点算作第二击，长按不参与双击判断。
    stage.emit("pointerdown", { pointerType });
    ctx.window.emit("pointerup");
    stage.emit("click", { detail:2 });
    stage.emit("dblclick", { detail:2 });
    advance(260);
    assert.deepEqual(calls, ["toggle"]);
  }
});

test("触屏取消或丢失捕获后合成的点击不透传到浮层按钮", () => {
  for (const ending of ["pointerup","pointercancel","lostpointercapture"]) {
    const { ctx, stage, advance, video, calls } = fixture(1);
    stage.emit("pointerdown", { pointerType:"touch" });
    advance(480);
    (ending === "lostpointercapture" ? stage : ctx.window).emit(ending);
    for (const action of ["click","dblclick"]) {
      const e = stage.emit(action, { detail:1, target:{ closest(){return true;} } });
      assert.ok(e.defaultPrevented && e.stopped);
    }
    advance(300);
    assert.equal(video.playbackRate, 1);
    assert.deepEqual(calls, []);
  }
});

test("连播替换视频节点后仍能长按，旧节点迟到事件不会中断新节点", () => {
  const { stage, advance, ctx, video, promote, calls } = fixture(1);
  const next = promote();
  stage.emit("pointerdown", { target:next });
  advance(450);
  video.emit("pause");
  assert.equal(next.playbackRate, 2);
  next.emit("seeking");
  assert.equal(next.playbackRate, 1);
  ctx.window.emit("pointerup");
  stage.emit("click", { target:next });
  advance(300);
  assert.deepEqual(calls, []);
});

test("切集取消上一集待执行的单击", () => {
  const { stage, advance, ctx, promote, calls } = fixture(1);
  stage.emit("pointerdown");
  ctx.window.emit("pointerup");
  stage.emit("click", { detail:1 });
  ctx.stopRateHold();
  promote();
  advance(350);
  assert.deepEqual(calls, []);
});

test("隐藏时轻点只唤醒，显示后再点暂停，兼容触屏合成鼠标事件", () => {
  for (const pointerType of ["touch","mouse"]) {
    const { ctx, stage, advance, calls } = fixture();
    const box = ctx.fsBox();
    box.classList.add("ui-idle");
    stage.emit("pointerdown", { pointerType });
    ctx.window.emit("pointerup");
    if (pointerType === "touch") ctx.showPlayerUi(); // 部分浏览器在 click 前合成 mousemove
    stage.emit("click", { detail:1 });
    assert.equal(box.classList.contains("ui-idle"), false);
    advance(350);
    assert.deepEqual(calls, []);
    stage.emit("pointerdown", { pointerType });
    ctx.window.emit("pointerup");
    stage.emit("click", { detail:1 });
    advance(350);
    assert.deepEqual(calls, ["toggle"]);
  }
});

test("隐藏时双击画面仍只切换全屏", () => {
  const { ctx, stage, advance, calls } = fixture();
  ctx.fsBox().classList.add("ui-idle");
  for (const detail of [1,2]) {
    stage.emit("pointerdown");
    ctx.window.emit("pointerup");
    stage.emit("click", { detail });
    advance(80);
  }
  stage.emit("dblclick", { detail:2 });
  advance(300);
  assert.deepEqual(calls, ["fullscreen"]);
});

test("单指纵滑松手时只切一集，吞掉合成点击，关闭自动连播也可手动切集", () => {
  for (const dy of [-130,130]) {
    const { ctx, stage, advance, calls, video } = fixture();
    ctx.state.autoNext=false;
    ctx.fsBox().classList.add("ui-idle");
    stage.emit("pointerdown",{pointerType:"touch"});
    stage.emit("pointermove",{clientY:180+dy/2});
    advance(500);
    assert.equal(video.playbackRate,1.25);
    assert.deepEqual(calls,[]);
    ctx.window.emit("pointerup",{clientY:180+dy});
    stage.emit("click",{detail:1});
    advance(350);
    assert.deepEqual(calls,[dy<0?"next":"prev"]);
    assert(ctx.fsBox().classList.contains("ui-idle"));
    stage.emit("pointerdown",{pointerType:"touch"});
    ctx.window.emit("pointerup");
    stage.emit("click",{detail:1});
    advance(350);
    assert(!ctx.fsBox().classList.contains("ui-idle"));
    assert.equal(calls.length,1);
  }
});

test("短滑、斜滑、折返、屏幕边缘、多指、长按后移动和系统取消均不切集", () => {
  for(const kind of ["short","diagonal","reverse","edge","multi","hold","cancel","mouse","busy"]){
    const { ctx, stage, advance, calls, video } = fixture();
    const start={pointerType:kind==="mouse"?"mouse":"touch",clientX:kind==="edge"?6:110};
    const end={...start,clientY:kind==="short"?150:60};
    if(kind==="diagonal")end.clientX=240;
    stage.emit("pointerdown",start);
    if(kind==="multi")stage.emit("pointerdown",{...start,pointerId:2,isPrimary:false});
    if(kind==="hold")advance(430);
    stage.emit("pointermove",end);
    if(kind==="busy")ctx.state.epSwitching=true;
    if(kind==="reverse")end.clientY=295;
    ctx.window.emit(kind==="cancel"?"pointercancel":"pointerup",end);
    stage.emit("click",{detail:1});
    advance(450);
    assert.equal(video.playbackRate,1.25,kind);
    assert.deepEqual(calls,[],kind);
  }
});

function seekFixture(override={}) {
  const f=fixture(),{stage,ctx,video}=f;
  const preview=ctx.$('pSeekHint'),seeks=[];
  Object.assign(video,{currentTime:60,duration:180,readyState:4,seekable:{length:1,start:()=>0,end:()=>180}},override);
  ctx.fmtDur=sec=>Math.floor(sec)+'s';
  ctx.seekToRatio=ratio=>seeks.push(ratio*video.duration);
  ctx.fsBox().classList.add('ui-idle');
  function emit(name,x,y=180,extra={}) {
    return (name==='pointermove'||name==='pointerdown'?stage:ctx.window).emit(name,{clientX:x,clientY:y,pointerType:'touch',...extra});
  }
  return {...f,preview,seeks,emit};
}
test('B05 左右调进度仅松手提交一次，预览跨 400ms、不唤起操作框、不暂停或换集',()=>{
  for(const paused of [true,false])for(const dir of [-1,1]){
    const {preview,emit,seeks,advance,stage,ctx,calls,video}=seekFixture({paused});
    emit('pointerdown',195);emit('pointermove',195+dir*85);
    assert.equal(preview.classList.contains('hidden'),false);
    assert.match(preview.textContent,dir===1?/\+/:/−/);
    advance(550);emit('pointermove',195+dir*130,40);
    assert.equal(seeks.length,0);assert.equal(video.playbackRate,1.25);
    emit('pointerup',195+dir*130,40);emit('pointerup',195+dir*130);
    stage.emit('click',{detail:1});advance(500);
    assert.equal(seeks.length,1);
    assert.ok(Math.abs(seeks[0]-(60+dir*30))<.001);
    assert.equal(preview.classList.contains('hidden'),true);
    assert.equal(ctx.fsBox().classList.contains('ui-idle'),true);
    assert.deepEqual(calls,[]);
  }
});
test('B05 调进度限制在本段可定位区间，不跨间隙或误触片尾连播',()=>{
  for(const [dx,expected] of [[-160,42],[160,79.8]]){
    const {seeks,emit}=seekFixture({seekable:{length:2,start:i=>[0,42][i],end:i=>[28,80][i]}});
    emit('pointerdown',195);emit('pointermove',195+dx);emit('pointerup',195+dx);
    assert.equal(seeks.length,1);assert.ok(Math.abs(seeks[0]-expected)<.001);
  }
});
test('B05 失焦、多指、折返、缓冲/切集、直播、触屏边缘、斜滑、节点变化和控制区均取消调进度',()=>{
  for(const kind of ['edge','paused-load','empty','nan','seeking','switch','source','changed','hidden','cancel','blur',
    'panel','control','live','reverse','diagonal','multi','long','mouse','progress','bottom','same-number']){
    const {seeks,emit,ctx,advance,promote,preview,stage,calls,video}=seekFixture();
    const y=kind==='bottom'?500:200,x=kind==='edge'?12:100;
    if(kind==='paused-load')video.readyState=1;
    if(kind==='empty')video.seekable.length=0;
    if(kind==='nan')video.duration=NaN;
    if(kind==='live')ctx.state.hlsLive=ctx.state.hlsMode=true;
    if(kind==='progress')ctx.progressDragging=true;
    if(kind==='panel')ctx.$('pEpisodePanel').classList.add('open');
    emit('pointerdown',x,y,kind==='control'?{target:ctx.$('btnRate')}:kind==='mouse'?{pointerType:'mouse'}:{});
    if(kind==='long')advance(440);
    emit('pointermove',220,kind==='diagonal'?95:y);
    if(kind==='multi')emit('pointerdown',110,y,{pointerId:2,isPrimary:false});
    if(kind==='seeking')video.seeking=true;
    if(kind==='source')video.currentSrc='other';
    if(kind==='switch')ctx.state.epSwitching=true;
    if(kind==='changed')promote();
    if(kind==='same-number')ctx.state.srcEpKey='other';
    if(kind==='hidden'){ctx.document.hidden=true;ctx.document.emit('visibilitychange');}
    if(kind==='cancel')emit('pointercancel',230);
    if(kind==='blur')ctx.window.emit('blur');
    emit('pointerup',kind==='reverse'?x+1:240,y);
    advance(500);
    assert.equal(preview.classList.contains('hidden'),true,kind);
    assert.deepEqual(seeks,[],kind);assert.deepEqual(calls,[],kind);
  }
});
