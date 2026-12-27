// node server/tests/back-gestures.mjs [--webkit]。真实浏览器历史回退，静态资源、视频和 API 全部由本机提供。
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';

const base='http://localhost:18916', outside='http://localhost:18917/previous';
const web=fileURLToPath(new URL('../../web/',import.meta.url));
const clip=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=s=96x144:r=12:d=60',
  '-c:v','libx264','-g','24','-pix_fmt','yuv420p','-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1']);
const source='hongguo';
const titles=Array.from({length:60},(_,i)=>({id:String(i+1),source,title:'返回测试 '+(i+1)}));
const episodes=[1,2,3].map((n,index)=>({id:'ep'+n,number:n,index,name:'第 '+n+' 集',
  status:'ready',bytes:clip.length,file:'/api/downloads/dl-demo-abc123/episodes/'+index}));
const localEpisodes=Array.from({length:54},(_,i)=>({...episodes[0],number:i+1,index:i,
  name:'第 '+(i+1)+' 集',id:'ep'+(i+1),file:'/api/downloads/dl-demo-abc123/episodes/'+i}));
const season={seriesId:'100',title:'本机样本',seriesName:'本机样本',source,season:1,groupId:'100',
  total:localEpisodes.length,bytes:clip.length*localEpisodes.length,episodes:localEpisodes,desc:'仅供测试',finished:true};

async function respond(route){
  const req=route.request(), {origin,pathname,searchParams}=new URL(req.url());
  if(req.url()===outside)return route.fulfill({contentType:'text/html',body:'<title>previous</title>'});
  if(origin!==base)return route.abort();
  if(localEpisodes.some(ep=>ep.file===pathname)){
    const range=/^bytes=(\d+)-(\d*)$/.exec(req.headers().range||'');
    const start=range?+range[1]:0, end=range?.[2]?Math.min(+range[2],clip.length-1):clip.length-1;
    const headers={'accept-ranges':'bytes','cache-control':'no-store'};
    if(range)headers['content-range']='bytes '+start+'-'+end+'/'+clip.length;
    return route.fulfill({status:range?206:200,headers,contentType:'video/mp4',body:clip.subarray(start,end+1)});
  }
  if(pathname==='/health'||pathname.startsWith('/api/')){
    const id=searchParams.get('id');
    const json={
      '/health':{ok:true,tokenRequired:false,managementEnabled:true,accounts:true},
      '/api/sources':{active:source,sources:[{id:source,name:'红果短剧',builtin:true}]},
      '/api/home':{items:titles,classes:[]},
      '/api/search':{items:titles.slice(0,10).map(row=>({...row,title:searchParams.get('q')+row.id}))},
      '/api/recommend':{items:[{...titles[0],title:'推荐条目'}]},
      '/api/for-you':{items:[{...titles[1],title:'个性条目'}]},
      '/api/detail':{source,id,title:'返回测试 '+id,builtin:true,episodes,lines:[{flag:'hg',name:'本地',episodes}]},
      '/api/downloads/local':{source,id,items:episodes,active:false},
      '/api/downloads':{tasks:[{
        id:'dl-demo-abc123',source,seriesId:season.seriesId,title:season.title,status:'done',createdAt:Date.now(),
        library:{groupId:'100',season:1},progress:{done:1,total:1,percent:100},
        episodes:[{status:'done',index:0,epId:'ep1',file:episodes[0].file}]
      }],dir:'/app/data/shorts',revision:'demo'},
      '/api/downloads/settings':{subdir:'shorts',dir:'/app/data/shorts',library:{}},
      '/api/offline':{items:[season],settings:{},storage:{},canManage:true}
    }[pathname]||{};
    return route.fulfill({json});
  }
  const file=web+(pathname==='/'?'index.html':pathname.slice(1));
  return existsSync(file)?route.fulfill({path:file}):route.abort();
}

