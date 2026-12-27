// node server/tests/mobile-hero-ui.mjs。真实首页，API 和图片仅使用本机演练素材。
import assert from 'node:assert/strict';
import {existsSync, mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';

const web=fileURLToPath(new URL('../../web/',import.meta.url));
const origin='http://localhost:18964', assets=process.env.HERO_ASSETS, shots=process.env.HERO_SHOTS;
if(shots)mkdirSync(shots,{recursive:true});
const book=(id,title,tag,count,desc='')=>({
  source:'hongguo',id:String(id),title,desc,year:'2026',remarks:'全 '+count+' 集',
  tags:tag.split(' '),cover:'/sample/'+id+'.jpg'
});
const featured=[
  book(2,'与君朝朝赴明月','爱情 古风爱情 替嫁 先婚后爱',79,'被迫接受一桩婚事后，黛蜜梨决定自己选一次。选妃那天，她遇见了那个与她命运交错的人。原以为各取所需的两人，却在陪伴里渐渐有了牵挂。'),
  book(4,'假扮乞丐退婚，岂料遇上一生挚爱','都市 都市玄幻 隐藏实力 先婚后爱',85,'江枳初在盛夏遇见了徐瑾生，也遇见了那场改变她命运的雨，从此前路多了一个人的陪伴。'),
  book(10,'青柠撞汽水','青春 爱情',55,'盛夏重逢。'),
  book(13,'仙界归来，家人竟护了我十年肉身','奇幻 都市',95),
  {...book(12,'七零小媳妇，婆家撑腰步步高','年代 爱情',83),cover:''},
  {...book(20,'一身旧衣，三份真心｜风雨之后，故乡岁月长·特别篇','都市情感 家庭温情 亲情 成长',76,
    '一段尘封往事，串起三个家庭的命运。'),bang:'热播榜',rank:6}
];
const items=[book(3,'不过尔尔','都市 爱情',75),book(6,'后妈养出来的省状元','家庭 温情',80),
  book(9,'偷藏一颗星星糖','奇幻 爱情',70),featured[2],
  book(14,'初见玫瑰','都市 爱情',78),book(17,'风雨清北路','青春 成长',71)];
const classes=[{id:'hot',name:'热播榜'},{id:'new',name:'新剧榜'},{id:'pick',name:'人气榜'}];
const engine=process.argv.includes('--webkit')?webkit:chromium;
const browser=await engine.launch(engine===webkit?{}:process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{channel:'chrome'});
try{
  for(const [width,height,dark] of [[360,800,false],[360,800,true],[390,844,false],[430,932,false],[320,740,false],[390,844,true],[768,1024,false],[1366,850,false]]){
    const mobile=width<=680;
    const page=await browser.newPage({viewport:{width,height},isMobile:mobile,hasTouch:mobile,
      colorScheme:dark?'dark':'light',serviceWorkers:'block'});
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    page.setDefaultTimeout(4500);
    const shot=async name=>{if(shots)await page.screenshot({path:join(shots,name+'.png'),animations:name.startsWith('turn-')?'allow':'disabled'});};
    await page.route('**/*',route=>{
      const url=new URL(route.request().url()), path=url.pathname;
      if(url.origin!==origin)return route.abort();
      if(path.startsWith('/api/')||path==='/health'){
        const json={
          '/health':{ok:true,version:'2.2.0',tokenRequired:false,managementEnabled:true},
          '/api/sources':{active:'hongguo',sources:[{id:'hongguo',name:'红果短剧'}]},
          '/api/home':{featured,items,classes,homeTid:'hot'},
          '/api/detail':{...featured[0],lines:[{name:'演练',episodes:[{id:'ep-test',name:'第 1 集',number:1}]}]}
        }[path]||{};
        return route.fulfill({json});
      }
      const image=/^\/sample\/(\d+)\.jpg$/.exec(path);
      if(image){
        if(assets)return route.fulfill({path:join(assets,image[1]+'.jpg')});
        const theme=['immortal','home','palace','city','action','mystery'][Number(image[1])%6];
        return route.fulfill({path:join(web,'posters',theme+'.webp')});
      }
      const f=join(web,path==='/'?'index.html':path.slice(1));
      return existsSync(f)?route.fulfill({path:f}):route.abort();
    });
    const ready=async index=>{
      await page.waitForFunction(i=>document.querySelectorAll('#hhStrip button')[i]?.getAttribute('aria-pressed')==='true',index);
      await page.evaluate(async()=>{
        await document.fonts.ready;
        await Promise.all([...document.images].filter(i=>i.complete||i.id==='hhImg').map(i=>i.decode().catch(()=>{})));
        await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
      });
    };
    const rotation=width===360&&!dark;
    if(rotation)await page.clock.install({time:new Date('2026-01-02T12:00:00Z')});
    await page.goto(origin+'/?debug=1');
    await ready(0);
    const hero=page.locator('#homeHero'), image=page.locator('#hhImg'), more=page.locator('#hhMore');
    assert.equal(await page.locator('#hhTitle').textContent(),featured[0].title);
    assert.equal(await page.locator('html').getAttribute('data-theme'),dark?'dark':'light');
    await shot('home-'+width+(dark?'-dark':''));
    const rect=await hero.boundingBox(), poster=await image.boundingBox();
    if(!mobile){
      assert(poster.x>rect.x+rect.width*.3,'平板和桌面保留分栏');
      assert.equal(await page.locator('#hhPrev').isVisible(),true);
      for(const index of [1,2,3,4,5,0]){
        await page.locator('#hhShuffle').click();await ready(index);
        assert(Math.abs(rect.height-(await hero.boundingBox()).height)<=1,'分栏切换卡片高度稳定 '+width+' '+index);
      }
      await page.locator('#hhPrev').click();await ready(5);
    }else{
      let initial;
      async function check(index){
        await ready(index);
        const info=await hero.evaluate(h=>{
          const box=h.getBoundingClientRect(), out=[];
          for(const el of h.querySelectorAll('h2,.hh-tag,.hh-meta span,button:not(.hidden),.hh-kicker')){
            const r=el.getBoundingClientRect();
            if(!r.width||!r.height)continue;
            if(r.left<box.left-1||r.right>box.right+1||r.bottom>box.bottom+1||el.scrollWidth>el.clientWidth+1)
              out.push(el.id||el.textContent);
          }
          const title=h.querySelector('h2'),r=title.getBoundingClientRect();
          const fixed={};
          for(const id of ['homeHero','hhImg','featuredPlay','hhOpen','hhPager','hhStrip','listHead','grid']){
            const {x,y,width,height}=document.getElementById(id).getBoundingClientRect();
            fixed[id]={x,y,width,height};
          }
          return {out,fixed,title:title.textContent,lines:Math.round(r.height/parseFloat(getComputedStyle(title).lineHeight)),
            space:r.y-box.y,pageWidth:document.documentElement.scrollWidth};
        });
        const label=engine.name()+' '+width+' '+featured[index].title;
        assert.equal(info.title,featured[index].title);
        if(index===0||index===1)assert.equal(info.lines,index+1,label);
        if(index===5&&width===320)assert.equal(info.lines,3,label);
        assert.deepEqual(info.out,[],width+' / '+index+' 的文字或按钮超出');
        assert(info.space+1>=width*.6,label+' 海报顶部可见范围不足');
        assert(info.pageWidth<=width);
        assert.deepEqual(await page.locator('.hh-tags .hh-tag:visible').allTextContents(),featured[index].tags);
        assert.equal(await page.locator('#hhDesc').isVisible(),!!featured[index].desc);
        assert.equal(await more.getAttribute('aria-expanded'),'false');
        initial??=info.fixed;
        for(const [id,box] of Object.entries(info.fixed)){
          assert(box.width>0&&box.height>0,label+' '+id+' 不可见');
          for(const [key,value] of Object.entries(box))
            assert(Math.abs(value-initial[id][key])<=1,label+' '+id+'.'+key+' 从 '+initial[id][key]+' 变为 '+value);
        }
      }
      assert.equal(poster.x,rect.x);
      assert.equal(poster.width,rect.width);
      await check(0);
      async function expandAndCollapse(index){
        await more.tap();
        assert.equal(await more.getAttribute('aria-expanded'),'true');
        assert.equal(await page.locator('#hhDesc').textContent(),featured[index].desc);
        assert.deepEqual(await image.boundingBox(),poster,'展开简介不移动或裁切海报');
        assert((await hero.boundingBox()).height>rect.height,'展开长简介允许向下延伸');
        await more.tap();await check(index);
      }
      await expandAndCollapse(0);
      const cdp=engine===chromium?await page.context().newCDPSession(page):null;
      async function swipe(left){
        const y=rect.y+95;
        const from=width*(left ? .8 : .2),to=width-from;
        for(const [type,x] of [['touchStart',from],['touchMove',width*.5],['touchMove',to],['touchEnd',to]]){
          const end=type==='touchEnd';
          if(cdp)await cdp.send('Input.dispatchTouchEvent',{type,touchPoints:end?[]:[{x,y}]});
          else{
            const point={identifier:1,clientX:x,clientY:y};
            await hero.dispatchEvent(type.toLowerCase(),{touches:end?[]:[point],changedTouches:[point]});
          }
        }
      }
      await swipe(true);await check(1);
      if(width===360){
        const leaf=hero.locator('.hh-leaf');
        assert.equal(await leaf.count(),1,'手动翻页保留上一张海报');
        assert.equal(await hero.locator('#hhImg').count(),1);
        assert.equal(await leaf.evaluate(el=>el.style.transformOrigin.startsWith('left')),true);
        await leaf.evaluate(el=>{const a=el.getAnimations()[0];a.pause();a.currentTime=112;});
        await shot('turn-360'+(dark?'-dark':''));
        await leaf.evaluate(el=>el.getAnimations()[0].finish());
        await leaf.waitFor({state:'detached'});
        await shot('home-two-lines-360'+(dark?'-dark':''));
      }
      if(width===430)await shot('home-bright-430');
      await expandAndCollapse(1);
      await swipe(false);await check(0);
      if(width===360)assert(await hero.locator('.hh-leaf').evaluate(el=>el.style.transformOrigin.startsWith('right')));
      for(const index of [1,2,3,4,5,0]){
        await page.locator('#hhStrip button').nth(index).tap();await check(index);
        if(index===2)assert.equal(await more.isVisible(),false,'短简介无需展开');
        if(index===5&&width===320)await shot('home-long-320');
      }
      for(const index of [1,2,3,4,5,0]){await swipe(true);await check(index);}
      if(rotation){
        // 虚拟时钟只加速计时。前面已在相同页面用真实触摸事件验证切换和一轮布局。
        assert.equal(await page.locator('#hhCycle').count(),0);
        await page.clock.pauseAt(new Date('2026-01-02T12:01:00Z'));
        const click=id=>page.evaluate(id=>document.getElementById(id).click(),id);
        const advance=async(ms,index)=>{
          await page.clock.fastForward(ms);
          assert.equal(await page.locator('#hhTitle').textContent(),featured[index].title,engine.name()+' 轮播 '+ms+'ms 预期 '+index);
        };
        await page.evaluate(()=>{document.activeElement.blur();document.querySelector('#hhStrip button').click();});
        await advance(7999,0);await advance(1,1);
        assert.equal(await page.locator('#hhTitle').getAttribute('aria-live'),'off');
        await advance(5000,1);await swipe(true);await advance(7999,2);await advance(1,3);
        await advance(8000,4);
        await page.evaluate(()=>document.querySelector('#hhStrip button').click());
        await click('hhMore');await advance(9000,0);
        await click('hhMore');await advance(8000,1);
        await page.evaluate(()=>document.querySelector('.modal.hidden').classList.remove('hidden'));
        await advance(9000,1);
        await page.evaluate(()=>document.querySelector('.modal:not(.hidden)').classList.add('hidden'));
        await advance(8000,2);
        // WebKit 在下一次样式刷新才通知已注册的媒体查询。等待真实 change 事件，再推进虚拟计时器。
        await page.evaluate(()=>{
          const mq=matchMedia('(prefers-reduced-motion: reduce)');
          window.motionSettled=new Promise(resolve=>mq.addEventListener('change',e=>resolve(e.matches),{once:true}));
        });
        await page.emulateMedia({reducedMotion:'reduce'});
        assert.equal(await page.evaluate(()=>window.motionSettled),true);
        await advance(17000,2);
        await click('hhShuffle');await advance(1,3);
        assert.equal(await hero.locator('.hh-leaf').count(),0);
      }
      if(width===390&&!dark){
        await page.locator('#hhOpen').tap();
        await page.waitForFunction(()=>window.__hg?.state.detail?.id==='2');
        assert.equal(await page.locator('#player').isVisible(),false);
        await page.goto(origin+'/?debug=1');await ready(0);
        await page.locator('#featuredPlay').tap();
        await page.locator('#player').waitFor();
      }
    }
    assert.deepEqual(errors,[]);
    console.log('PASS',engine.name(),width,dark?'dark':'light',Math.round(rect.width)+'×'+Math.round(rect.height));
    await page.close();
  }
}finally{await browser.close();}
