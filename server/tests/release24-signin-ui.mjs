// Account-only startup and SW regression on a loopback test station. Users, passwords,
// history, role checks and sessions live exclusively in this test's temporary SQLite.
import assert from 'node:assert/strict';
import {chromium,webkit} from 'playwright-core';
import {randomBytes} from 'node:crypto';
import {createServer} from 'node:http';
import {fileURLToPath} from 'node:url';
import {mkdtemp,readFile,rm,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {openDb} from '../db.mjs';
import {UserStore} from '../users.mjs';
import {createAccountAccess} from '../account-access.mjs';
import {createFamily} from '../permissions.mjs';

const web=fileURLToPath(new URL('../../web/',import.meta.url));
const patch=process.env.AIKAN_SIGNIN_WEB;
const screen=process.env.AIKAN_SIGNIN_EVIDENCE;
if(screen)await mkdir(screen,{recursive:true});
const root=await mkdtemp(path.join(tmpdir(),'aikan-signin-'));
const chromiumMode=!process.argv.includes('--webkit');
const engine=chromiumMode?chromium:webkit;
const width=chromiumMode?1280:390;
const random=()=>randomBytes(12).toString('hex');
const first=random(),second=random(),replacement=random();
const db=openDb(root),users=new UserStore(db);
const admin=users.register('testAdmin',first),reader=users.register('testViewer',second);
const entries=[{id:'hongguo',name:'红果短剧',builtin:true}];
const sources={list:()=>({sources:entries}),get:id=>entries.find(s=>s.id===id)};
const family=createFamily({db,users,sources,downloads:{shelfTasks:()=>[]}});
const owner=users.auth(admin.token);
family.change(owner,{action:'enable'},true);
family.change(owner,{action:'role',role:'member',uid:reader.user.id},false);
const access=createAccountAccess({db,users,sources});
db.prepare('UPDATE family_accounts SET password_suggested=1 WHERE uid=?').run(admin.user.id);
const record=(i,title)=>({source:'hongguo',id:'movie'+i,episodeId:'ep1',title,pos:12,dur:30,at:Date.now()-i,watchedMs:12000});
users.putHistory(admin.user.id,record(1,'家中山海'));
users.putHistory(reader.user.id,record(2,'另一部故事'));
const issues=[],actions=[];
let denied=false,expired=false,healthSlow=true;
const health={ok:true,service:'aikanduanju',version:'2.4.0',accounts:true,accountsRequired:true,
  familyEnabled:true,managementEnabled:true,tokenRequired:false};
const webType={'.mjs':'text/javascript','.js':'text/javascript','.html':'text/html','.css':'text/css',
  '.svg':'image/svg+xml','.png':'image/png','.webp':'image/webp','.webmanifest':'application/manifest+json'};
const server=createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost'),p=url.pathname;
  if([first,second,replacement].some(word=>req.url.includes(word)))issues.push('password-query');
  if(req.headers.authorization||req.headers['x-owner-token'])issues.push('obsolete-authorization');
  const send=(data,status=200)=>{
    res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});
    res.end(JSON.stringify(data));
  };
  if(p==='/health'){if(healthSlow)await sleep(350);return send(health);}
  if(!p.startsWith('/api/')){
    const file=p==='/'?'index.html':p.slice(1),type=webType[path.extname(file)];
    if(!type||!file||file.includes('..')||file.startsWith('/'))return send({},404);
    try{
      const bytes=await readFile(path.join(patch&&['index.html','app.js','sw.js','sign-in.js','sign-in.css'].includes(file)?patch:web,file));
      res.writeHead(200,{'content-type':type+'; charset=utf-8','cache-control':'no-cache'});res.end(bytes);
    }catch{send({},404);}
    return;
  }
  const token=req.headers['x-auth-token'],u=token&&access.auth(token);
  const item={p,method:req.method,uid:u?.id||0};
  actions.push(item);
  let raw='';
  for await(const chunk of req)raw+=chunk;
  const b=raw?JSON.parse(raw):{};
  const stale=()=>send({code:'UNAUTHORIZED',error:'请重新登录'},401);
  try{
    const logged=data=>send({...data,primary:access.primary(data.user.id)});
    if(p==='/api/auth/login')return logged(access.login(b.username,b.password));
    if(!u||expired)return stale();
    if(p==='/api/auth/me')return send({user:{id:u.id,username:u.username},passwordSuggested:u.passwordSuggested,primary:access.primary(u.id)});
    if(p==='/api/auth/password')return logged(access.password(u,b));
    if(p==='/api/auth/logout'){users.logout(token);return send({ok:true});}
    if(p==='/api/family/session'){
      if(denied)return send({code:'PROTECTED'},403);
      return send({...access.profile(u.id),enabled:true,revision:access.revision(),limited:false,visible:[]});
    }
    if(p==='/api/sources')return send({active:'hongguo',sources:entries});
    if(p==='/api/home')return send({items:Array.from({length:12},(_,i)=>({id:String(i),source:'hongguo',
      title:'测试目录'+i,cover:'/icons/mark.svg'})),classes:[]});
    if(p==='/api/me/history'){
      if(req.method==='PUT'){item.id=b.id;return send(users.putHistory(u.id,b));}
      return send({items:users.listHistory(u.id)});
    }
    if(p==='/api/me/prefs')return send({prefs:{}});
    if(p==='/api/taste')return send({ok:true,preferences:{feedback:[]}});
    if(p==='/api/inbox')return send({scope:'u'+u.id,items:[],prefs:{muted:[],quiet:{enabled:false,start:'22:00',end:'08:00'}}});
    if(p==='/api/offline'||p==='/api/offline/shelf')return send({items:[],shelf:true});
    return send({ok:true,items:[],tasks:[]});
  }catch(error){
    const code=error.code;
    if(!['UNAUTHORIZED','PROTECTED','BAD_INPUT','RATE_LIMITED'].includes(code))issues.push(code||'server');
    return send({code},code==='UNAUTHORIZED'?401:code==='PROTECTED'?403:400);
  }
});
await new Promise(done=>server.listen(0,'127.0.0.1',done));
const base='http://127.0.0.1:'+server.address().port;
const browser=await engine.launch(chromiumMode?{channel:'chrome'}:{});
const context=await browser.newContext({viewport:{width,height:840},hasTouch:!chromiumMode,
  colorScheme:chromiumMode?'light':'dark',serviceWorkers:chromiumMode?'allow':'block'});
