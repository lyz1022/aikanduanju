// node server/tests/offline-upcoming-ui.mjs。真实页面，接口、视频与队列均为内存样本。
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';

const origin='http://localhost:18981',web=fileURLToPath(new URL('../../web/',import.meta.url));
const clip=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=s=96x144:r=12:d=30',
  '-c:v','libx264','-pix_fmt','yuv420p','-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1']);
const source='hongguo',first='770000000000000001',second='770000000000000002';
function local(seriesId,title,extra={}){
  return {source,seriesId,title,seriesName:title,groupId:seriesId,season:1,ready:1,total:1,bytes:clip.length,
    finished:true,episodes:[{id:'ep'+seriesId,number:1,name:'第 1 集',status:'ready',bytes:clip.length,
      file:'/api/downloads/dl-'+seriesId+'/episodes/0'}],...extra};
}
const rows=[
  local(first,'本地一季'),local('100','隐藏混合季',{groupId:first,source:'huangtao',season:4}),
  local(second,'本地多季'),local('770000000000000003','本地多季',{groupId:second,season:2}),
  local('200','河马样本',{source:'hema'}),local('300','已恢复样本',{recovered:true}),
  local('400','受保护样本',{archiveProtection:'pending'})
];
const season=(season,other={})=>({source,season,releaseText:'',available:false,queued:false,...other});
const date='预计2028年12月31日上线';
const list=[season(5,{available:true}),season(2,{releaseText:date}),season(6),season(3),
  season(2),season(1),season(4),season(7,{adult:true,releaseText:'预计3月上线'}),
  season(8,{source:'hema'}),season(0),season('9'),season(3,{queued:true})];
const browser=await chromium.launch(process.env.CHROME_BIN?{executablePath:process.env.CHROME_BIN}:{channel:'chrome'});