async function test(browser,width,name,run){
  const mobile=width===390;
  const page=await browser.newPage({viewport:{width,height:820},isMobile:mobile,hasTouch:mobile,serviceWorkers:'block'});
  page.setDefaultTimeout(3500);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',respond);
  const see=s=>page.locator(s).first().waitFor({state:'visible'});
  const hidden=s=>page.locator(s).first().waitFor({state:'hidden'});
  const tap=async s=>{
    const el=page.locator(s).first();
    if(mobile)await el.tap();else await el.click();
  };
  const home=async()=>{
    await see('#grid .card');
    await see('#btnHome.active');
    await hidden('#detail');
    await hidden('#player');
    await hidden('#offlinePage');
    await hidden('#settings');
    await hidden('.modal:not(.hidden),.tbmenu.open,#mobileProfile[open]');
  };
  const back=async()=>{
    await page.goBack();
    assert.notEqual(page.url(),outside,'返回提前退出应用');
  };
  const menu=type=>tap(mobile&&type==='Account'?'#btnMobileMenu':'#btnMenu'+type);
  const detail=async()=>{
    await page.locator('#grid .card').nth(23).evaluate(card=>card.scrollIntoView({block:'center',behavior:'instant'}));
    const y=await page.evaluate(()=>scrollY);
    assert(y>200);
    const card=page.locator('#grid .card').nth(23);
    if(mobile)await card.tap();else await card.click();
    await see('#detail #dEps .epdl.done');
    return y;
  };
  const playing=()=>page.waitForFunction(()=>{
    const v=document.querySelector('#video');
    return v&&!v.paused&&v.currentTime>0&&!document.querySelector('#player').classList.contains('hidden');
  });
  try{
    await page.goto(outside);
    await page.goto(base+'/');
    await home();
    await run({page,tap,menu,detail,playing,see,hidden,home,back,mobile});
    await home();
    // 所有站内层级关闭后，只需一次返回就能离开。旧记录不应成为空步骤。
    await page.goBack();
    // WebKit 可能先上报当前页的同文档导航，再提交返回的站外页，期间不触发第二次返回。
    await page.waitForURL(outside,{waitUntil:'commit'});
    assert.equal(page.url(),outside,'已关闭的页面或弹窗仍占据返回记录');
    assert.deepEqual(errors,[]);
    console.log('PASS',width,name);
  }catch(e){
    console.error('FAIL',width,name,e.message.slice(0,320),page.url(),errors);
    process.exitCode=1;
  }finally{await page.close();}
}

