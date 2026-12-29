// 无须网络和 FFmpeg。直接调用下载时的发布入口，使用合成索引与普通小文件。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {tmpdir} from 'node:os';
import timers from 'node:timers/promises';
import {syncBuiltinESMExports} from 'node:module';
import {createEpisodeNfo,episodeNfo} from '../episode-nfo.mjs';
import {publicationIdentity} from '../video-link.mjs';

const draft=file=>typeof file==='string'&&/^\.aikan-nfo-[\da-f-]{36}\.tmp$/.test(path.basename(file));
async function sample(t){
  const root=await fs.mkdtemp(path.join(tmpdir(),'nfo-publish-'));
  const identity=await fs.lstat(root,{bigint:true});
  t.after(async()=>{
    t.mock.restoreAll();syncBuiltinESMExports();
    const st=await fs.lstat(root,{bigint:true});
    assert(st.isDirectory()&&identity.ino===st.ino&&identity.dev===st.dev);
    await fs.rm(root,{recursive:true,force:true});
  });
  const seriesDir=path.join(root,'样本'),dir=path.join(seriesDir,'Season 01');
  await fs.mkdir(dir,{recursive:true});
  const library={seriesName:'样本',season:1,seriesDir,seasonFolders:true,standardNames:true,groupId:'fixture'};
  const task={id:'dl-ab-123456',source:'test',seriesId:'100',library,dir,episodes:[]};
  const opts={dataDir:root,downloads:{shelfTasks:()=>[task]},read:()=>({revision:'a'}),excluded:()=>false,
    checking:()=>false,protectedSeason:()=>false};
  const api=createEpisodeNfo(opts);
  const fresh=async number=>{
    const base='样本 - S01E'+String(number).padStart(2,'0'),file=base+'.mp4',name=base+'.nfo';
    const video=path.join(dir,file),target=path.join(dir,name);
    await fs.writeFile(video,'abc',{flag:'wx'});
    const st=await fs.lstat(video);
    const ep={epId:'episode-'+number,file,modified:st.mtimeMs,number,name:'第'+number+'集',status:'done',bytes:st.size,
      nfoPending:'a',nfoIdentity:publicationIdentity(await fs.lstat(video,{bigint:true}))};
    task.episodes.push(ep);
    const expected=episodeNfo({show:'样本',season:1,episode:number,title:ep.name});
    const run=(guard=()=>{})=>api.freshOne([task],task,ep,'a',guard,{...ep,id:ep.epId});
    return {video,target,expected,run};
  };
  return {root,dir,task,fresh,...await fresh(1)};
}
const absent=p=>assert.rejects(fs.lstat(p),{code:'ENOENT'});
test('同盘实测合成分集，无覆盖发布正式 NFO 前字节已完整，读回字节、链接数和原片一致',async t=>{
  const a=await sample(t),rounds=Number(process.env.AIKAN_NFO_ROUNDS||2);
  assert(Number.isSafeInteger(rounds)&&rounds>=1&&rounds<=100);
  let current,seen=0;
  const link=fs.link;
  t.mock.method(fs,'link',async(from,to)=>{
    assert(draft(from));
    assert.equal(path.basename(to),path.basename(current.target));
    await absent(current.target);
    assert.equal(await fs.readFile(from,'utf8'),current.expected);
    await link(from,to);seen++;
  });
  for(let i=1;i<=rounds;i++){
    current=i===1?a:await a.fresh(i);
    try{assert.equal(await current.run(),'created');}
    catch(e){console.log('NFO',i,e.nfoStage||'preflight',e.nfoCause||'unknown');throw e;}
    assert.equal(await fs.readFile(current.video,'utf8'),'abc');
    assert.equal(await fs.readFile(current.target,'utf8'),current.expected);
    assert.equal((await fs.lstat(current.target)).nlink,1);
    assert.equal(await current.run(),'existing');
    assert.equal(seen,i);
  }
  assert.deepEqual((await fs.readdir(a.dir)).filter(draft),[]);
});
for(const stage of ['write','sync'])test('同盘实测临时写入失败不留下空正式文件 '+stage,async t=>{
  const a=await sample(t),open=fs.open;
  t.mock.method(fs,'open',async(p,flags,...other)=>{
    const h=await open(p,flags,...other);
    if((flags&constants.O_EXCL)&&(draft(p)||String(p).endsWith('.nfo'))){
      h[stage==='write'?'writeFile':'sync']=async()=>{throw Object.assign(Error('private'),{code:'EIO'});};
    }
    return h;
  });
  const error=await a.run().catch(e=>e);
  await absent(a.target);
  assert.equal(error.nfoStage,stage);
  assert.equal(error.nfoCause,'EIO');
  assert(!error.message.includes('private'));
  assert.equal(await fs.readFile(a.video,'utf8'),'abc');
});
test('同盘实测正式名被抢占时保留人工文件，不覆盖、不重新打开写入',async t=>{
  const a=await sample(t),link=fs.link;
  t.mock.method(fs,'link',async(from,to)=>{
    await fs.writeFile(a.target,'manual',{flag:'wx'});
    return link(from,to);
  });
  await assert.rejects(a.run(),{code:'PROTECTED',nfoStage:'link',nfoCause:'EEXIST'});
  assert.equal(await fs.readFile(a.target,'utf8'),'manual');
});
test('同盘实测未发布前撤权或原片变更时不生成正式名',async t=>{
  const a=await sample(t),open=fs.open;
  let revoked=false;
  t.mock.method(fs,'open',async(p,mode,...other)=>{
    const h=await open(p,mode,...other);
    if((mode&constants.O_EXCL)&&draft(p)){
      const sync=h.sync.bind(h);
      h.sync=async()=>{await sync();revoked=true;};
    }
    return h;
  });
  await assert.rejects(a.run(claimed=>{if(!claimed&&revoked)throw Object.assign(Error(''),{code:'PROTECTED'});}),{code:'PROTECTED'});
  await absent(a.target);
  const b=await a.fresh(2);
  assert.equal(await b.run(),'created');
});