async function run(width){
  const mobile=width<600,page=await browser.newPage({viewport:{width,height:840},serviceWorkers:'block',isMobile:mobile,hasTouch:mobile});
  page.setDefaultTimeout(5000);
  const logs=[],writes=[],errors=[];
  let getHold,postHold,offline=false,reply,canManage=true;
  page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(()=>localStorage.setItem('hg_adult_enabled_v1','1'));
  await page.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url()),path=url.pathname,q=url.searchParams;
    if(url.origin!==origin)return route.abort();
    if(path.endsWith('/episodes/0')){
      const range=/^bytes=(\d+)-(\d*)$/.exec(req.headers().range||'');
      const start=Number(range?.[1]||0),end=range?.[2]?Math.min(+range[2],clip.length-1):clip.length-1;
      const headers={'accept-ranges':'bytes'};
      if(range)headers['content-range']='bytes '+start+'-'+end+'/'+clip.length;
      return route.fulfill({status:range?206:200,headers,contentType:'video/mp4',body:clip.subarray(start,end+1)});
    }
    const send=json=>route.fulfill({json});
    if(path==='/api/offline'){
      const shelf=q.get('view')==='shelf';
      const items=shelf?rows.map(r=>({...r,episodes:r.episodes.map(e=>[e.id,e.number,e.name])})):
        rows.filter(s=>s.source===q.get('source')&&s.seriesId===q.get('seriesId'));
      return send({shelf,items,canManage});
    }
    if(path==='/api/offline/upcoming'){
      logs.push(Object.fromEntries(q));
      const hold=getHold;getHold=null;
      if(hold)await hold.promise;
      if(offline)return route.abort('timedout');
      return send({ok:true,items:q.get('seriesId')===first?list:[season(10,{releaseText:'预计1月上线'})]});
    }
    if(path==='/api/offline/checkseason'){
      writes.push(req.postDataJSON());
      const hold=postHold;postHold=null;
      if(hold)await hold.promise;
      if(offline)return route.abort('internetdisconnected');
      return send({ok:true,...reply});
    }
    if(path==='/health')return send({ok:true,tokenRequired:false,managementEnabled:true});
    if(path==='/api/sources')return send({active:source,sources:[{id:source,name:'红果短剧',builtin:true},{id:'hema',name:'河马剧场'}]});
    if(path.startsWith('/api/'))return send({items:[],classes:[]});
    const file=web+(path==='/'?'index.html':path.slice(1));
    return existsSync(file)?route.fulfill({path:file}):route.abort();
  });
  const root=page.locator('#offlinePage');
  const btn=label=>root.getByRole('button',{name:label,exact:true});
  const open=async title=>{await root.locator('.of-name').filter({hasText:title}).click();await root.locator('.of-episodes button').first().waitFor();};
  const back=async()=>{await btn('返回本地观看').click();await root.locator('.of-grid').waitFor();};
  const future=n=>root.locator('.of-upcoming').filter({hasText:'第 '+n+' 季'});
  const text=async(n,expected)=>future(n).getByText(expected,{exact:true}).waitFor();
  const waitGet=()=>page.waitForRequest(r=>r.url().includes('/api/offline/upcoming?'));
  const waitPost=()=>page.waitForRequest(r=>r.url().endsWith('/api/offline/checkseason'));
  await page.goto(origin+'/#offline');await root.locator('.of-name').first().waitFor();
  assert.equal(logs.length,0,'书架不查询排期');
  for(const title of ['河马样本','已恢复样本','受保护样本']){await open(title);await back();}
  assert.equal(logs.length,0,'非红果、只读和保护中的剧目不发请求');
  const slow=getHold=Promise.withResolvers(),started=waitGet();
  await open('本地一季');await started;
  assert.equal(await root.locator('.of-choices').isVisible(),false);
  await btn('文件管理').click();await btn('选集').click();assert.equal(logs.length,1,'切换标签不重复查询');
  await back();await open('本地多季');await text(10,'预计1月上线');
  const ignored=page.waitForResponse(r=>r.url().includes('upcoming?')&&r.url().includes(first));
  slow.resolve();await (await ignored).finished();
  await btn('第 2 季').click();await text(10,'预计1月上线');
  assert.equal(await root.locator('.of-upcoming').count(),1,'慢响应不能跨剧串入');
  await back();await open('本地一季');await text(2,date);
  assert.deepEqual(logs.at(-1),{source,seriesId:first,adult:'0'});
  assert.deepEqual(await root.locator('.of-choices button>span:first-child').allTextContents().then(a=>a.filter(t=>t.startsWith('第 '))),
    ['第 2 季','第 3 季','第 5 季','第 6 季']);
  assert.equal(await btn('第 1 季').getAttribute('aria-pressed'),'true');
  assert.equal(await future(3).isDisabled(),true);
  await text(5,'已上线');await text(6,'上线时间未公布');
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth&&
    [...document.querySelectorAll('.of-choices button')].every(b=>b.scrollWidth<=b.clientWidth+1&&
    b.getBoundingClientRect().width<=b.closest('.of-choices').clientWidth+1)&&
    [...document.querySelectorAll('.of-upcoming')].every(b=>b.getBoundingClientRect().right<=innerWidth+1)),'排期不能撑宽页面或截断操作');
  assert.equal(writes.length,0);
  const posted=waitPost(),check=postHold=Promise.withResolvers();
  reply={state:'waiting',releaseText:'预计2月上线',message:'还未上线'};
  await future(2).evaluate(b=>{b.click();b.click();});await posted;await text(2,'检查中…');
  assert(await future(2).isDisabled());assert.equal(writes.length,1);
  assert.deepEqual(writes[0],{source,seriesId:first,season:2,adult:false});
  check.resolve();await text(2,'预计2月上线');
  assert(await future(2).isEnabled());
  reply={state:'queued',message:'已加入本季下载'};
  await future(2).click();await text(2,'已加入下载');
  await future(2).evaluate(b=>b.click());assert.equal(writes.length,2);
  reply={state:'existing',message:'已有任务'};
  await future(5).click();await text(5,'已下载或已有任务');
  assert(await future(5).isDisabled());
  reply={state:'blocked',message:'原任务暂停，请在下载任务中处理'};
  await future(6).click();await text(6,'暂不可下载');
  await page.locator('#toast').getByText(reply.message).waitFor();
  assert.equal(await page.locator('dialog[open]').count(),0);
  offline=true;
  await future(6).click();await text(6,'上线时间未公布');
  assert(await future(6).isEnabled());
  await back();const failedGet=waitGet();await open('本地一季');await failedGet;
  await root.locator('.of-episodes button').first().click();await page.waitForFunction(()=>!document.querySelector('#video').paused);
  await page.goBack();await page.locator('#player').waitFor({state:'hidden'});
  assert.equal(await root.locator('.of-upcoming').count(),0,'断网仍允许本地播放');
  await back();offline=false;
  await root.locator('.of-visibility').click();
  await open('本地一季');await text(7,'预计3月上线');
  assert.equal(logs.at(-1).adult,'1');
  const stale=postHold=Promise.withResolvers(),waiting=waitPost();
  reply={state:'queued',message:'不应出现在其他剧上的成功提示'};
  await future(7).click();await waiting;assert.equal(writes.at(-1).adult,true);
  await back();await root.locator('.of-visibility').click();await open('本地多季');await text(10,'预计1月上线');
  const finished=page.waitForResponse(r=>r.url().endsWith('/api/offline/checkseason'));
  stale.resolve();await (await finished).finished();
  assert.notEqual(await page.locator('#toast').textContent(),reply.message);
  assert.equal(await future(10).isEnabled(),true);
  const count=writes.length;
  await page.evaluate(()=>localStorage.setItem('hg_user_token','changed-test-user'));
  await future(10).click();await back();
  assert.equal(writes.length,count,'登录身份变化后不能沿用旧按钮触发下载');
  await page.evaluate(()=>localStorage.removeItem('hg_user_token'));
  canManage=false;
  const reads=logs.length;
  await page.locator('#btnOffline').click();await open('本地一季');
  assert.equal(logs.length,reads,'无管理权限不发起检查');
  assert.deepEqual(errors,[]);
  console.log('本地排期、授权、检查下载、重复点击、断网播放与过期响应',width,'OK');
  await page.close();
}
try{for(const width of [1120,768,390,320])await run(width);}
finally{await browser.close();}
