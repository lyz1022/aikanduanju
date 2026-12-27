import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import vm from "node:vm";

const app = readFileSync(new URL("../../web/app.js", import.meta.url), "utf8");
const block = (from, to) => app.slice(app.indexOf("function "+from+"("), app.indexOf("function "+to+"("));
function menu(playKind, options = [], extra = {}) {
  function element(tag) {
    return {
      tag, children:[], dataset:{}, attrs:{}, style:{},
      classList:{ add(){}, remove(){}, toggle(){}, contains:() => true },
      setAttribute(k,v) { this.attrs[k] = v; },
      appendChild(el) { this.children.push(el); },
      addEventListener(k,fn) { this[k] = fn; }
    };
  }
  const btn = element("button");
  const panel = element("div");
  const video = {videoWidth:1080,videoHeight:1920};
  const calls=[];
  const ctx = {
    document:{createElement:element}, $:id=>({video, btnQuality:btn, qualityMenu:panel})[id],
    state:{playKind,detail:{},qualityKey:"",quality:-1,qualityOptions:options,levels:[],...extra},
    hevcSupported:()=>false,
    selectQuality:o=>calls.push(o), switchLocalToOnline:()=>calls.push("online"),
    window:{innerWidth:320,innerHeight:440,removeEventListener(){}}
  };
  vm.runInNewContext(
    block("subText","syncPosterRows")+block("optionByKey","probeHevcCap")+
    block("qualityGate","defaultPlayableOption")+block("levelLabel","selectQuality"),ctx);
  ctx.updateQualityBtn();
  ctx.buildQualityMenu();
  const rows=panel.children.filter(el=>el.attrs["aria-pressed"]!=null);
  const selected=rows.filter(el=>el.attrs["aria-pressed"]==="true");
  return {ctx,btn,panel,calls,rows,selected};
}

test("单档 MP4 与 HLS 使用相同的已选只读行，显示实际短边分辨率",()=>{
  for (const kind of ["native","hls"]) {
    const {btn,rows,selected}=menu(kind);
    assert.equal(btn.textContent,"1080P");
    assert.equal(rows.length,1);
    assert.equal(selected[0].tag,"button");
    assert.equal(selected[0].children[0].textContent,"1080P");
    assert.equal(selected[0].disabled,true);
    assert.equal(selected[0].click,undefined);
  }
});

test("多档红果保留兼容限制和说明，按钮不显示长标签",()=>{
  const opts=[{key:"auto",label:"自动（最高）"},{key:"hd",label:"1080P 高清",codec:"hevc"},
    {key:"low",label:"720P（流畅）",transcode:true,codec:"vvc"},{key:"compat",label:"360P 兼容"}];
  const {btn,rows,selected,panel,calls}=menu("native",opts,{qualityKey:"low",qualityNote:"支持转码"});
  assert.equal(btn.textContent,"720P");
  assert.equal(rows.length,4);
  assert.deepEqual(selected,[rows[2]]);
  assert(rows[0].disabled && rows[1].disabled);
  assert.equal(rows[1].click,undefined);
  assert.equal(rows[2].children[1].textContent,"服务端转码");
  assert.equal(rows[3].children[0].textContent,"360P 兼容");
  rows[3].click();
  assert.deepEqual(calls,[opts[3]]);
  assert.equal(panel.children.at(-1).textContent,"支持转码");
  assert.equal(menu("native",opts,{qualityKey:"auto"}).btn.textContent,"自动");
  assert.equal(menu("native",opts,{qualityKey:"compat"}).btn.textContent,"360P");
});

test("多档 HLS 的自动与手动选项一致，竖屏按短边，未知名称只在菜单展示",()=>{
  const levels=[{width:720,height:1280},{name:"直播线路名称很长"}];
  const opts=[{levelIndex:-1,label:"自动"},{levelIndex:0,label:"1280P"},{levelIndex:1,label:levels[1].name}];
  const state={levels,hls:{levels}};
  const auto=menu("hls",opts,state);
  assert.equal(auto.btn.textContent,"自动");
  assert.deepEqual(auto.selected,[auto.rows[0]]);
  const manual=menu("hls",opts,{...state,quality:0});
  assert.equal(manual.btn.textContent,"720P");
  assert.equal(manual.selected[0].children[0].textContent,"720P");
  const custom=menu("hls",opts,{...state,quality:1});
  assert.ok(custom.btn.textContent.length<=5);
  assert.equal(custom.selected[0].children[0].textContent,levels[1].name);
});

test("原画与本地转码沿用同一组选项，在线详情保留切换在线播放入口",()=>{
  const opts=[{key:"original",label:"原画"},{key:"720",label:"720P",hls:true}];
  const state={qualityKey:"original",localTarget:{side:1080}};
  const {btn,rows,calls,selected,panel}=menu("local",opts,state);
  assert.equal(btn.textContent,"原画");
  assert.deepEqual(selected,[rows[0]]);
  assert.equal(rows[1].dataset.quality,"720");
  assert.equal(rows[1].children[1].textContent,"实时转码");
  rows[1].click();
  const online=panel.children.at(-1);
  assert.equal(online.textContent,"切换至在线播放");
  online.click();
  assert.deepEqual(calls,[opts[1],"online"]);
  const offline=menu("local",opts,{...state,detail:{offline:true},switching:true});
  assert.equal(offline.panel.children.length,2);
  assert.equal(offline.btn.textContent,"切换中");
});

test("窄屏菜单在按钮上方，左边缘和右边缘均不越界",()=>{
  const {ctx,btn,panel}=menu("native");
  Object.assign(panel,{offsetWidth:260,offsetHeight:210});
  btn.closest=()=>null;
  for(const right of [40,220,318]){
    btn.getBoundingClientRect=()=>({right,left:right-40,top:360,bottom:402});
    ctx.positionQualityMenu();
    assert.equal(parseFloat(panel.style.top)+210,352);
    assert.ok(parseFloat(panel.style.left)>=8 && parseFloat(panel.style.left)+260<=312);
  }
  btn.closest=()=>({});
  ctx.getComputedStyle=()=>({paddingLeft:"24px",paddingRight:"32px"});
  ctx.positionQualityMenu();
  assert.equal(panel.style.left,"28px");
  assert.equal(panel.style.maxWidth,"264px");
});