async function lag(t,mode){
  const a=await sample(t),{open,link,unlink,lstat}=fs,wait={linked:0,released:0};
  let phase='';const seen=[];
  t.mock.method(timers,'setTimeout',async ms=>{if(phase)wait[phase]+=ms;});
  syncBuiltinESMExports();
  function edit(p,st,fn){
    if(!phase||(!draft(p)&&path.basename(p)!==path.basename(a.target)))return st;
    const big=typeof st.nlink==='bigint';
    if(mode==='slow'&&wait[phase]<4200){
      st.nlink=big?(phase==='linked'?1n:2n):(phase==='linked'?1:2);
    }
    if(mode==='stale'&&phase==='linked')st.nlink=big?1n:1;
    if(mode==='ctime'&&big&&fn==='path'&&wait[phase]<4200)st.ctimeNs+=1n;
    if(mode==='ctime'&&big&&!draft(p))st.ctimeNs+=250n;
    if(mode==='third'&&big)st.nlink=3n;
    if(mode==='changed'&&big)st.ino++;
    if(mode==='time'&&big)st.mtimeNs++;
    return st;
  }
  t.mock.method(fs,'open',async(p,...args)=>{
    const h=await open(p,...args),stat=h.stat.bind(h);
    h.stat=async opts=>edit(p,await stat(opts),'fd');
    return h;
  });
  t.mock.method(fs,'lstat',async(p,...args)=>edit(p,await lstat(p,...args),'path'));
  t.mock.method(fs,'link',async(p,q)=>{await link(p,q);phase='linked';seen.push('link');});
  t.mock.method(fs,'unlink',async p=>{
    assert(draft(p));
    await unlink(p);
    phase='released';seen.push('release');
  });
  return {a,wait,seen};
}
for(const mode of ['slow','ctime','stable'])test('新文件仅等待发布和释放时的短暂属性收敛 '+mode,async t=>{
  const {a,wait,seen}=await lag(t,mode);
  assert.equal(await a.run(),'created');
  assert.deepEqual(seen,['link','release']);
  assert.equal(await fs.readFile(a.target,'utf8'),a.expected);
  for(const ms of Object.values(wait))assert(mode==='stable'?ms===0:ms>=4200&&ms<=9000);
});
for(const mode of ['third','changed','time','stale'])test('发布后额外链接或不明身份不触碰任何名字 '+mode,async t=>{
  const {a,seen}=await lag(t,mode);
  await assert.rejects(a.run(),{code:'PROTECTED',nfoStage:'linked'});
  assert.deepEqual(seen,['link']);
  assert.equal(await fs.readFile(a.target,'utf8'),a.expected);
});
test('新建候选被接管时拒绝提交且不清理他人文件',async t=>{
  const a=await sample(t),open=fs.open;
  let occupied;
  t.mock.method(fs,'open',async(p,flags,...rest)=>{
    const h=await open(p,flags,...rest);
    if(draft(p)&&(flags&constants.O_EXCL)){
      const sync=h.sync.bind(h);
      h.sync=async()=>{
        await sync();
        occupied=path.join(a.dir,path.basename(p));
        await fs.rename(occupied,occupied+'.old');
        await fs.writeFile(occupied,'external');
      };
    }
    return h;
  });
  await assert.rejects(a.run(),{code:'PROTECTED'});
  await absent(a.target);
  assert.equal(await fs.readFile(occupied,'utf8'),'external');
  assert.equal(await fs.readFile(occupied+'.old','utf8'),a.expected);
});

