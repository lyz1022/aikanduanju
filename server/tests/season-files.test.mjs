import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {finishSeasonRemoval} from '../season-remove.mjs';
import {digest} from '../archive-replace.mjs';
import {detachedGroup,episodeFile,seasonDir} from '../library.mjs';
import {nfo} from '../library-metadata.mjs';
import {episodeNfo} from '../episode-nfo.mjs';
import {writeSeasonArchive,versionedArchiveMarker,versionedArchiveName} from '../season-archive.mjs';
import {inspectSeasonFiles,verifySeasonFile} from '../season-files.mjs';

async function fixture(t,{empty=false,flat=false,legacy=false}={}){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'aikan-season-files-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const seriesDir=path.join(root,'shorts','合成样本');
  const lib={root:path.dirname(seriesDir),groupId:'a'.repeat(32),seriesName:'合成样本',seriesDir,
    season:3,standardNames:true,seasonFolders:!flat};
  const dir=seasonDir(lib);
  await fs.mkdir(dir,{recursive:true});
  const registration=async(file,content)=>{
    await fs.writeFile(file,content);
    const {size,mtimeMs,dev,ino}=await fs.stat(file);
    return {path:file,bytes:size,modified:mtimeMs,dev,ino,digest:digest(content)};
  };
  const filename=episodeFile(lib,1,'','unused');
  const ep={number:1,index:0,epId:'33:1',name:'第1集',status:'done',file:empty?'':filename,bytes:5,modified:1};
  const video=path.join(dir,filename);
  if(!empty)ep.modified=(await registration(video,'video')).modified;
  const data={desc:'树木 & 雨水',tags:['标签'],actors:['人物']};
  const task={id:'dl-test-000003',source:'huangtao',seriesId:'33',dir,library:lib,
    title:'合成样本第三季',status:'done',metadata:[],libraryData:data,episodes:[ep]};
  const group=path.join(seriesDir,'season03-poster.jpg');
  const posters=[group,...flat?[]:[path.join(dir,'poster.jpg'),path.join(dir,'season03-poster.jpg')]];
  for(const file of posters){
    const r=await registration(file,Buffer.from([255,216,255,221,255,217]));
    task.metadata.push(legacy?{path:file,bytes:r.bytes,modified:r.modified}:r);
  }
  const season=path.join(dir,'season.nfo');
  if(!flat){
    const r=await registration(season,nfo({...data,title:task.title},lib.seriesName,3));
    delete r.dev;delete r.ino;
    task.metadata.push(r);
  }
  for(const name of ['tvshow.nfo','poster.jpg','fanart.jpg','season02-poster.jpg'])
    task.metadata.push(await registration(path.join(seriesDir,name),'系列保留'));
  const episode=video.replace(/\.mp4$/,'.nfo');
  await registration(episode,episodeNfo({show:lib.seriesName,season:3,episode:1,title:ep.name,
    plot:data.desc,actors:data.actors,tags:data.tags}));
  await writeSeasonArchive({root,owners:[task],detail:{source:task.source,id:task.seriesId,finished:true,
    subscriptionComplete:true,totalEpisodes:1,episodes:[{id:ep.epId,name:ep.name}]},refs:{},excluded:()=>empty});
  const other={...task,id:'dl-test-000001',source:'huangguo',seriesId:'11',episodes:[],metadata:[],
    archiveRecord:undefined,library:{...lib,season:1}};
  other.dir=seasonDir(other.library);
  if(empty){
    lib.detachedFrom=lib.groupId;
    lib.groupId=detachedGroup(task.source,task.seriesId,lib.detachedFrom);
  }
  const inspect=()=>inspectSeasonFiles({root,tasks:[task],allTasks:[other,task]});
  return {inspect,root,task,lib,ep,other,dir,video,group,posters,episode,season,archive:task.archiveRecord.path,registration};
}
const paths=plan=>plan.files.map(r=>r.file).sort();

