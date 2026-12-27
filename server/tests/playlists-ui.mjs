// 本地真实 HTTP、登录、临时 SQLite 及合成目录。测试禁止向其他主机发请求。
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';
import {openDb} from '../db.mjs';
import {UserStore} from '../users.mjs';
import {createPlaylists} from '../playlists.mjs';
import {createServer} from '../http.mjs';

const root=mkdtempSync(join(tmpdir(),'ak-pl-')),db=openDb(root),users=new UserStore(db);
const names=['viewer1','viewer2'],password='local-only';
const ids=names.map(name=>users.register(name,password));
const src='hongguo',sources=new Map([[src,{id:src,name:'演练短剧'}]]);
const row=id=>({source:src,id,title:'本机短剧 '+id,totalEpisodes:1,lines:[{name:'演练',episodes:[{id:'e'+id,name:'第 1 集'}]}]});
users.addFavorite(1,row('3'));
const tasks=[{id:'dl-test1-abc123',source:src,seriesId:'2',title:'本机短剧 2',
  episodes:[{file:'sample.mp4',bytes:200,status:'done'}]}];
const local={source:src,seriesId:'2',title:tasks[0].title,season:1,groupId:'test2',seriesName:tasks[0].title,
  ready:1,total:1,bytes:200,episodes:[{id:'e2',number:1,status:'ready',name:'第 1 集',bytes:200,file:'/sample.mp4'}]};
const access={share:true};
const playlists=createPlaylists({db,sources,downloads:{shelfTasks:()=>tasks},familyEnabled:()=>true,
  can:(u,cap)=>cap==='share'?u===1&&access.share:true});
