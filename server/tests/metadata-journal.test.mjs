import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {writeSeasonArchive} from '../season-archive.mjs';
import {recoverMetadataJournal,hasMetadataJournal} from '../metadata-journal.mjs';

const seed=async(t,replace)=>{
  const root=await fs.mkdtemp(path.join(tmpdir(),'meta-exit-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const base=path.join(root,'downloads'),seriesDir=path.join(base,'series'),dir=path.join(seriesDir,'Season 01');
  await fs.mkdir(dir,{recursive:true});
  const task={id:'dl-ab-123456',source:'test',seriesId:'1',dir,title:'测试',episodes:[{epId:'a',number:1,status:'done',file:'one.mp4',bytes:3}],
    library:{season:1,seriesName:'测试',seriesDir,root:base},libraryData:{desc:'原始'}};
  await fs.writeFile(path.join(dir,'one.mp4'),'abc');
  const index=path.join(base,'tasks.json'),file=path.join(dir,'aikanduanju-season-01.json');
  if(replace)await writeSeasonArchive({root,owners:[task]});
  await fs.writeFile(index,JSON.stringify({tasks:[task]}));
  return {root,file,index};
};
const crash=(root,stage)=>{
  const cmd=`
    import fs from 'node:fs/promises';
    import {recoverMetadataJournal} from '${new URL('../metadata-journal.mjs',import.meta.url)}';
    import {writeSeasonArchive} from '${new URL('../season-archive.mjs',import.meta.url)}';
    const [root,stage]=process.argv.slice(1),index=root+'/downloads/tasks.json';
    const {tasks}=JSON.parse(await fs.readFile(index));
    await recoverMetadataJournal(root,tasks);
    tasks[0].libraryData.desc='新说明';
    await writeSeasonArchive({root,owners:tasks,save:async()=>{
      if(stage==='after'){
        await fs.writeFile(index+'.tmp',JSON.stringify({tasks}));
        await fs.rename(index+'.tmp',index);
      }
      process.kill(process.pid,'SIGKILL');
    }});
  `;
  const result=spawnSync(process.execPath,['--input-type=module','-e',cmd,root,stage],{encoding:'utf8',timeout:10000});
  assert.equal(result.signal,'SIGKILL',result.stderr);
};
for(const replace of [false,true])for(const stage of ['before','after'])test('JSON 中断 '+(replace?'替换':'首建')+' '+stage,async t=>{
  const {root,file,index}=await seed(t,replace);
  crash(root,stage);
  const {tasks}=JSON.parse(await fs.readFile(index));
  assert.equal(await hasMetadataJournal(root),true);
  for(let i=0;i<2;i++){
    await recoverMetadataJournal(root,tasks);
    if(stage==='before'&&!replace)await assert.rejects(fs.stat(file),{code:'ENOENT'});
    else assert.equal(JSON.parse(await fs.readFile(file)).desc,stage==='before'?'原始':'新说明');
    assert.equal(await hasMetadataJournal(root),false);
  }
});
test('未知文件和同名软链均不改写，保留凭据',async t=>{
  const {root,file,index}=await seed(t,true);
  crash(root,'before');
  const {tasks}=JSON.parse(await fs.readFile(index));
  await fs.rename(file,file+'.saved');
  await fs.writeFile(file,'人工内容');
  await assert.rejects(recoverMetadataJournal(root,tasks),{code:'PROTECTED'});
  assert.equal(await fs.readFile(file,'utf8'),'人工内容');
  await fs.rename(file,file+'.other');
  await fs.symlink(file+'.saved',file);
  await assert.rejects(recoverMetadataJournal(root,tasks),{code:'PROTECTED'});
  assert.ok((await fs.lstat(file)).isSymbolicLink());
  assert.ok(await hasMetadataJournal(root));
});

for(const replace of [false,true])for(const stage of ['before','after'])test('NFO 中断 '+(replace?'追加':'首建')+' '+stage,async t=>{
  const {root,index}=await seed(t,false);
  const {tasks}=JSON.parse(await fs.readFile(index)),task=tasks[0];
  const file=path.join(task.dir,'season.nfo');
  const initial='<?xml version="1.0" encoding="UTF-8"?>\n<season>\n  <title>测试</title>\n</season>\n';
  if(replace){
    await fs.writeFile(file,initial);
    const st=await fs.stat(file);
    task.metadata=[{path:file,bytes:st.size,modified:st.mtimeMs}];
    await fs.writeFile(index,JSON.stringify({tasks}));
  }
  const cmd=`
    import fs from 'node:fs/promises';
    import {recoverMetadataJournal} from '${new URL('../metadata-journal.mjs',import.meta.url)}';
    import {writeLibraryMetadata} from '${new URL('../library-metadata.mjs',import.meta.url)}';
    const [root,stage]=process.argv.slice(1),index=root+'/downloads/tasks.json';
    const {tasks}=JSON.parse(await fs.readFile(index));
    const task=tasks[0],recorded=[];
    await recoverMetadataJournal(root,tasks);
    await writeLibraryMetadata({journalRoot:root,rootDir:task.library.root,seriesDir:task.library.seriesDir,
      seasonDir:task.dir,season:1,seriesName:'测试',detail:{title:'测试',year:2026},owned:task.metadata,
      settings:{poster:false,fanart:false},artwork:{record:(file,r)=>recorded.push(r)}});
    if(recorded.length!==2)throw Error('missing NFO');
    task.metadata=recorded;
    if(stage==='after'){
      await fs.writeFile(index+'.tmp',JSON.stringify({tasks}));
      await fs.rename(index+'.tmp',index);
    }
    process.kill(process.pid,'SIGKILL');
  `;
  const result=spawnSync(process.execPath,['--input-type=module','-e',cmd,root,stage],{encoding:'utf8',timeout:10000});
  assert.equal(result.signal,'SIGKILL',result.stderr);
  assert.ok(await hasMetadataJournal(root));
  for(let i=0;i<2;i++){
    await recoverMetadataJournal(root,JSON.parse(await fs.readFile(index)).tasks);
    if(stage==='before'&&!replace)await assert.rejects(fs.stat(file),{code:'ENOENT'});
    else if(stage==='before')assert.equal(await fs.readFile(file,'utf8'),initial);
    else assert.match(await fs.readFile(file,'utf8'),/<year>2026<\/year>/);
    assert.equal(await hasMetadataJournal(root),false);
  }
});

test('索引更名后抛出不确定错误，不恢复旧文件，重读实际索引收尾',async t=>{
  const {root,file,index}=await seed(t,true);
  const {tasks}=JSON.parse(await fs.readFile(index));
  await recoverMetadataJournal(root,tasks);
  tasks[0].libraryData.desc='已提交';
  await assert.rejects(writeSeasonArchive({root,owners:tasks,save:async()=>{
    await fs.writeFile(index+'.tmp',JSON.stringify({tasks}));
    await fs.rename(index+'.tmp',index);
    throw Object.assign(new Error('index uncertain'),{indexUncertain:true});
  }}),{indexUncertain:true});
  assert.ok(await hasMetadataJournal(root));
  assert.equal(JSON.parse(await fs.readFile(file)).desc,'已提交');
  await recoverMetadataJournal(root,JSON.parse(await fs.readFile(index)).tasks);
  assert.equal(await hasMetadataJournal(root),false);
  assert.equal(JSON.parse(await fs.readFile(file)).desc,'已提交');
});

test('NFO 收尾只接受已持久化的相应登记，其他季快照不提前释放',async t=>{
  const {root,index}=await seed(t,false);
  const {tasks}=JSON.parse(await fs.readFile(index));
  const {writeLibraryMetadata}=await import('../library-metadata.mjs');
  const {finishMetadataJournal}=await import('../metadata-journal.mjs');
  await recoverMetadataJournal(root,tasks);
  const task=tasks[0],records=[];
  await writeLibraryMetadata({journalRoot:root,rootDir:task.library.root,seriesDir:task.library.seriesDir,
    seasonDir:task.dir,season:1,seriesName:'测试',detail:{title:'测试',year:2026},owned:[],
    settings:{poster:false,fanart:false},artwork:{record:(file,r)=>records.push(r)}});
  assert.equal(records.length,2);
  await finishMetadataJournal(root,await fs.readFile(index,'utf8'));
  assert.ok(await hasMetadataJournal(root));
  task.metadata=records;
  await fs.writeFile(index,JSON.stringify({tasks}));
  await finishMetadataJournal(root,await fs.readFile(index,'utf8'));
  assert.equal(await hasMetadataJournal(root),false);
  await recoverMetadataJournal(root,tasks);
  assert.equal(await hasMetadataJournal(root),false);
});

test('索引丢失对应季或内容证据矛盾时保留凭据与全部候选',async t=>{
  const {root,file,index}=await seed(t,true);
  crash(root,'before');
  const original=await fs.readFile(file);
  const {tasks}=JSON.parse(await fs.readFile(index));
  await assert.rejects(recoverMetadataJournal(root,[]),{code:'PROTECTED'});
  tasks[0].archiveRecord.digest='0'.repeat(64);
  await assert.rejects(recoverMetadataJournal(root,tasks),{code:'PROTECTED'});
  assert.deepEqual(await fs.readFile(file),original);
  assert.ok(await hasMetadataJournal(root));
});

test('JSON 已发布而 NFO 尚未切换时硬退出，按原索引同时回退且可再次启动',async t=>{
  const {root,file,index}=await seed(t,true);
  const {tasks}=JSON.parse(await fs.readFile(index));
  const season=path.join(tasks[0].dir,'season.nfo');
  await fs.writeFile(season,'<season><title>原始</title></season>');
  const st=await fs.stat(season);
  tasks[0].metadata=[{path:season,bytes:st.size,modified:st.mtimeMs}];
  await fs.writeFile(index,JSON.stringify({tasks}));
  const originals=await Promise.all([file,season].map(p=>fs.readFile(p)));
  const cmd=`
    import fs from 'node:fs/promises';
    import {recoverMetadataJournal} from '${new URL('../metadata-journal.mjs',import.meta.url)}';
    import {registeredFile} from '${new URL('../archive-replace.mjs',import.meta.url)}';
    import {writeSeasonArchive} from '${new URL('../season-archive.mjs',import.meta.url)}';
    const root=process.argv[1];
    const {tasks}=JSON.parse(await fs.readFile(root+'/downloads/tasks.json'));
    await recoverMetadataJournal(root,tasks);
    const nfo=await registeredFile(root,tasks[0].metadata[0]);
    tasks[0].libraryData.desc='新说明';
    const rename=fs.rename;
    fs.rename=async(a,b)=>{
      if(b===nfo.file)process.kill(process.pid,'SIGKILL');
      return rename(a,b);
    };
    await writeSeasonArchive({root,owners:tasks,save:async()=>{},nfoFiles:[{...nfo,next:Buffer.from('<season><title>新说明</title></season>')}]});
  `;
  const result=spawnSync(process.execPath,['--input-type=module','-e',cmd,root],{encoding:'utf8',timeout:10000});
  assert.equal(result.signal,'SIGKILL',result.stderr);
  assert.notDeepEqual(await fs.readFile(file),originals[0]);
  assert.deepEqual(await fs.readFile(season),originals[1]);
  for(let i=0;i<2;i++){
    await recoverMetadataJournal(root,tasks);
    assert.deepEqual(await Promise.all([file,season].map(p=>fs.readFile(p))),originals);
    assert.equal(await hasMetadataJournal(root),false);
  }
});

for(const scenario of ['lag','stale','alien'])test('受管 JSON 硬链接发布后独立复核 '+scenario,async t=>{
  const {root,file,index}=await seed(t,true);
  const {tasks}=JSON.parse(await fs.readFile(index));
  await recoverMetadataJournal(root,tasks);
  const original=await fs.readFile(file);
  const stat=await fs.lstat(file,{bigint:true});
  const lstat=fs.lstat,link=fs.link;
  let backup,stale=0;
  t.mock.method(fs,'link',async(a,b)=>{
    await link(a,b);
    if(a===file&&b.endsWith('.old'))backup=b;
  });
  t.mock.method(fs,'lstat',async (f,options)=>{
    const result=await lstat(f,options);
    if(!backup||!options?.bigint||f!==backup&&f!==file)return result;
    if(scenario==='alien'&&!stale++){
      result.ino+=1n;
    }else if(scenario==='stale'||scenario==='lag'&&stale++<3){
      result.nlink=stat.nlink;
      result.ctimeNs=stat.ctimeNs-100n;
    }
    return result;
  });
  tasks[0].libraryData.desc='新资料';
  let commits=0;
  const run=()=>writeSeasonArchive({root,owners:tasks,save:async()=>{
    commits++;
    await fs.writeFile(index,JSON.stringify({tasks}));
  }});
  if(scenario==='lag'){
    await run();
    assert.equal(commits,1);
    assert.equal(JSON.parse(await fs.readFile(file)).desc,'新资料');
    assert.equal(await hasMetadataJournal(root),false);
    assert(stale>=3);
  }else{
    await assert.rejects(run,{indexUncertain:true});
    assert.equal(commits,0);
    assert.deepEqual(await fs.readFile(file),original);
    assert.equal(await hasMetadataJournal(root),true);
    assert.deepEqual(await fs.readFile(backup),original);
    t.mock.restoreAll();
    await recoverMetadataJournal(root,JSON.parse(await fs.readFile(index)).tasks);
    assert.equal(await hasMetadataJournal(root),false);
    assert.deepEqual(await fs.readFile(file),original);
  }
});

for(const committed of [false,true])test('专用海报首建中断按本季索引核实 '+(committed?'已提交':'未提交'),async t=>{
  const {root,index}=await seed(t,false),{tasks}=JSON.parse(await fs.readFile(index));
  const owner=tasks[0],file=path.join(owner.dir,'poster.jpg');
  const {publishMetadata}=await import('../metadata-journal.mjs');
  await recoverMetadataJournal(root,tasks);
  const data=Buffer.from([255,216,255,217]);
  const st=await fs.stat(owner.dir,{bigint:true});
  const {record}=await publishMetadata(root,file,data,0o644,null,null,{posterOwner:owner,parent:st.dev+':'+st.ino});
  if(committed)owner.metadata=[{...record,origin:'source'}];
  const wrong=structuredClone(tasks);wrong[0].seriesId='2';
  await assert.rejects(recoverMetadataJournal(root,wrong),{code:'PROTECTED'});
  assert.equal(await hasMetadataJournal(root),true);
  await recoverMetadataJournal(root,tasks);
  if(committed)assert.deepEqual(await fs.readFile(file),data);
  else await assert.rejects(fs.stat(file),{code:'ENOENT'});
  assert.equal(await hasMetadataJournal(root),false);
});

test('未标明专用海报首建身份的凭据仍需停下核实',async t=>{
  const {root,index}=await seed(t,false),{tasks}=JSON.parse(await fs.readFile(index));
  const file=path.join(tasks[0].dir,'poster.jpg');
  const {publishMetadata}=await import('../metadata-journal.mjs');
  await recoverMetadataJournal(root,tasks);
  await publishMetadata(root,file,Buffer.from('未登记'),0o644);
  await assert.rejects(recoverMetadataJournal(root,tasks),{code:'PROTECTED'});
  assert.equal(await hasMetadataJournal(root),true);
});

test('海报首建父目录身份变化时不向同名新目录写入，即使文件名原先空缺',async t=>{
  const {root,index}=await seed(t,false),{tasks}=JSON.parse(await fs.readFile(index));
  const owner=tasks[0],file=path.join(owner.dir,'poster.jpg'),st=await fs.stat(owner.dir,{bigint:true});
  const {publishMetadata}=await import('../metadata-journal.mjs');
  await recoverMetadataJournal(root,tasks);
  await fs.rename(owner.dir,owner.dir+'.held');
  await fs.mkdir(owner.dir);
  await assert.rejects(publishMetadata(root,file,Buffer.from('image'),0o644,null,null,
    {posterOwner:owner,parent:st.dev+':'+st.ino}),{code:'PROTECTED'});
  assert.deepEqual(await fs.readdir(owner.dir),[]);
  assert.equal(await hasMetadataJournal(root),false);
});