for(const empty of [false,true])test('只认本季已登记附件和按原始分集精确生成的旁挂资料 '+(empty?'清空并解除关联':'有视频'),async t=>{
  const f=await fixture(t,{empty,legacy:empty});
  const before=structuredClone(f.task),plan=await f.inspect();
  assert.deepEqual(paths(plan),[...f.posters,f.season,f.episode,f.archive].sort());
  assert.equal(plan.preserved,0);
  assert.deepEqual(plan.folders.map(r=>r.dir),[f.dir]);
  assert.deepEqual(plan,await f.inspect());
  for(const row of plan.files){
    assert.equal(await verifySeasonFile(f.root,row),true);
    assert.equal(digest(await fs.readFile(row.file)),row.digest);
    assert.equal((await fs.stat(row.file)).size,row.bytes);
    assert.equal(typeof row.stamp,'string');assert.equal(typeof row.dirId,'string');
  }
  assert.deepEqual(f.task,before);
});

test('扁平目录仅核验目标季资料，保留整剧共用图和其他季，不将系列目录列为可清空',async t=>{
  const f=await fixture(t,{flat:true});
  assert.deepEqual(paths(await f.inspect()),[f.group,f.archive,f.episode].sort());
  assert.deepEqual((await f.inspect()).folders,[]);
});

test('旧海报不能仅凭同名、大小和时间认领，必须由同季副本印证',async t=>{
  const f=await fixture(t,{legacy:true});
  const alt=await f.registration(f.posters[2],Buffer.from([255,216,255,222,255,217]));
  f.task.metadata.find(m=>m.path===alt.path).modified=alt.modified;
  const result=await f.inspect();
  assert(!result.files.some(r=>f.posters.includes(r.file)));
  assert.equal(result.preserved,3);
  assert.deepEqual(result.folders,[]);
});

test('人工文件、独立放置的旧资料、手工改动和硬链接一律保留，不清除目录',async t=>{
  const f=await fixture(t);
  await fs.writeFile(path.join(f.dir,'保留.txt'),'说明');
  await fs.writeFile(path.join(f.dir,'旧季.nfo'),'保留');
  await fs.writeFile(f.episode,(await fs.readFile(f.episode,'utf8')).replace('人物','角色'));
  await fs.link(f.season,path.join(f.root,'外部'));
  await fs.unlink(f.posters[1]);await fs.symlink(f.episode,f.posters[1]);
  f.task.metadata.find(m=>m.path===f.posters[2]).origin='manual';
  const plan=await f.inspect();
  assert.deepEqual(paths(plan),[f.archive,f.group].sort());assert.equal(plan.preserved,6);
  assert.deepEqual(plan.folders,[]);
});

test('其他任务也认领的路径与锁定海报不属于本季独占清单',async t=>{
  const f=await fixture(t);
  f.other.metadata=[f.task.metadata.find(m=>m.path===f.group)];
  assert(!paths(await f.inspect()).includes(f.group));
  f.task.editor={season:{poster:{locked:true}}};
  assert.deepEqual(paths(await f.inspect()),[f.archive,f.episode,f.season].sort());
});

test('归属和目录必须唯一，禁止同季冲突、越界和伪造的解除关联',async t=>{
  const f=await fixture(t,{empty:true});
  f.other.dir=f.dir;
  await assert.rejects(f.inspect);
  f.other.dir=seasonDir(f.other.library);
  f.lib.detachedFrom='其他系列';
  await assert.rejects(f.inspect);
  f.lib.seriesDir=f.root;
  await assert.rejects(f.inspect);
});

test('档案或分集身份有冲突时保留同名旁挂资料，不按位置推测',async t=>{
  const f=await fixture(t,{empty:true});
  f.ep.epId='另一个身份';
  assert(!paths(await f.inspect()).includes(f.episode));
  f.ep.epId='33:1';
  f.task.archiveList.rows[0].number=2;
  assert(!paths(await f.inspect()).includes(f.episode));
  f.task.archiveList.rows[0].number=1;
  await fs.appendFile(f.archive,' ');
  const plan=await f.inspect();
  assert(!paths(plan).includes(f.episode));assert(!paths(plan).includes(f.archive));
});

