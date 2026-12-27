// macOS 本机端到端演练。只在私有临时目录生成账号、SQLite、视频、日备和恢复凭据。
// node --test server/tests/maintenance-transition.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {setTimeout as wait} from 'node:timers/promises';
import {spawn,execFileSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {createHash,randomBytes} from 'node:crypto';
import {openDb} from '../db.mjs';
import {freezeName,maintenanceName} from '../restore-lock.mjs';
import {UserStore} from '../users.mjs';
import {createAccountAccess} from '../account-access.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url)),host='127.0.0.1';
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const random=()=>randomBytes(18).toString('hex');
const paths=['/opt/homebrew/bin','/usr/local/bin','/usr/bin','/bin'];
const read=p=>JSON.parse(fs.readFileSync(p,'utf8'));
function dir(p){fs.mkdirSync(p,{recursive:true,mode:0o700});return p;}
function file(name,bytes){
  fs.writeFileSync(name,bytes,{mode:0o600,flag:'wx'});
  const {dev,ino,mtimeMs,size}=fs.statSync(name);
  return {path:name,digest:hash(bytes),dev,ino,bytes:size,modified:mtimeMs};
}
function identity(name){
  const st=fs.lstatSync(name,{bigint:true});
  assert(st.isFile()&&st.nlink===1n);
  return [st.dev,st.ino,st.size,st.mtimeNs,hash(fs.readFileSync(name))];
}
function seed(data,password,sandbox,env){
  const shorts=dir(path.join(data,'shorts')),downloads=dir(path.join(data,'downloads'));
  const title='合成演练',seriesDir=dir(path.join(shorts,title)),source='hongguo',stamp=Date.now()-60000;
  const ffmpeg=paths.map(dir=>path.join(dir,'ffmpeg')).find(p=>fs.existsSync(p));
  assert(ffmpeg,'本机演练需要 FFmpeg');
  const video=execFileSync('/usr/bin/sandbox-exec',['-p',sandbox,ffmpeg,
    '-nostdin','-v','error','-f','lavfi','-i','testsrc2=size=96x128:rate=4:duration=1',
    '-f','lavfi','-i','anullsrc=sample_rate=24000','-t','1','-c:v','libx264','-threads','1','-c:a','aac',
    '-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1'],{env});
  assert(video.includes('moov')&&video.includes('mdat'));
  const poster=execFileSync('/usr/bin/sandbox-exec',['-p',sandbox,ffmpeg,
    '-nostdin','-v','error','-i','pipe:0','-frames:v','1','-f','mjpeg','pipe:1'],{env,input:video});
  const untouched=new Map();
  const tasks=[1,2].map(season=>{
    const seriesId='1100000000'+season,folder=dir(path.join(seriesDir,'Season 0'+season));
    const nfo=file(path.join(folder,'season.nfo'),'<season><title>演练第'+season+'季</title></season>');
    if(season===2)untouched.set(nfo.path,identity(nfo.path));
    const cover=file(path.join(folder,'poster.jpg'),poster);
    untouched.set(cover.path,identity(cover.path));
    const episodes=[1,3].map(number=>{
      const epId=seriesId+'00'+number,name=title+' - S0'+season+'E0'+number+'.mp4';
      const entry=file(path.join(folder,name),video);
      untouched.set(entry.path,identity(entry.path));
      return {file:name,number,index:number-1,epId,name:'第 '+number+' 集',status:'done',
        bytes:entry.bytes,total:entry.bytes,modified:entry.modified,quality:'1080p',codec:'h264'};
    });
    return {id:'dl-transition-00000'+season,status:'done',seriesId,source,title,dir:folder,
      library:{season,seriesName:title,root:shorts,seriesDir,groupId:'group1',seasonFolders:true,standardNames:true},
      metadata:[nfo,cover],episodes,createdAt:stamp,updatedAt:stamp,totalEpisodes:3,subscription:true,builtin:true,
      quality:'best',merge:false,keepEpisodes:true,merged:{file:'',bytes:0,status:'none',error:''}};
  });
  const index=path.join(downloads,'tasks.json');
  file(index,JSON.stringify({version:1,tasks,queue:[]}));
  file(path.join(downloads,'settings.json'),JSON.stringify({subdir:'shorts'}));
  const dbFile=path.join(data,'hongguo.db'),db=openDb(data);
  try{
    const users=new UserStore(db),sources={list:()=>({sources:[{id:source,name:'红果'}]})};
    const access=createAccountAccess({db,users,sources}),owner=access.primaryId();
    users.resetPassword(owner,password);
    db.exec('CREATE TABLE offline_state(k TEXT PRIMARY KEY,value TEXT);'+
      'CREATE TABLE offline_seen(user_id INTEGER,k TEXT,seen INTEGER,at INTEGER,pos REAL,dur REAL,PRIMARY KEY(user_id,k));');
    const row=tasks[0],episode=row.episodes[0];
    users.putHistory(owner,{source,id:row.seriesId,title,episodeId:episode.epId,epName:episode.name,epIdx:0,pos:22,dur:60,at:stamp});
    db.prepare('INSERT INTO offline_seen VALUES(?,?,?,?,?,?)').run(0,JSON.stringify([source,row.seriesId,episode.epId]),0,stamp,22,60);
    for(const t of tasks){
      db.prepare('INSERT INTO offline_state VALUES(?,?)').run(JSON.stringify(['clean',source,t.seriesId,t.seriesId+'002']),String(stamp));
      const options={enabled:true,fillMissing:true,autoUpdate:true,intervalHours:6,retryFailed:true,quality:'best'};
      const state={title,known:t.episodes.map(e=>e.epId),total:3,done:2,failed:0,status:'waiting',lastCheckAt:stamp};
      db.prepare('INSERT INTO subscriptions VALUES(?,?,?,?,?,?,?,?,?)').run(0,source,t.seriesId,'test-'+t.seriesId,
        1,JSON.stringify(options),JSON.stringify(state),stamp+86400000,stamp);
    }
  }finally{db.close();}
  function audit(favorites=1){
    const db=new DatabaseSync(dbFile,{readOnly:true});
    try{
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
      const rows={};
      for(const name of ['users','family_primary','account_library','history','favorites','offline_seen',
        'shared_progress_import','offline_state','subscriptions']){
        const data=db.prepare('SELECT * FROM '+name).all().map(r=>JSON.stringify(r)).sort();
        rows[name]=[data.length,hash(JSON.stringify(data))];
      }
      assert.equal(rows.subscriptions[0],2);assert.equal(rows.account_library[0],2);
      assert.equal(rows.history[0],1);assert.equal(rows.favorites[0],favorites);
      assert.equal(db.prepare('SELECT count(*) n FROM offline_seen WHERE pos=22').get().n,2);
      assert.equal(db.prepare("SELECT count(*) n FROM offline_state WHERE k LIKE '[\"clean\",%'").get().n,2);
      return rows;
    }finally{db.close();}
  }
  function verifyOriginals(){
    const live=read(index);
    assert.deepEqual(live.queue,[]);
    assert.deepEqual(live.tasks.map(t=>[t.id,t.episodes.map(e=>[e.epId,e.number,e.file,e.status])]),
        tasks.map(t=>[t.id,t.episodes.map(e=>[e.epId,e.number,e.file,e.status])]));
    for(const [name,original] of untouched)assert.deepEqual(identity(name),original);
  }
  return {audit,verifyOriginals,tasks,index};
}

async function rehearsal(t,action){
  assert.equal(process.platform,'darwin','必须使用 macOS 无外连沙箱');
  const temp=fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(),'aikan-transition-')));
  let child,exited;
  t.after(async()=>{
    if(child&&child.exitCode===null&&child.signalCode===null){
      child.kill('SIGKILL');await exited;
    }
    fs.rmSync(temp,{recursive:true,force:true,maxRetries:3});
  });
  const data=dir(path.join(temp,'data')),backup=dir(path.join(temp,'daily'));
  const sandbox='(version 1)(allow default)(deny network-outbound)(deny file-write*)'+
    '(allow file-write* (subpath '+JSON.stringify(temp)+') (literal "/dev/null"))';
  const listener=net.createServer();listener.listen(0,host);await once(listener,'listening');
  const port=listener.address().port,origin='http://'+host+':'+port;
  const env={HOME:temp,TMPDIR:temp,DATA_DIR:data,AIKAN_BACKUP_DIR:backup,HOST:host,PORT:String(port),
    LANG:'en_US.UTF-8',PATH:paths.join(':'),TOKEN:random(),
    SOURCE_AUTO_UPDATE:'0',PLAYBACK_MONITOR:'0',DOWNLOAD_DIR:'shorts'};
  try{
    // 同一配置连本机临时监听也必须被系统拒绝。没有向局域网或外网发送探测包。
    execFileSync('/usr/bin/sandbox-exec',['-p',sandbox,process.execPath,'-e',
      "require('node:net').connect(+process.env.PORT,'127.0.0.1').on('connect',()=>process.exit(2))"+
      ".on('error',e=>process.exit(e.code==='EPERM'?0:3))"],{env,timeout:4000});
  }finally{await new Promise(resolve=>listener.close(resolve));}
  const password=random(),f=seed(data,password,sandbox,env),[a,b]=f.tasks;
  const taskId=a.id,nfo=a.metadata[0].path,initial=fs.readFileSync(nfo);
  const custom=action==='custom',whole=action==='library'||custom;
  const scope=custom?{scope:'custom',items:['favorites','nfo']}:whole?{}:{taskId},videos=whole?4:2;
  let token,code;
  async function request(route,body,expected=200,auth=token){
    const url=new URL(route,origin);
    assert(url.origin===origin&&url.hostname===host&&url.port===String(port));
    const maintenance=route.startsWith('/api/maintenance/');
    const headers={Connection:'close',Origin:origin,'Content-Type':'application/json'};
    if(auth)headers[maintenance?'X-Recovery-Code':'X-Auth-Token']=auth;
    const r=await fetch(url,{redirect:'error',headers,signal:AbortSignal.timeout(18000),
      ...(body&&{method:'POST',body:JSON.stringify(body)})});
    const value=await r.json();
    assert.equal(r.status,expected,route+' HTTP '+r.status+' expected '+expected);
    if(maintenance){
      assert.equal(r.headers.get('cache-control'),'no-store');
      for(const v of [temp,password,code])if(v)assert(!JSON.stringify(value).includes(v),'维护响应包含敏感信息');
    }
    return value;
  }
  const maintenance=(path,body={},expected=200)=>request('/api/maintenance/'+path,body,expected,code);
  async function boot(recovery){
    assert(!child||child.exitCode!==null||child.signalCode);
    child=spawn('/usr/bin/sandbox-exec',['-p',sandbox,process.execPath,'server/start.mjs'],
      {env,cwd:root,stdio:['ignore','pipe','pipe']});
    const events=[];
    for(const input of [child.stdout,child.stderr])createInterface({input}).on('line',line=>{
      if(!line.startsWith('{'))return;
      try{const e=JSON.parse(line).event;if(e)events.push(e);}catch{events.push('invalid_log');}
    });
    exited=once(child,'close');
    t.after(()=>assert.deepEqual(events.filter(e=>['invalid_log','unhandled_rejection','uncaught_exception',
      'shutdown_timeout','shutdown_cleanup_failed','downloads_save_failed','downloads_load_failed'].includes(e)),[]));
    for(let i=0;i<160;i++){
      assert(child.exitCode===null&&!child.signalCode,'启动异常 '+events.join(','));
      let health;
      try{health=await request('/health',null,200,null);}catch(e){if(e.cause?.code!=='ECONNREFUSED')throw e;}
      if(health){
        assert.equal(health.ok,true);assert.equal(!!health.maintenance,recovery);return;
      }
      await wait(50);
    }
    assert.fail('合成服务启动超时');
  }
  async function stopped(){
    const [exit,signal]=await Promise.race([exited,wait(14000,null,{ref:false}).then(()=>assert.fail('服务未退出'))]);
    assert.equal(signal,null);assert.equal(exit,0);token=null;
  }
  async function login(){
    const auth=await request('/api/auth/login',{username:'admin',password});
    assert(auth.primary&&auth.token);token=auth.token;
  }
  async function idle(){
    for(let i=0;i<100;i++){
      const s=await request('/api/backups');
      if(!s.busy){assert(!s.alert&&!s.error);return s;}
      await wait(50);
    }
    assert.fail('日备尚未结束');
  }
  await boot(false);await login();
  const before=await idle();
  await request('/api/backups/run',{},202);
  const daily=await idle(),point=daily.points.find(p=>p.kind==='daily');
  assert(point&&!point.pending&&!point.missing&&!before.points.some(p=>p.id===point.id));
  assert.equal(point.subscriptions,2);
  const prior=f.audit(0);
  await request('/api/me/favorites',{source:b.source,id:b.seriesId,title:b.title});
  // 仅移除本次合成的第一季附件。分季保留日备后的收藏，整库则回到日备时点。
  fs.unlinkSync(nfo);
  const id=point.id;
  if(!custom){
    const preview=await request('/api/backups/preview',{id,...scope,adult:false});
    assert(!preview.blocked&&preview.missing===1&&!('revision' in preview),preview.reasons.join('，'));
  }
  const original=f.audit();
  f.verifyOriginals();
  assert.equal(daily.maintenanceAvailable,true);
  const prepare='/api/backups/maintenance/prepare';
  const marker=path.join(data,maintenanceName),frozen=path.join(data,freezeName);
  const auth={id,...(custom?{}:scope),adult:false,password};
  const media='/api/downloads/'+taskId+'/episodes/0';
  async function bytes(route,range){
    const headers={Connection:'close',Origin:origin,'X-Auth-Token':token};
    if(range)headers.Range='bytes=0-31';
    const r=await fetch(origin+route,{headers,redirect:'error',signal:AbortSignal.timeout(6000)});
    assert.equal(r.status,range?206:200,route+' '+r.status);
    const body=Buffer.from(await r.arrayBuffer());
    if(range)assert.deepEqual(body,fs.readFileSync(path.join(a.dir,a.episodes[0].file)).subarray(0,32));
    else assert(body[0]===0xff&&body[1]===0xd8&&body.length>100);
  }
  // 本地海报、预览帧以及未授权的播放请求不应造成假忙。
  await request(media,null,401,null);
  await request('/api/media?poster=1',null,400);
  await bytes('/api/offline/poster/'+taskId);await bytes(media+'/preview.jpg');
  await request(prepare,{...auth,password:random()},403);
  const pair=await request(prepare,auth);
  code=pair.code;assert(code&&pair.expires>Date.now());
  const enter='/api/backups/maintenance/enter';
  assert(!fs.existsSync(marker));
  if(action==='busy'){
    await bytes(media,true);
    await request(enter,{id,code,confirm:true},503);
    await request(prepare,auth,503);
    assert(!(await request('/health')).maintenance&&!fs.existsSync(marker)&&!fs.existsSync(frozen));
    child.kill('SIGTERM');await stopped();
    f.verifyOriginals();assert.deepEqual(f.audit(),original);return;
  }
  // 整库恢复不得改变当前登录授权，不能为测试创建额外的会话。
  const originalToken=token;
  if(!whole){
    const other=await request('/api/auth/login',{username:'admin',password});
    assert(other.primary&&other.token!==token);
    await request(enter,{id,code,confirm:true},403,other.token);
  }
  assert(!(await request('/health')).maintenance);
  const entry=await request(enter,{id,code,confirm:true});
  assert.equal(entry.restarting,true);
  await stopped();
  const snapshot=f.audit();assert.deepEqual(snapshot,original);
  assert.equal(fs.lstatSync(marker).mode&0o077,0);
  for(const v of [password,code,originalToken])assert(!fs.readFileSync(marker,'utf8').includes(v));
  f.verifyOriginals();
  await boot(true);
  for(const name of ['maintenance.html','maintenance.css','maintenance.js']){
    const response=await fetch(origin+(name.endsWith('.html')?'/':'/'+name),{redirect:'error',signal:AbortSignal.timeout(5000)});
    assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');
    assert.equal(hash(Buffer.from(await response.arrayBuffer())),hash(fs.readFileSync(path.join(root,'web',name))));
  }
  await request('/api/backups',null,404,originalToken);
  await request('/api/maintenance/status',{},401,null);
  await request('/api/maintenance/status',{},401,originalToken);
  const status=await maintenance('status');
  assert.equal(status.frozen,false);assert.equal(status.point,id);
  assert.deepEqual(status.choices.map(x=>x.id).sort(),[taskId,b.id]);
  const plan=await maintenance('preview',scope);
  assert(!plan.blocked&&plan.missing===1&&plan.videoCount===videos,plan.reasons.join('，'));
  assert.equal(plan.scope,custom?'custom':whole?'library':'season');
  if(whole)assert(plan.changed>=1);else assert.equal(plan.changed,0);
  if(action==='exit'){
    assert((await maintenance('exit',{confirm:true})).restarting);
    await stopped();assert(!fs.existsSync(marker)&&!fs.existsSync(frozen)&&!fs.existsSync(nfo));
    await boot(false);await login();
    assert(!(await idle()).points.some(p=>p.kind==='checkpoint'));
    child.kill('SIGTERM');await stopped();
    f.verifyOriginals();assert.deepEqual(f.audit(),snapshot);return;
  }
  const apply={...scope,revision:plan.revision,expires:plan.expires,confirm:true};
  await maintenance('apply',{...apply,confirm:false},400);
  await maintenance('apply',{...apply,taskId:b.id},custom?400:409);assert(!fs.existsSync(nfo));
  const applied=await maintenance('apply',apply);
  assert(applied.frozen&&applied.phase==='applied'&&applied.id&&applied.checkpoint);
  assert.deepEqual(fs.readFileSync(nfo),initial);f.verifyOriginals();
  const record=read(f.index).tasks.find(t=>t.id===taskId).metadata.find(r=>r.path===nfo);
  assert.equal(record.digest,hash(initial));assert.equal(record.ino,fs.statSync(nfo).ino);
  const tx={id:applied.id};
  await maintenance('exit',{confirm:true},403);
  await maintenance('release',{...tx,verification:hash('invalid'),confirm:true},409);
  let state=applied;
  if(action==='rollback'){
    // 模拟持有待核事务时重启。原站不能提前恢复，旧进程的复核记录不能跨进程放行。
    const previous=await maintenance('review',tx);
    child.kill('SIGKILL');assert.deepEqual(await exited,[null,'SIGKILL']);
    await boot(true);
    const recovered=await maintenance('status');
    assert.equal(recovered.id,tx.id);assert.equal(recovered.phase,'applied');assert(recovered.frozen);
    await maintenance('release',{...tx,verification:previous.verification,confirm:true},409);
    state=await maintenance('rollback',{...tx,confirm:true});
    assert(state.frozen&&state.phase==='reverted'&&!fs.existsSync(nfo));
  }
  const review=await maintenance('review',tx);
  assert(review.frozen&&review.verification&&review.id===applied.id&&review.phase===state.phase&&review.videoCount===videos);
  const result=await maintenance('release',{...tx,verification:review.verification,confirm:true});
  assert.equal(result.restarting,true);await stopped();
  assert(!fs.existsSync(frozen)&&!fs.existsSync(marker));
  assert.equal(read(path.join(data,'downloads','restore-receipts',tx.id+'.json')).phase,state.phase);
  const expected=whole?prior:snapshot;
  f.verifyOriginals();assert.deepEqual(f.audit(whole?0:1),expected);
  await boot(false);await login();
  assert.deepEqual((await request('/api/me/favorites')).items.map(v=>v.id),whole?[]:[b.seriesId]);
  assert.deepEqual((await request('/api/subscriptions')).items.map(v=>v.id).sort(),[a.seriesId,b.seriesId]);
  assert((await idle()).points.some(p=>p.id===applied.checkpoint&&p.kind==='checkpoint'));
  await request('/api/auth/logout',{});
  child.kill('SIGTERM');await stopped();
  assert.equal(fs.existsSync(nfo),action!=='rollback');
  if(action!=='rollback')assert.deepEqual(fs.readFileSync(nfo),initial);
  f.verifyOriginals();assert.deepEqual(f.audit(whole?0:1),expected);
}
for(const [action,caption]of [['release','发布'],['rollback','回滚']])
  test('维护模式 · 同季 NFO 恢复、独立核验和'+caption+'后返回原站，保留两季原片、共享进度和排除',
    {timeout:90000},t=>rehearsal(t,action));
test('维护模式 · 读取海报和预览允许准备，有效播放后阻止新准备与已准备的交接',
  {timeout:90000},t=>rehearsal(t,'busy'));
test('维护模式 · 仅预览后退出，无新增检查点且不恢复文件',
  {timeout:90000},t=>rehearsal(t,'exit'));
test('维护模式 · 整库回到日备时点，核对收藏、订阅、账号、排除和两季原片',
  {timeout:90000},t=>rehearsal(t,'library'));

test('维护模式 · 跳过在线深检，交接后自选收藏和 NFO，核对并返回原站',
  {timeout:90000},t=>rehearsal(t,'custom'));