test('候选校验后到正式发布前 ctime 再变化时不放行',async t=>{
  const a=await sample(t),{open,lstat}=fs;
  let checked=false,verified=false;
  const alter=(p,s)=>{if(checked&&draft(p)&&typeof s.ctimeNs==='bigint')s.ctimeNs++;return s;};
  t.mock.method(fs,'lstat',async(p,...rest)=>alter(p,await lstat(p,...rest)));
  t.mock.method(fs,'open',async(p,flags,...rest)=>{
    const h=await open(p,flags,...rest);
    if(verified&&p===a.video)checked=true;
    if(draft(p)){
      const stat=h.stat.bind(h),close=h.close.bind(h);
      h.stat=async(...args)=>alter(p,await stat(...args));
      if(!(flags&constants.O_EXCL))h.close=async()=>{await close();verified=true;};
    }
    return h;
  });
  await assert.rejects(a.run(),{code:'PROTECTED',nfoStage:'prelink'});
  await absent(a.target);
});

test('最终复核后临时名被他人接管，保留已发布资料和他人的文件',async t=>{
  const a=await sample(t),{open,link}=fs;
  let samples=0,occupied,linked=false;
  t.mock.method(fs,'link',async(p,q)=>{await link(p,q);linked=true;});
  t.mock.method(fs,'open',async(p,flags,...args)=>{
    const h=await open(p,flags,...args);
    if(draft(p)&&(flags&constants.O_EXCL)){
      const stat=h.stat.bind(h);
      h.stat=async(...rest)=>{
        const st=await stat(...rest);
        if(linked&&++samples===2){
          occupied=path.join(a.dir,path.basename(p));
          await fs.rename(occupied,occupied+'.parked');
          await fs.writeFile(occupied,'manual');
        }
        return st;
      };
    }
    return h;
  });
  await assert.rejects(a.run(),{code:'PROTECTED',nfoStage:'release'});
  assert.equal(await fs.readFile(a.target,'utf8'),a.expected);
  assert.equal(await fs.readFile(occupied,'utf8'),'manual');
});