const webDir=fileURLToPath(new URL('../../web/',import.meta.url));
const server=createServer({webDir,playlists,users,sources});
const engine=process.argv.includes('--webkit')?webkit:chromium;
const shots=process.env.PLAYLIST_SCREENSHOTS;
let browser;
try{
  await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
  const origin='http://127.0.0.1:'+server.address().port;
  browser=await engine.launch({...(engine===chromium&&{channel:'chrome'})});
  for(const [width,height] of [[390,844],[320,640],[768,1024],[1024,768],[1440,900]]){
    const context=await browser.newContext({viewport:{width,height},serviceWorkers:'block',hasTouch:width<900});
    const page=await context.newPage();
    const errors=[],requests=[];
    page.on('pageerror',e=>errors.push(e.message));page.setDefaultTimeout(6500);
    await page.route('**/*',route=>{
      const r=route.request(),url=new URL(r.url()),path=url.pathname;
      if(url.origin!==origin){errors.push('外部请求');return route.abort();}
      if(path==='/api/me/playlists'||path==='/api/playlists/guest'||path==='/api/me/favorites'||path.startsWith('/api/auth/')){
        if(path.includes('playlists'))requests.push([path,r.method(),r.postDataJSON()]);
        return route.continue();
      }
      if(path.startsWith('/api/')||path==='/health')return route.fulfill({json:{
        '/health':{ok:true,accounts:true,tokenRequired:false,managementEnabled:true},
        '/api/sources':{active:src,sources:[sources.get(src)]},
        '/api/home':{items:[row('1')],classes:[]},
        '/api/detail':row(url.searchParams.get('id')),
        '/api/offline':{items:[local],canManage:true}
      }[path]||{items:[]}});
      return route.continue();
    });
    const box=page.locator('#playlistDialog');
    const visible=s=>page.locator(s).waitFor();
    const hidden=s=>page.locator(s).waitFor({state:'hidden'});
    const button=label=>box.getByRole('button',{name:label,exact:true});
    const pick=title=>box.locator('.pl-list').filter({hasText:title});
    const create=async name=>{
      await button('新建片单').click();
      await box.locator('#plName').fill(name);
      await button('保存').click();
      await hidden('#plForm');
    };
    const detail=async id=>{await page.goto(origin+'/?debug=1&id='+id);await page.click('#dPlaylist');await pick('稍后再看').waitFor();};
    const favorites=async()=>{
      if(await page.locator('#btnMobileMenu').isVisible()){
        await page.click('#btnMobileMenu');await page.click('#mobileProfile [data-profile-action="btnFavs"]');
      }else{await page.click('#btnMenuHistory');await page.click('#btnFavs');}
    };
    const account=async uid=>{
      await page.evaluate(token=>token?localStorage.setItem('hg_user_token',token):localStorage.removeItem('hg_user_token'),ids[uid-1]?.token);
      await page.goto(origin+'/?debug=1');
      await page.locator('#grid .card').first().waitFor();
    };
    const layout=async suffix=>{
      const ok=await page.evaluate(()=>['#playlistDialog','.pl-scroll','#plItems','#plControls','#dActions'].every(s=>{
        const e=document.querySelector(s);
        return !e||e.scrollWidth<=e.clientWidth+1;
      }));
      if(shots)await page.screenshot({path:join(shots,'m5-b09-'+engine.name()+'-'+width+'-'+suffix+'.png')});
      assert.ok(ok,'不产生横向滚动 '+suffix);
    };
    // 作为访客，从详情建立片单并从旧收藏入口重新打开。浏览器仅提交作品键。
    await detail('1');await create('旅途中的短剧');
    await pick('旅途中的短剧').waitFor();
    await box.locator('#plClose').click();await favorites();
    await page.click('#guestPlaylists');await pick('旅途中的短剧').click();
    await box.locator('.pl-go').waitFor();
    assert.equal(await box.locator('.pl-row').count(),1);
    assert.ok(requests.every(([p,_,body])=>p==='/api/playlists/guest'&&!JSON.stringify(body).includes('旅途')));
    assert.equal((await page.evaluate(()=>localStorage.getItem('hg_playlists_v24:guest'))).includes('旅途'),true);
    await box.locator('#plClose').click();
    await account(1);
    await favorites();
    await page.locator('#favModal .histacts').getByRole('button',{name:'加片单'}).click();
    if(width===390){
      await pick('稍后再看').click();
      await box.getByText('已加入「稍后再看」',{exact:true}).waitFor();
      await button('我的片单').click();await pick('稍后再看').click();
      await button('管理').click();page.once('dialog',d=>d.accept());
      await button('移出片单「本机短剧 3」').click();
      await box.getByText('已移出片单',{exact:true}).waitFor();
      assert.equal(users.listFavorites(1).length,1);
    }
    await box.locator('#plClose').click();
    await visible('#favModal');await page.click('#btnFavClose');
    await detail('1');
    assert.equal(await pick('旅途中的短剧').count(),0);
    const name='春日片单 '+width;
    await create(name);
    await pick(name).waitFor();
    await box.locator('#plClose').click();
    await detail('2');await pick(name).click();
    await box.getByText('已加入「'+name+'」',{exact:true}).waitFor();
    await button('我的片单').click();await pick(name).click();
    await button('管理').click();await layout('manage');
    await button('上移「本机短剧 2」').click();await box.getByText('已调整顺序',{exact:true}).waitFor();
    assert.match(await box.locator('.pl-go').first().innerText(),/本机短剧 2/);
    await button('重命名').click();
    await page.fill('#plName',name+' 已整理');await button('保存').click();
    await box.getByText('已重命名').waitFor();
    page.once('dialog',d=>d.accept());await button('共享给家庭').click();
    await button('取消共享').waitFor();await layout('shared');
    await page.goBack();await pick(name).waitFor();
    await page.goBack();await hidden('#playlistDialog');
    await detail('2');await button('我的片单').click();await pick(name).click();
    assert.match(await box.locator('.pl-go').first().innerText(),/本机短剧 2/);
    await box.locator('.pl-go').first().click();
    await hidden('#playlistDialog');await visible('#offlinePage');
    assert.match(page.url(),/#offline/);
    await account(2);await favorites();await page.click('#browsePlaylists');await pick(name).click();
    await box.locator('.pl-go').first().waitFor();
    assert.equal(await button('管理').count(),0);
    access.share=false;
    await box.locator('.pl-go').first().click();
    await button('重新读取').waitFor();
    assert.doesNotMatch(await box.innerText(),/本机短剧 2|春日/);
    await button('重新读取').click();await pick('稍后再看').waitFor();
    assert.equal(await pick(name).count(),0);
    await page.keyboard.press('Escape');await hidden('#playlistDialog');
    await visible('#favModal');
    access.share=true;
    await account(0);await detail('1');await pick('旅途中的短剧').waitFor();
    assert.equal(await pick(name).count(),0);
    if(width===320){
      await page.evaluate(()=>document.documentElement.style.fontSize='200%');
      await layout('zoom');
    }
    if(width===1440){
      await account(1);
      let resume,notify;
      const gate=new Promise(done=>{resume=done;}),received=new Promise(done=>{notify=done;});
      await page.route('**/api/me/playlists?*',async route=>{
        const response=await route.fetch();
        notify();await gate;
        try{await route.fulfill({response});}catch{/* 切换身份时浏览器可能已撤销旧请求 */}
      },{times:1});
      await favorites();await page.click('#browsePlaylists');await received;
      const peer=await page.context().newPage();
      await peer.goto(origin+'/icons/mark.svg');
      await peer.evaluate(value=>localStorage.setItem('hg_user_token',value),ids[1].token);
      resume();await peer.close();
      await page.locator('#btnAccount').filter({hasText:'viewer2'}).waitFor({state:'attached'});
      assert.equal(await box.isVisible(),false);
      assert.doesNotMatch(await box.textContent(),/春日/);
      console.log('PASS',engine.name(),'延迟列表返回时另一标签页切换账号，不保留旧片单');
    }
    assert.deepEqual(errors,[]);
    console.log('PASS',engine.name(),width,'访客与双账号、重登排序、管理、共享和撤销、旧入口、手机返回与本地跳转');
    await context.close();
  }
}finally{
  await browser?.close();
  await new Promise(ok=>server.close(ok));db.close();rmSync(root,{recursive:true,force:true});
}