test('预览后原始内容、链接数或父目录有变化均拒绝复核',async t=>{
  const f=await fixture(t);
  const plan=await f.inspect();
  const item=file=>plan.files.find(r=>r.file===file);
  await fs.link(f.episode,path.join(f.root,'额外'));
  await assert.rejects(verifySeasonFile(f.root,item(f.episode)),{code:'PROTECTED'});
  await fs.writeFile(f.season,'修改');
  await assert.rejects(verifySeasonFile(f.root,item(f.season)),{code:'PROTECTED'});
  const old=f.dir+'-old';
  await fs.rename(f.dir,old);await fs.mkdir(f.dir);
  await fs.rename(path.join(old,'poster.jpg'),f.posters[1]);
  await assert.rejects(verifySeasonFile(f.root,item(f.posters[1])),{code:'PROTECTED'});
  await assert.rejects(verifySeasonFile(f.root,{...item(f.group),digest:'0'.repeat(64)}),{code:'PROTECTED'});
});

test('迁移版档案、提交凭据、未知旧档均保留，仍可核验独立海报',async t=>{
  const f=await fixture(t);f.task.source='hongguo';
  const txn='fefe1111-2222-3333-4444-555555555555';
  const name=path.join(f.dir,versionedArchiveName(3,txn));
  const doc=JSON.parse(await fs.readFile(f.archive,'utf8'));
  const data=JSON.stringify({...doc,source:f.task.source});
  Object.assign(f.task.archiveRecord,await f.registration(name,data),{migrationTxn:txn});
  await fs.writeFile(name+'.committed',versionedArchiveMarker(f.task.seriesId,3,txn));
  const plan=await f.inspect();
  assert(!paths(plan).some(p=>p.includes('.json')));
  assert(paths(plan).includes(f.group));assert(plan.preserved>=3);
  assert.deepEqual(plan.folders,[]);
});

test('扁平目录的他季原片名也占用同名 NFO，不授权清除',async t=>{
  const f=await fixture(t,{flat:true});
  f.other.episodes=[{epId:'another',status:'done',file:f.ep.file}];
  assert(!paths(await f.inspect()).includes(f.episode));
});

test('分集标签和本季已登记集号冲突时不采纳旁挂资料',async t=>{
  const f=await fixture(t,{empty:true});
  f.task.archiveList.rows[0].name='第2集';
  assert(!paths(await f.inspect()).includes(f.episode));
});

for(const mode of ['settled','swapped','extra-link'])test('暂存跨目录移动后只允许同一文件的 ctime 单向收敛 '+mode,async t=>{
  const f=await fixture(t,{empty:true,legacy:true}),plan=await f.inspect();
  const original=plan.files[0],data=await fs.readFile(original.file);
  const {rename,lstat,link}=fs;
  let stage,shifted=false,saves=0;
  t.after(()=>Object.assign(fs,{rename,lstat,link}));
  fs.link=async(from,to)=>{
    await link(from,to);
    if(from===original.file&&mode==='settled')stage=to;
  };
  fs.rename=async(from,to)=>{
    if(from===original.file)await new Promise(resolve=>setTimeout(resolve,15));
    await rename(from,to);
    if(from!==original.file||mode==='settled')return;
    stage=to;
    if(mode==='swapped'){
      await rename(to,to+'.original');
      await fs.writeFile(to,data);
    }else if(mode==='extra-link')await fs.link(to,to+'.other');
  };
  fs.lstat=async(file,options)=>{
    const st=await lstat(file,options);
    // 暂存链接建立后，路径第一次读取仍然给出了原来的 ctime。
    if(mode==='settled'&&file===stage&&options?.bigint&&!shifted){
      shifted=true;
      st.ctimeNs=BigInt(original.stamp.split(':')[4]);
    }
    return st;
  };
  const act=()=>finishSeasonRemoval(f.root,plan,{tasks:[f.task],save:async()=>saves++},()=>{});
  if(mode==='settled'){
    assert.equal(await act(),1);
    assert.equal(shifted,true);assert.equal(saves,1);
    assert.equal((await fs.readdir(f.lib.seriesDir)).some(x=>x.startsWith('.aikan-season-remove-')),false);
  }else{
    await assert.rejects(act(),{code:'PROTECTED'});
    assert.equal(saves,0);
    assert.deepEqual(await fs.readFile(stage),data);
    assert.deepEqual(await fs.readFile(stage+(mode==='swapped'?'.original':'.other')),data);
  }
});