context.setDefaultTimeout(6500);
context.on('page',page=>page.on('pageerror',err=>issues.push(err.name)));
await context.route('**/*',r=>{
  if(new URL(r.request().url()).origin===base)return r.continue();
  issues.push('external');return r.abort();
});
const p=await context.newPage();
const visible=(page,selector)=>page.locator(selector).first().waitFor({state:'visible'});
const signIn=async(page,username,password)=>{
  await page.fill('#akUsername',username);await page.fill('#akPassword',password);
  assert(await page.evaluate(()=>{
    const user=document.querySelector('#akUsername'),pass=document.querySelector('#akPassword');
    return user.autocomplete==='username'&&pass.autocomplete==='current-password'&&
      user.form&&user.form===pass.form&&pass.form!==document.querySelector('#q').form;
  }),'登录凭据保持在同一独立表单');
  await page.click('#akSignInSubmit');
};
const success=async(page,title)=>{
  await visible(page,'#grid .card');
  await page.locator('#akActivity').getByText(title,{exact:true}).waitFor();
  const text=await page.locator('body').innerText();
  assert.doesNotMatch(text,/旧版未归属|其他私有记录|短暂试播/);
  if(title==='另一部故事')assert.doesNotMatch(text,/访客留存/);
  assert.equal(await page.locator('#akSignIn').count(),0);
  assert.deepEqual(await page.evaluate(()=>{
    const search=document.querySelector('#q');
    return [search.form?.getAttribute('role'),search.autocomplete,
      Array.from(document.querySelectorAll('input[type=password]:enabled')).map(e=>e.id)];
  }),['search','off',[]],'首页搜索必须与所有后台口令隔离');
};
const menu=async page=>{
  const target=page.locator('#btnMobileMenu');
  if(await target.isVisible()){await target.click();return true;}
  await page.click('#btnMenuAccount');return false;
};
const settings=async page=>{
  const mobile=await menu(page);
  await page.click(mobile?'#mobileProfile [data-profile-action=btnSettings]':'#btnSettings');
  await visible(page,'#akChangePassword');
  assert.doesNotMatch(await page.locator('#settings').innerText(),/站点 Token|个人 Token|公开注册/);
};
const logout=async page=>{
  const mobile=await menu(page);
  if(mobile)await page.click('#mpIdentity');
  page.once('dialog',d=>d.accept());
  await page.click(mobile?'#mobileProfile [data-profile-action=btnLogout]':'#btnLogout');
  await visible(page,'#akSignInSubmit');
};
const shot=async name=>{
  if(screen)await p.screenshot({path:path.join(screen,engine.name()+'-'+name+'.png'),animations:'disabled'});
};
try{
  await p.addInitScript(accounts=>{
    if(localStorage.getItem('qa_seeded'))return;
    localStorage.setItem('qa_seeded','1');
    localStorage.setItem('hg_token','obsolete-site');
    localStorage.setItem('hg_user_token','expired-local-test');
    localStorage.setItem('hg_guest_history_v2','separate');
    localStorage.setItem('hg_watch_v1',JSON.stringify([accounts.legacy]));
    localStorage.setItem('hg_watch_v1:guest',JSON.stringify([accounts.guest,accounts.other,accounts.brief]));
    localStorage.setItem('hg_watch_v1:u99',JSON.stringify([accounts.other]));
  },{legacy:record(5,'旧版未归属'),brief:{...record(8,'短暂试播'),viewer:'guest',watchedMs:1000,pos:1},guest:{...record(6,'访客留存'),viewer:'guest'},other:{...record(7,'其他私有记录'),viewer:'u99'}});
  await p.goto(base+'/?token=outdated&at=other',{waitUntil:'domcontentloaded'});
  assert.equal(await p.locator('.topbar').first().isVisible(),false);
  await visible(p,'#akSignInSubmit');
  assert.equal(new URL(p.url()).search,'');
  assert.deepEqual(actions.map(r=>r.p),['/api/auth/me']);
  assert.doesNotMatch(await p.locator('body').innerText(),/Token|注册|访客|测试目录|家中山海|另一部故事/);
  await shot('login');
  healthSlow=false;
  await signIn(p,'testAdmin','wrong-password');
  await visible(p,'.as-message');
  assert.equal(await p.inputValue('#akPassword'),'');
  await signIn(p,'testAdmin',first);
  await p.getByText('建议修改密码',{exact:true}).waitFor();
  assert.ok(!actions.some(r=>r.p==='/api/sources'));
  await shot('suggest');
  await p.getByText('稍后再说',{exact:true}).click();
  await success(p,'家中山海');
  await p.locator('#akActivity').getByText('访客留存',{exact:true}).waitFor();
  await p.reload();
  await success(p,'家中山海');
  assert.equal(await p.locator('#btnAccessToken').isVisible(),false);
  assert.equal(await p.locator('#btnRegister').isVisible(),false);
  console.log('PASS 旧口令不作为认证，登录前无片库请求，改密建议可跳过且普通刷新不重复');
  const tab=await context.newPage();
  await tab.goto(base);await success(tab,'家中山海');
  await settings(p);
  await p.click('#akChangePassword');
  await visible(p,'#akPasswordDialog');
  await shot('change');
  const change=async(a,b,c)=>{
    await p.fill('#akCurrent',a);await p.fill('#akNew',b);await p.fill('#akRepeat',c);
    await p.click('#akPasswordDialog .as-primary');
  };
  await change(first,replacement,second);
  assert.equal(actions.filter(r=>r.p==='/api/auth/password').length,0);
  await change(second,replacement,replacement);
  await visible(p,'#akPasswordDialog .as-message');
  assert.equal(await p.inputValue('#akCurrent'),'');
  await change(first,replacement,replacement);
  await success(p,'家中山海');
  await success(tab,'家中山海');
  assert.equal(actions.filter(r=>r.p==='/api/auth/password').length,2);
  console.log('PASS 密码不一致不提交、原密码错误不退出、改密成功更换内部会话');
  await logout(p);
  await visible(tab,'#akSignInSubmit');
  await signIn(p,'testViewer',second);
  await success(p,'另一部故事');await success(tab,'另一部故事');
  assert.doesNotMatch(await p.locator('body').innerText(),/家中山海/);
  assert.deepEqual(users.listHistory(admin.user.id).map(e=>e.id).sort(),['movie1','movie6']);
  assert.equal(users.listHistory(reader.user.id).length,1);
  const writes=actions.filter(r=>r.method==='PUT'&&r.p==='/api/me/history');
  assert.ok(writes.length>=1&&writes.every(r=>r.id==='movie6'&&r.uid===admin.user.id));
  assert.equal(await p.evaluate(()=>JSON.parse(localStorage.getItem('hg_watch_v1:guest'))[0].title),'访客留存');
  console.log('PASS 两标签退出与换号同步，只有主管理员继承明确标记的共享记录，混合历史、短看和他人私人记录不迁移');
  expired=true;
  await p.evaluate(()=>window.aikanSignIn.verify());
  await visible(p,'#akSignInSubmit');
  await visible(tab,'#akSignInSubmit');
  await tab.close();
  expired=false;denied=true;
  await signIn(p,'testViewer',second);
  await p.getByText('暂时无法进入',{exact:true}).waitFor();
  await p.locator('#akSignIn').getByText('退出登录',{exact:true}).click();
  await visible(p,'#akSignInSubmit');
  console.log('PASS 过期会话锁屏，拒绝授权时仍能退出');
  denied=false;
  await signIn(p,'testAdmin',replacement);await success(p,'家中山海');
  const storage=await p.evaluate(()=>Object.values(localStorage).join(' '));
  for(const word of [first,second,replacement])assert.ok(!storage.includes(word));
  assert.equal(actions.filter(r=>r.p==='/api/auth/register').length,0);
  assert.deepEqual(issues,[]);
  if(chromiumMode){
    await p.evaluate(()=>navigator.serviceWorker.ready);
    const paths=await p.evaluate(async()=> {
      const paths=[];
      for(const k of await caches.keys())for(const r of await (await caches.open(k)).keys())paths.push(new URL(r.url).pathname);
      return paths;
    });
    assert.ok(paths.includes('/sign-in.js')&&paths.includes('/sign-in.css'));
    assert.ok(!paths.some(path=>path.startsWith('/api/')||path==='/health'));
    console.log('PASS SW 仅缓存静态登录资源，无媒体、账号或健康检查缓存');
    await context.setOffline(true);
    await p.reload({waitUntil:'domcontentloaded'});
    await p.getByText('暂时无法进入',{exact:true}).waitFor();
    assert.doesNotMatch(await p.locator('body').innerText(),/testAdmin|测试目录|家中山海/);
    await context.setOffline(false);
    await p.getByText('重新连接',{exact:true}).click();
    await success(p,'家中山海');
    console.log('PASS 断网重开只显示重试，恢复联网才展示经账号核实的目录和进度');
  }
  console.log('PASS',engine.name(),width,'无明文密码落盘或外发，无公开注册请求');
}finally{
  await browser.close();
  server.closeAllConnections();
  await new Promise(done=>server.close(done));
  db.close();
  await rm(root,{recursive:true,force:true,maxRetries:3});
}