const cases={
  async '详情、选集与播放逐层退出并保留滚动位置'({page,tap,detail,playing,see,hidden,home,back}){
    const y=await detail();
    await tap('#dEps .ep-play');await playing();
    await tap('#btnEpisodes');await see('#pEpisodePanel.open');
    await back();await hidden('#pEpisodePanel.open');await playing();
    await back();await hidden('#player');await see('#detail');
    assert(await page.locator('#video').evaluate(v=>v.paused));
    await back();await home();
    await page.waitForFunction(y=>Math.abs(scrollY-y)<3,y);
  },
  async '下载任务与下载设置逐层关闭'({tap,menu,detail,see,hidden,back}){
    await detail();
    await menu('History');await tap('#btnDownloads');await see('#downloadsModal');
    await tap('#btnDlLibrary');await see('#libraryModal');
    await back();await hidden('#libraryModal');await see('#downloadsModal');
    await back();await hidden('#downloadsModal');await see('#detail');
    await back();
  },
  async '来源行内更新和管理共用一层返回'({page,tap,menu,see,hidden,back,mobile}){
    await menu('Source');await tap('#btnManage');await see('#manageModal');
    await see('#manageModal .src-fixed');await see('#manageModal #updateAllSources');await hidden('#settings');
    await back();await hidden('#manageModal');
    await menu('Account');await tap(mobile?'#mobileProfile [data-profile-action=btnSettings]':'#btnSettings');
    await see('#settings');await tap('#btnSettingsSources');
    await see('#manageModal .src-fixed');await see('#manageModal #updateAllSources');
    await back();await hidden('#manageModal');await see('#settings');
    assert.equal(await page.locator('#btnSettingsSources').evaluate(el=>document.activeElement===el),true);
    await back();
  },
  async '本地播放回到管理页、片库和首页'({page,tap,playing,see,hidden,back}){
    await tap('#btnOffline');await see('.of-grid .of-name');
    await tap('.of-name');await see('.of-episodes button');
    const detail=page.url();
    await tap('.of-episodes button');await playing();
    await back();await hidden('#player');await see('.of-episodes button');
    assert.equal(page.url(),detail);
    await back();await see('.of-grid .of-name');await hidden('.of-episodes');
    await back();
  },
  async '关闭按钮后返回不会多退或空退'({tap,menu,detail,see,hidden,back}){
    await detail();
    await menu('History');await tap('#btnDownloads');await see('#downloadsModal');
    await tap('#btnDlClose');await hidden('#downloadsModal');await see('#detail');
    await back();
  },
  async '显式关闭播放器和详情后不留下空历史'({tap,detail,playing,hidden}){
    await detail();await tap('#dEps .ep-play');await playing();
    await tap('#btnClosePlayer');await hidden('#player');
    await tap('#btnBack');
  },
  async '本地筛选对话框与空间管理'({page,tap,see,hidden,back}){
    await tap('#btnOffline');await see('.of-grid .of-name');
    await page.getByRole('button',{name:'筛选',exact:true}).click();
    await see('dialog.of-dialog[open]');await back();
    await hidden('dialog.of-dialog[open]');await see('.of-grid .of-name');
    await page.getByRole('button',{name:'空间管理',exact:true}).click();
    await see('.of-storage');await back();await see('.of-grid .of-name');
    await back();
  },
  async '登录和注册弹窗退出时清理表单'({page,menu,tap,see,hidden,back,mobile}){
    await menu('Account');await tap(mobile?'#mpIdentity':'#btnAccount');await see('#authModal');
    await page.fill('#authUser','demo');await back();await hidden('#authModal');
    assert.equal(await page.inputValue('#authUser'),'');
    await menu('Account');
    if(mobile){await tap('#mpIdentity');await tap('#authRegisterLink');}else await tap('#btnRegister');
    await see('#registerModal');
    await page.fill('#registerUser','demo');await back();await hidden('#registerModal');
    assert.equal(await page.inputValue('#registerUser'),'');
  },
  async '搜索、详情、下载选择逐层返回'({page,tap,see,hidden,back}){
    await page.fill('#q','查找演练');await tap('#btnSearch');await see('#grid .card');
    assert.equal(await page.textContent('#lhTitle'),'查找演练');
    await tap('#grid .card');await see('#detail #dEps .epdl.done');
    await tap('#dDownload');await see('#downloadModal');
    await back();await hidden('#downloadModal');await see('#detail');
    await back();await hidden('#detail');await see('#grid .card');
    assert.equal(await page.textContent('#lhTitle'),'查找演练');
    assert.equal(await page.inputValue('#q'),'查找演练');
    await back();
  },
  async '倍速和画质菜单、切集不额外占用返回'({page,detail,playing,tap,see,hidden,back}){
    await detail();await tap('#dEps .ep-play');await playing();
    await tap('#btnRate');await see('#rateMenu');await back();await hidden('#rateMenu');await playing();
    await tap('#btnQuality');await see('#qualityMenu');await back();await hidden('#qualityMenu');await playing();
    await tap('#btnNext');await page.waitForFunction(()=>document.querySelector('#video').currentSrc.includes('/episodes/1'));
    await playing();await back();await hidden('#player');await see('#detail');
    await back();
  },
  async '本地管理翻页、切换标签和浏览器前进'({page,tap,see,back}){
    const button=name=>page.getByRole('button',{name,exact:true});
    await tap('#btnOffline');await tap('.of-name');await see('.of-episodes');
    await button('下一页').click();
    assert.equal(await page.locator('.of-episodes button').first().textContent(),'51');
    await button('文件管理').click();
    const detail=page.url();
    await back();await see('.of-grid .of-name');
    await page.goForward();await see('.of-detail');
    assert.equal(page.url(),detail);
    assert.equal(await button('文件管理').getAttribute('aria-pressed'),'true');
    await button('选集').click();
    assert.equal(await page.locator('.of-episodes button').first().textContent(),'51');
    await back();await see('.of-grid .of-name');
    await back();
  },
  async '批量选择与分集选择逐层取消'({page,tap,see,back}){
    const button=name=>page.getByRole('button',{name,exact:true});
    await tap('#btnOffline');await button('批量管理').click();
    await button('全选当前结果').click();
    assert(await button('删除所选').isEnabled());
    await back();await button('批量管理').waitFor();
    await tap('.of-name');await button('选择分集').click();
    await tap('.of-episodes button');
    await button('退出选择').waitFor();
    await back();await button('选择分集').waitFor();
    await back();await see('.of-grid .of-name');
    await back();
  },
  async '从下载记录进入本地后回退'({tap,menu,see,hidden,back}){
    await menu('History');await tap('#btnDownloads');await tap('#dlList .dlrow .histcover');
    await see('.of-detail');await hidden('#downloadsModal');
    await back();await see('.of-grid .of-name');await hidden('#downloadsModal');
    await back();
  },
  async '推荐和猜你喜欢回退'({page,tap,see,back}){
    await tap('#btnRecommend');await see('#btnRecommend.active');await page.getByText('推荐条目',{exact:true}).first().waitFor();
    await tap('#btnForYou');await see('#btnForYou.active');await page.getByText('个性条目',{exact:true}).first().waitFor();
    await back();await see('#btnRecommend.active');await page.getByText('推荐条目',{exact:true}).first().waitFor();
    await back();
  },
  async '跨页面点品牌直接回首页并清除站内返回栈'({page,tap,see}){
    await tap('#btnRecommend');await see('#btnRecommend.active');
    await tap('#btnOffline');await tap('.of-name');await see('.of-detail');
    await tap('#brand');await see('#btnHome.active');
    await page.waitForURL(base+'/');
  },
  async '从本地管理跳推荐后回到原管理页'({page,tap,see,back}){
    await tap('#btnOffline');await tap('.of-name');await see('.of-detail');
    const detail=page.url();
    await tap('#btnRecommend');await see('#btnRecommend.active');
    await page.getByText('推荐条目',{exact:true}).first().waitFor();
    await back();await see('.of-detail');
    assert.equal(page.url(),detail);
    await back();await see('.of-grid .of-name');await back();
  },
  async '刷新本地管理页后返回列表和首页'({page,tap,see,back}){
    await tap('#btnOffline');await tap('.of-name');await see('.of-detail');
    await page.reload();await see('.of-detail');
    await back();await see('.of-grid .of-name');await back();
  },
  async '搜索进入详情刷新后返回搜索结果和首页'({page,tap,see,hidden,back}){
    await page.fill('#q','查找演练');await tap('#btnSearch');await see('#grid .card');
    await tap('#grid .card');await see('#detail #dEps .epdl.done');
    await page.reload();await see('#detail #dEps .epdl.done');
    await back();await hidden('#detail');await see('#grid .card');
    assert.equal(await page.textContent('#lhTitle'),'查找演练');
    assert.equal(await page.inputValue('#q'),'查找演练');
    await back();
  },
  async '顶栏菜单单独返回'({menu,see,back,mobile}){
    await menu('Account');await see(mobile?'#mobileProfile[open]':'#menuAccount.open');
    await back();
  }
};
const engine=process.argv.includes('--webkit')?webkit:chromium;
const browser=await engine.launch(engine===webkit?{}:process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{channel:'chrome'});
try{
  for(const [name,run] of Object.entries(cases))await Promise.all([1120,390].map(width=>test(browser,width,name,run)));
}finally{await browser.close();}