test('整季清理先排他保留原件，暂存双方经实际读回核实后才撤下原路径',async t=>{
  const f=await fixture(t,{empty:true,legacy:true}),plan=await f.inspect();
  const {link,rename,lstat,open}=fs,first=plan.files[0].file;
  let stage,checked=false,stale=0;
  t.after(()=>Object.assign(fs,{link,rename,lstat,open}));
  fs.link=async(from,to)=>{
    await link(from,to);
    if(from===first)stage=to;
  };
  fs.lstat=async(p,opt)=>{
    const s=await lstat(p,opt);
    if(stage&&p===first&&opt?.bigint&&!checked){s.nlink=1n;stale++;}
    return s;
  };
  fs.open=async(p,...args)=>{
    const h=await open(p,...args);
    if(stage&&p===first){
      const read=h.read.bind(h);
      h.read=async(...a)=>{const res=await read(...a);if(res.bytesRead===plan.files[0].bytes)checked=true;return res;};
    }
    return h;
  };
  fs.rename=async(from,to)=>{
    if(from===first){
      assert.ok(stage&&checked&&stale>0);
      assert.equal((await lstat(stage,{bigint:true})).ino,(await lstat(from,{bigint:true})).ino);
    }
    return rename(from,to);
  };
  assert.equal(await finishSeasonRemoval(f.root,plan,{tasks:[f.task],save:async()=>{}},()=>{}),1);
  assert(checked);
});

test('整季回滚同时验证新旧路径，暂存路径链接数仍为 1 时实际读取并核实后恢复',async t=>{
  const f=await fixture(t,{empty:true,legacy:true}),plan=await f.inspect();
  const {link,lstat}=fs;
  let reverting=false,staged,lag=0;
  t.after(()=>Object.assign(fs,{link,lstat}));
  fs.link=async(from,to)=>{
    await link(from,to);
    if(reverting)staged=from;
  };
  fs.lstat=async(file,opt)=>{
    const s=await lstat(file,opt);
    if(reverting&&file===staged&&opt?.bigint&&s.nlink===2n&&lag<2){
      s.nlink=1n;lag++;
    }
    return s;
  };
  await assert.rejects(finishSeasonRemoval(f.root,plan,{tasks:[f.task],save:async()=>{
    reverting=true;throw Error('原始保存错误');
  }},()=>{}),/原始保存错误/);
  assert.equal(lag,2);
  for(const row of plan.files){
    assert.equal(digest(await fs.readFile(row.file)),row.digest);
    assert.equal((await lstat(row.file)).nlink,1);
  }
  for(const dir of [f.lib.seriesDir,f.dir])assert(!(await fs.readdir(dir)).some(x=>x.startsWith('.aikan-season-remove-')));
});

test('暂存完成后再次出现 ctime 变化，提交后的清理也不得删除未经核实的对象',async t=>{
  const f=await fixture(t,{empty:true}),plan=await f.inspect();
  const {lstat}=fs;
  let committed=false,changed;
  t.after(()=>Object.assign(fs,{lstat}));
  fs.lstat=async(file,opt)=>{
    const s=await lstat(file,opt);
    if(committed&&opt?.bigint&&s.isFile()&&file.includes('.aikan-season-remove-')){
      changed=file;s.ctimeNs+=1000000000n;
    }
    return s;
  };
  await assert.rejects(finishSeasonRemoval(f.root,plan,{tasks:[f.task],save:async()=>{committed=true;}},()=>{}),{code:'PROTECTED'});
  assert.equal(digest(await fs.readFile(changed)),plan.files[0].digest);
});

