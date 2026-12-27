// node server/tests/episode-label-ui.mjs [--webkit]。页面来自本机，在线和本地片单均为内存样本。
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';
const engine=process.argv.includes('--webkit')?webkit:chromium;
const origin='http://127.0.0.1:18995',web=fileURLToPath(new URL('../../web/',import.meta.url));
const title='穿过城市与山海，带着北方漫长的冬天回到那年春天';
const source='hongguo',id='80000001';
const local=[199,1000].map((total,i)=>({
  source,seriesId:String(Number(id)+i),title,seriesName:title,groupId:'sample',season:i+1,
  ready:total,total,bytes:1024*total,desc:title.repeat(12),
  episodes:Array.from({length:total},(_,j)=>({id:'e'+j,number:j+1,bytes:1024,status:'ready',file:'/clip/'+j+'.mp4'}))
}));
const browser=await engine.launch(engine===chromium?{channel:'chrome'}:{});
const page=await browser.newPage({serviceWorkers:'block',viewport:{width:320,height:850}});
page.setDefaultTimeout(6000);
const errors=[],problems=[];
let total,relative=false;
const other=local[1].seriesId;
// 与红果详情投影一致，原号保存在名称中。第二季只有连续原号，不提供季内号。
function offsetSeason(key){
  const first=key===id,start=first?200:500,count=first?199:220;
  const episodes=Array.from({length:count},(_,i)=>({
    id:String(start+i),name:'第 '+(start+i)+' 集',...(first&&{displayNumber:i+1})
  }));
  return {source,id:key,title,builtin:true,finished:true,numberStart:start,maxEpisode:start+count-1,
    totalEpisodes:count,facts:{displayTotal:count},...(first&&{seasonRelative:true}),desc:title.repeat(8),
    seasons:[id,other].map((value,i)=>({id:value,current:key===value,season:i+1,episodes:i?220:199,playable:true})),
    episodes,lines:[{name:'红果短剧',flag:'hg',episodes}]};
}
page.on('pageerror',err=>errors.push(err.message));
await page.route('**/*',route=>{
  const url=new URL(route.request().url()),p=url.pathname,q=url.searchParams;
  if(url.origin!==origin){errors.push('外部请求');return route.abort();}
  const send=json=>route.fulfill({json});
  if(p==='/health')return send({ok:true,tokenRequired:false,managementEnabled:true,version:'2.4.0'});
  if(p==='/api/sources')return send({active:source,sources:[{id:source,name:'红果短剧',builtin:true}]});
  if(p==='/api/detail'){
    if(relative)return send(offsetSeason(q.get('id')));
    const episodes=Array.from({length:total},(_,i)=>({id:'e'+i,number:i+1,name:'第 '+(i+1)+' 集'}));
    return send({source,id,title,builtin:true,totalEpisodes:total,desc:title.repeat(8),episodes,
      seasons:local.map(s=>({id:s.seriesId,season:s.season,current:s.seriesId===id,episodes:s.total,playable:true})),
      lines:[{name:'本地合成线路',flag:'sample',episodes}]});
  }
  if(p==='/api/downloads/local'){
    const key=q.get('id');
    return send({source,id:key,active:false,items:relative&&key===id?
      [{id:'350',file:'/api/downloads/dl-test-000001/episodes/150'}]:[]});
  }
  if(p==='/api/offline'||p==='/api/offline/shelf'){
    const key=q.get('seriesId');
    return send({canManage:true,items:key?local.filter(s=>s.seriesId===key):local});
  }
  if(p.startsWith('/api/'))return send({ok:true,items:[],classes:[]});
  const file=web+(p==='/'?'index.html':p.slice(1));
  return existsSync(file)?route.fulfill({path:file}):route.abort();
});
async function scale(root,zoom){
  await page.evaluate(async({root,zoom})=>{
    window.resetZoom?.();
    const nodes=[...document.querySelectorAll(root+', '+root+' *')].filter(n=>n instanceof HTMLElement&&!n.closest('[hidden]'));
    const sizes=nodes.map(n=>[n,parseFloat(getComputedStyle(n).fontSize),n.style.fontSize,n.style.getPropertyPriority('font-size')]);
    if(zoom>1)for(const [node,size]of sizes)node.style.setProperty('font-size',size*zoom+'px','important');
    window.resetZoom=()=>{for(const [node,,old,p]of sizes)node.style.setProperty('font-size',old,p);};
    await document.fonts.ready;
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
  },{root,zoom});
}
function inspect(local){
  const errors=[],get=s=>document.querySelector(s),rect=e=>e.getBoundingClientRect();
  const inside=(e,host)=>{
    const r=rect(e),b=rect(host);
    if(r.left<b.left-1||r.right>b.right+1||r.right>innerWidth+1||r.width<=0)
      errors.push(['overflow',e.id||e.className,r.x,r.width,b.width]);
  };
  const adjacent=(a,b)=>{
    const x=rect(a),y=rect(b);
    if(x.right>y.left+1||Math.abs((x.y+x.height/2)-(y.y+y.height/2))>Math.max(x.height,y.height)*.2)
      errors.push(['unit',x.x,x.y,x.width,x.height,y.x,y.y]);
  };
  const fits=s=>{
    const host=get(s);
    if(host.scrollWidth>host.clientWidth+1)errors.push(['cut',s,host.scrollWidth,host.clientWidth]);
    const children=[...host.children].filter(n=>rect(n).width);
    for(let i=0;i<children.length;i++){
      inside(children[i],host);
      for(const n of children.slice(i+1)){
        const a=rect(children[i]),b=rect(n);
        if(Math.min(a.bottom,b.bottom)>Math.max(a.top,b.top)+1&&Math.min(a.right,b.right)>Math.max(a.left,b.left)+1)
          errors.push(['overlap',s,children[i].className,n.className]);
      }
    }
  };
  const range=get(local?'.of-range select':'#ak-detail-range');
  if(range){
    const st=getComputedStyle(range),c=document.createElement('canvas').getContext('2d');
    c.font=st.fontWeight+' '+st.fontSize+' '+st.fontFamily;
    const need=Math.max(...Array.from(range.options,o=>c.measureText(o.textContent).width));
    const avail=range.clientWidth-parseFloat(st.paddingLeft)-parseFloat(st.paddingRight);
    if(need>avail+2)errors.push(['range',range.id,need,avail]);
    if(rect(range).height<43.9)errors.push(['small range',rect(range).height]);
  }
  if(local){
    const active=get('.of-local-seasons [aria-pressed=true]');
    const st=getComputedStyle(active);
    if(st.textDecorationLine!=='none'||st.color!==getComputedStyle(active.querySelector('.of-muted')).color)
      errors.push(['season decoration',st.textDecorationLine,st.color]);
    // 手机上同一行的季按钮允许横向滚动，每个按钮滚到焦点后仍须完整可见。
    for(const n of document.querySelectorAll('.of-local-seasons button')){
      n.scrollIntoView({behavior:'instant',block:'nearest',inline:'nearest'});
      inside(n,get('.of-choices'));
      if(n.scrollWidth>n.clientWidth+1||rect(n).height<43.9)errors.push(['season cut',n.textContent]);
    }
    const underline=getComputedStyle(get('.of-tabs [aria-pressed=true]'),'::after');
    if(!(parseFloat(underline.height)>0)||underline.content==='none')errors.push('missing tab indicator');
    fits('.of-tabs');fits('.of-range .of-actions');
  }else{
    const h=get('.detail-section-head');
    adjacent(get('#dEpCount'),h.querySelector('.lh-count-label'));
    fits('.detail-section-head');
    if(range)fits('#ak-detail-pages');
    for(const s of ['#dEpsSub','#dEpsTitle']){
      const n=get(s);inside(n,h);
      if(n.scrollWidth>n.clientWidth+1)errors.push(['text cut',s]);
    }
  }
  return errors;
}
const widths=[320,360,369,390,768,1440];
async function layout(local){
  for(const width of widths){
    await page.setViewportSize({width,height:850});
    for(const zoom of [1,2]){
      await scale(local?'#offlinePage':'#detail',zoom);
      const result=await page.evaluate(inspect,local);
      if(result.length)problems.push([local?'local':total,width,zoom,result]);
    }
  }
  await scale(local?'#offlinePage':'#detail',1);
}
async function relativeSeason(){
  relative=true;total=199;
  const at=async key=>page.waitForFunction(key=>window.__hg?.state.detail?.id===key&&
    document.querySelector('#dEps .ep-play'),key);
  const compact=async selector=>(await page.locator(selector).textContent()).replace(/\s+/g,'');
  const options=()=>page.locator('#ak-detail-range option').allTextContents();
  const episodes=page.locator('#dEps .ep-play');
  const first=async()=>{
    await at(id);
    await page.locator('#dEps .epdl.done').waitFor({state:'attached'});
    assert.equal(await compact('#dEpCount'),'199');
    assert.equal(await compact('#dSeasons .active'),'第1季199集');
    assert.equal(await compact('#dMeta'),'199集');
    assert.equal(await page.locator('#dEps .episode-gap').count(),0);
    assert.deepEqual(await options(),['1–50 集','51–100 集','101–150 集','151–199 集']);
    assert.deepEqual(await episodes.allTextContents().then(rows=>rows.map(t=>t.replace(/\s+/g,''))),
      Array.from({length:199},(_,i)=>'第'+(i+1)+'集'));
    assert.equal(await episodes.first().getAttribute('title'),'第 1 集');
    assert.match(await page.locator('#dEps .epdl').first().getAttribute('aria-label'),/下载第\s*1\s*集/);
    assert.match(await page.locator('#dEps .epdl.done').getAttribute('aria-label'),/本地视频\s*第\s*151\s*集/);
    // 展示变化不能反写原目录或分集名。
    assert.deepEqual(await page.evaluate(()=>window.__hg.state.detail.lines[0].episodes.map(e=>[e.id,e.name,e.displayNumber])),
      offsetSeason(id).episodes.map(e=>[e.id,e.name,e.displayNumber]));
  };
  const url=origin+'/?debug=1&source='+source+'&id='+id;
  await page.goto(url+'&mode=start');
  await first();
  assert.equal(await compact('#dStart'),'播放第1集');
  await page.locator('#ak-detail-range').selectOption('3');
  assert.equal(await page.locator('#dEps .ep-play:visible').count(),49);
  assert.equal(await page.locator('#dEps .ep-play:visible').last().textContent(),'第 199 集');
  await layout(false);
  const history={source,id,title,episodeId:'350',epName:'第 350 集',lineIdx:0,epIdx:0,pos:33,dur:150,at:Date.now()};
  await page.evaluate(h=>localStorage.setItem('hg_watch_v1',JSON.stringify([h])),history);
  await page.goto(url+'&mode=resume');
  await first();
  const resumed=async()=>{
    assert.equal(await compact('#dStart'),'续看第151集');
    assert.match(await compact('#dResume .resume-txt'),/^上次看到第151集/);
    assert.equal(await compact('#dEps .current .ep-play'),'第151集');
    assert.equal(await page.locator('#ak-detail-range').inputValue(),'3');
    assert.equal(await page.locator('#dResume [data-resume-episode]').getAttribute('data-resume-episode'),'第 151 集');
  };
  await resumed();
  const seasons=page.locator('#dSeasons .season');
  await seasons.nth(1).click();
  await at(other);
  assert.equal(await compact('#dSeasons .active'),'第2季220集');
  assert.equal(await compact('#dStart'),'播放第500集');
  assert.equal(await page.locator('#dResume').isVisible(),false);
  assert.equal(await episodes.first().textContent(),'第 500 集');
  assert.equal(await episodes.last().textContent(),'第 719 集');
  assert.deepEqual(await options(),['500–549 集','550–599 集','600–649 集','650–699 集','700–719 集']);
  await seasons.first().click();
  await first();await resumed();
  assert.deepEqual(await page.evaluate(()=>JSON.parse(localStorage.getItem('hg_watch_v1'))),[history]);
  await page.evaluate(()=>localStorage.removeItem('hg_watch_v1'));
  relative=false;
  console.log('PASS',engine.name(),'在线原号 200–398 → 1–199，全部按钮、分页、续看、切季，原名和历史保持不变');
}
async function synopsis(){
  const toggle=page.locator('.of-synopsis button'),plot=page.locator('.of-plot');
  await toggle.waitFor();
  const height=async()=>(await plot.boundingBox()).height;
  const before=await height();
  await toggle.click();
  assert.equal(await toggle.getAttribute('aria-expanded'),'true');
  assert(await height()>before);
  await toggle.click();
  assert.equal(await toggle.getAttribute('aria-expanded'),'false');
  assert(Math.abs(await height()-before)<1);
}
try{
  for(total of [9,220,1000]){
    await page.goto(origin+'/?source='+source+'&id='+id+'&n='+total);
    await page.locator('#dEps .ep-play').first().waitFor();
    assert.equal(await page.locator('#dEpCount').textContent(),String(total));
    const selector=page.locator('#ak-detail-range'),pages=Math.ceil(total/50);
    if(pages>1){
      assert.equal(await selector.locator('option').count(),pages);
      await selector.selectOption(String(pages-1));
      assert.match(await selector.locator('option:checked').textContent(),new RegExp('–'+total+' 集$'));
    }else assert.equal(await selector.count(),0);
    await page.evaluate(()=>{
      document.querySelector('#dEpsSub').textContent='已按本季分集信息整理，本地可播时优先播放。'.repeat(5)+'Sample'.repeat(25);
      const count=document.querySelector('#dEpCount');
      if(count.textContent==='1000'){
        document.querySelector('#dEpsTitle').textContent='可播放分集';
        count.textContent='本线路 1000';
      }
    });
    await layout(false);
  }
  const style=el=>[getComputedStyle(el).color,getComputedStyle(el).backgroundColor,getComputedStyle(el).borderTopColor];
  const online=await page.locator('#dSeasons .active').evaluate(style);
  await relativeSeason();
  await page.goto(origin+'/#offline/detail?source='+source+'&seriesId='+id);
  const choice=page.locator('.of-local-seasons button');
  await choice.first().waitFor();
  assert.equal(await choice.first().locator('.of-muted').textContent(),'199 集');
  await synopsis();
  await layout(true);
  await page.keyboard.press('Tab');
  await choice.first().focus();
  assert(await choice.first().evaluate(n=>n.matches(':focus-visible')&&parseFloat(getComputedStyle(n).outlineWidth)>=2));
  await choice.nth(1).click();
  assert.equal(await choice.nth(1).getAttribute('aria-pressed'),'true');
  assert.equal(await choice.nth(1).locator('.of-muted').textContent(),'1000 集');
  await synopsis();
  await page.locator('.of-range select').selectOption('950');
  await layout(true);
  assert.deepEqual(errors,[]);
  assert.equal(problems.length,0,JSON.stringify(problems.slice(0,8)));
  assert.deepEqual(await choice.nth(1).evaluate(style),online);
  console.log('PASS',engine.name(),widths.join('/'),'100%、200% 字号，选季强调、焦点与选集导航，9/220/1000 集计数及分段选择器');
}finally{await browser.close();}