test('暂存链接复核失败时原档仍在，不提交也不动其余附件',async t=>{
  const f=await fixture(t,{empty:true}),plan=await f.inspect(),row=plan.files[0];
  const {link}=fs;
  let extra,saved=0;
  t.after(()=>Object.assign(fs,{link}));
  fs.link=async(from,to)=>{
    await link(from,to);
    if(from===row.file){
      extra=to+'.extra';await link(to,extra);
    }
  };
  await assert.rejects(finishSeasonRemoval(f.root,plan,{tasks:[f.task],save:async()=>saved++},()=>{}),{code:'PROTECTED'});
  assert.equal(saved,0);assert.equal(digest(await fs.readFile(extra)),row.digest);
  for(const x of plan.files)assert.equal(digest(await fs.readFile(x.file)),x.digest);
});


test('保留原件的句柄需要实际读回才能看到链接数变更',async t=>{
  const f=await fixture(t,{empty:true}),plan=await f.inspect();
  const {open,link}=fs,first=plan.files[0].file;
  let last,pin,refreshed=false;
  t.after(()=>Object.assign(fs,{open,link}));
  fs.open=async(p,...a)=>{
    const h=await open(p,...a);
    if(p===first){
      last=h;
      const read=h.read.bind(h),stat=h.stat.bind(h);
      h.read=async(...args)=>{const n=await read(...args);if(h===pin&&n.bytesRead)refreshed=true;return n;};
      h.stat=async(...args)=>{const s=await stat(...args);if(h===pin&&!refreshed)s.nlink=1n;return s;};
    }
    return h;
  };
  fs.link=async(from,to)=>{await link(from,to);if(from===first)pin=last;};
  assert.equal(await finishSeasonRemoval(f.root,plan,{tasks:[f.task],save:async()=>{}},()=>{}),1);
  assert(refreshed);
});

test('原名撤下后复核抛错，仍能还原原件且保留首个错误',async t=>{
  const f=await fixture(t,{empty:true}),plan=await f.inspect(),row=plan.files[0];
  const {unlink,lstat}=fs;
  let gone=false,thrown=false;
  t.after(()=>Object.assign(fs,{unlink,lstat}));
  fs.unlink=async p=>{
    await unlink(p);
    if(p.includes('.aikan-retire-'))gone=true;
  };
  fs.lstat=async(p,opt)=>{
    if(gone&&!thrown&&p.includes('.aikan-season-remove-')){
      thrown=true;throw Object.assign(Error('模拟临时读取失败'),{code:'EIO'});
    }
    return lstat(p,opt);
  };
  await assert.rejects(finishSeasonRemoval(f.root,plan,{tasks:[f.task],save:async()=>assert.fail()},()=>{}),{code:'EIO'});
  assert(thrown);assert.equal(digest(await fs.readFile(row.file)),row.digest);
  assert.equal((await lstat(row.file)).nlink,1);
  for(const dir of [f.lib.seriesDir,f.dir])assert(!(await fs.readdir(dir)).some(x=>x.startsWith('.aikan-season-remove-')));
});

test('刚发布的季档案读后链接数从 2 收敛到 1，重新独立核实档案和分集资料',async t=>{
  const f=await fixture(t,{empty:true}),{open}=fs;
  let observed=false;
  t.after(()=>Object.assign(fs,{open}));
  fs.open=async(p,...a)=>{
    const h=await open(p,...a);
    if(p===f.archive&&!observed){
      const stat=h.stat.bind(h);
      h.stat=async opt=>{const s=await stat(opt);if(!opt?.bigint&&!observed){observed=true;s.nlink=2;}return s;};
    }
    return h;
  };
  const plan=await f.inspect();
  assert(observed);assert.equal(plan.files.length,6);assert.equal(plan.preserved,0);
});

test('新建空目录收到老文件的链接后路径和句柄同时改号，整季资料仍在原父目录核验',async t=>{
  const f=await fixture(t,{empty:true,legacy:true}),plan=await f.inspect();
  const {lstat,open,link}=fs;
  const fresh=new Set(),approved=new Set(plan.files.map(row=>row.file));
  const links=[];
  t.after(()=>Object.assign(fs,{lstat,open,link}));
  const wrap=(p,s)=>{if(fresh.has(p)&&s.isDirectory()&&typeof s.ino==='bigint')s.ino+=13n;return s;};
  fs.link=async(from,to)=>{
    await link(from,to);
    if(!approved.has(from))return;
    links.push([from,to]);
    if(path.dirname(from)!==path.dirname(to))fresh.add(path.dirname(to));
  };
  fs.lstat=async(p,...args)=>wrap(p,await lstat(p,...args));
  fs.open=async(p,...args)=>{
    const h=await open(p,...args),stat=h.stat.bind(h);
    h.stat=async(...opts)=>wrap(p,await stat(...opts));
    return h;
  };
  let saved=0;
  assert.equal(await finishSeasonRemoval(f.root,plan,{tasks:[f.task],save:async()=>saved++},()=>{}),1);
  assert.equal(saved,1);assert.equal(links.length,6);
  for(const [src,dst]of links){
    assert.equal(path.dirname(src),path.dirname(dst));
    assert.match(path.basename(dst),/^\.aikan-season-remove-[a-f0-9-]{36}$/);
  }
  assert.equal((await fs.readdir(f.lib.seriesDir)).some(n=>n.startsWith('.aikan-')),false);
});

test('真实的原季目录编号变化不能作为暂存目录误报跳过',async t=>{
  const f=await fixture(t,{empty:true}),plan=await f.inspect(),row=plan.files[0];
  const {link,lstat}=fs;
  let staged,saved=0;
  t.after(()=>Object.assign(fs,{link,lstat}));
  fs.link=async(from,to)=>{await link(from,to);if(from===row.file)staged=to;};
  fs.lstat=async(p,opt)=>{
    const st=await lstat(p,opt);
    if(staged&&p===f.dir&&opt?.bigint)st.ino+=1n;
    return st;
  };
  await assert.rejects(finishSeasonRemoval(f.root,plan,{tasks:[f.task],save:async()=>saved++},()=>{}),{code:'PROTECTED'});
  assert.equal(saved,0);
  assert.equal(digest(await fs.readFile(row.file)),row.digest);
  assert.equal(digest(await fs.readFile(staged)),row.digest);
});

for(const change of ['mode','bytes'])test('最后一次隔离后复核权限与摘要，异常保留唯一原件 '+change,async t=>{
  const f=await fixture(t,{empty:true}),plan=await f.inspect(),row=plan.files[0];
  const {rename,open}=fs;
  let held,committed=false;
  t.after(()=>Object.assign(fs,{rename,open}));
  fs.rename=async(from,to)=>{
    await rename(from,to);
    if(committed&&!held&&from.includes('.aikan-season-remove-')){
      held=to;
      if(change==='mode')await fs.chmod(to,0o400);
    }
  };
  fs.open=async(p,...args)=>{
    const h=await open(p,...args);
    if(p===held&&change==='bytes'){
      const read=h.read.bind(h);
      h.read=async(...a)=>{const r=await read(...a);a[0][0]^=1;return r;};
    }
    return h;
  };
  await assert.rejects(finishSeasonRemoval(f.root,plan,{tasks:[f.task],save:async()=>{committed=true;}},()=>{}),{code:'PROTECTED'});
  assert(held&&committed);assert.equal(digest(await fs.readFile(held)),row.digest);
  assert.equal((await fs.lstat(held)).nlink,1);
});
