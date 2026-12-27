// 编辑只处理已登记的文本和图片。源剧名、建库标识、分集、订阅和文件名不参与写入。
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { archiveTask,readAuditArchive } from './season-archive.mjs';
import { registeredFile,replaceRegistered,digest } from './archive-replace.mjs';
import { metadataEnabled } from './metadata-journal.mjs';
import { openRegular } from './offline-inspect.mjs';
import { editableLabels,editedArchive } from './field-values.mjs';
import { nfo,toJpeg } from './library-metadata.mjs';
import { fail } from './errors.mjs';

const protectedFile=()=>fail('PROTECTED','档案登记、文件内容或链接状态有变化。已保留原件，请核对后再编辑');
const stale=()=>fail('BUSY','资料已变化或预览已过期，请重新打开资料编辑');
const bad=()=>fail('BAD_INPUT','请核对编辑的字段、年份、评分和图片格式');
const check=v=>{if(!v)throw protectedFile();};
const sha=v=>digest(JSON.stringify(v));
const photo=buffer=>'data:image/jpeg;base64,'+buffer.toString('base64');
const text=(v,n)=>{
  if(typeof v!=='string'||v.length>n||!v.isWellFormed()||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|https?:\/\/|(?:bearer\s+|(?:token|api_key|authorization)\s*[:=])/i.test(v))throw bad();
  return v.trim();
};
function validate(name,v){
  if(name==='score'){
    if(!Number.isFinite(v)||v<0||v>10)throw bad();
    return v;
  }
  if(name==='year'){
    if(typeof v!=='string'||v&&!/^[1-9]\d{3}$/.test(v))throw bad();
    return v;
  }
  if(name==='tags'||name==='actors'){
    if(!Array.isArray(v)||v.length>100)throw bad();
    return [...new Set(v.map(x=>text(x,120)).filter(Boolean))];
  }
  const value=text(v,name==='desc'?12000:512);
  if(name==='title'&&(!value||value.length>180||/[\x00-\x1f\x7f/\\\u2028\u2029]|^\.+$/.test(value)))throw bad();
  return value;
}
async function image(v,ffmpeg){
  if(typeof v!=='string'||v.length>2800000||!/^[A-Za-z0-9+/]+={0,2}$/.test(v))throw bad();
  const bytes=Buffer.from(v,'base64');
  if(bytes.length>2097152||bytes.toString('base64')!==v||
      !/^(?:ffd8ff|89504e470d0a1a0a|52494646.{8}57454250)/.test(bytes.toString('hex',0,12)))throw bad();
  try{return await toJpeg(bytes,ffmpeg,false);}catch{throw bad();}
}
// 只认能逐行完整还原的自产 NFO。未知标签、手工 XML、异常嵌套不允许重写。
const decode=v=>v.replace(/&(amp|lt|gt|quot|apos);/g,(_,k)=>({amp:'&',lt:'<',gt:'>',quot:'"',apos:"'"})[k]);
function readNfo(file,season){
  const xml=file.data.toString('utf8');
  const items=k=>[...xml.matchAll(new RegExp('<'+k+'>([^<]+)</'+k+'>','g'))].map(m=>decode(m[1]));
  const first=k=>items(k)[0]||'';
  const row={title:first('title'),desc:first('plot'),year:first('year'),score:Number(first('rating'))||0,tags:items('genre'),actors:items('name')};
  const lines=v=>v.split('\n').sort();
  check(row.title&&same(lines(xml),lines(nfo(row,row.title,season))));
  return row;
}
async function managed(root,r,limit){
  check(r?.digest&&r.dev!=null&&r.ino!=null);
  const f=await registeredFile(root,r,limit);
  check(f.links===1);
  return {...f,singleLink:true};
}
const stamp=f=>[f.parent,f.stamp,f.hash];
async function environment(root,ctx,scope){
  const selected=archiveTask(ctx.tasks),lib=selected?.library,all=ctx.group||ctx.tasks;
  check(lib?.groupId&&lib.seriesDir&&lib.seriesDir!==root&&selected.source!=='archive'&&metadataEnabled(root));
  const series=scope==='series';
  const groups=new Map();
  for(const t of all){
    check(!t.recovered&&t.source===selected.source&&t.library?.seriesDir===lib.seriesDir&&t.library.groupId===lib.groupId);
    if(t.mergeOnly)continue;
    if(!groups.has(t.seriesId))groups.set(t.seriesId,[]);
    groups.get(t.seriesId).push(t);
  }
  const docs=[],seen=new Set();
  for(const owners of groups.values()){
    const t=archiveTask(owners);
    check(t&&owners.every(o=>o.dir===t.dir&&o.library.season===t.library.season)&&!seen.has(t.library.season));
    seen.add(t.library.season);
    const doc=await readAuditArchive(root,owners);
    check(doc&&same(doc.editor,t.editor));
    const record=owners.find(o=>o.archiveRecord).archiveRecord;
    const file=await managed(root,record,16*1024*1024);
    check(same(doc,JSON.parse(file.data)));
    if(series)check(same(t.editor?.series,selected.editor?.series));
    docs.push({owners,t,file,doc});
  }
  const current=docs.find(d=>d.t.seriesId===selected.seriesId);
  check(current);
  const records=all.flatMap(t=>t.metadata||[]);
  const owned=async (file,limit)=>{
    const matches=records.filter(r=>r.path===file);
    check(matches.length===1);
    return managed(root,matches[0],limit);
  };
  const number=series?undefined:lib.season;
  const nfoPath=series?path.join(lib.seriesDir,'tvshow.nfo'):path.join(selected.dir,'season.nfo');
  const xml=await owned(nfoPath,512*1024);
  const old=readNfo(xml,number);
  const fields=selected.editor?.[scope]||{};
  const name='season'+String(lib.season).padStart(2,'0')+'-poster.jpg';
  const paths=series?[path.join(lib.seriesDir,'poster.jpg')]:[path.join(lib.seriesDir,name)];
  if(!series&&selected.dir!==lib.seriesDir)paths.push(path.join(selected.dir,name),path.join(selected.dir,'poster.jpg'));
  const pictures=[];
  try{
    for(const p of paths)pictures.push(await owned(p,8*1024*1024));
    check(pictures.every(f=>f.hash===pictures[0].hash&&f.data[0]===255&&f.data[1]===216));
  }catch{pictures.length=0;}
  const rows={};
  for(const [name,label] of Object.entries(editableLabels)){
    const item=fields[name],poster=name==='poster',record=poster?pictures[0]?.record:xml.record;
    const value=poster?pictures[0]?.hash||'':series?old[name]:current.doc[name];
    if(item?.locked)check(same(item.value,value));
    const known=item&&same(item.value,value);
    const origin=poster?record?.origin:known?item.source:null;
    rows[name]={label,value,locked:!!item?.locked,at:known?item.at:record?.modified||0,
      source:origin==='manual'?'手动编辑':origin==='source'?'平台':origin==='frame'?'视频截图':record?'本地档案':'未登记',
      ...(poster&&!pictures.length&&{unavailable:true})};
  }
  const version=sha([scope,selected.source,selected.seriesId,all.map(t=>[t.id,t.editor,t.library,t.libraryData,t.title]),
    docs.map(d=>stamp(d.file)),stamp(xml),pictures.map(stamp)]);
  return {version,rows,fields,series,number,docs,xml,old,pictures};
}
async function preview(env,fields,ffmpeg){
  if(!fields||typeof fields!=='object'||Array.isArray(fields))throw bad();
  const changes=[];
  let jpeg;
  for(const [name,item] of Object.entries(fields)){
    if(!Object.hasOwn(editableLabels,name)||!item||typeof item!=='object'||Array.isArray(item)||
       Object.keys(item).some(k=>!['locked','value'].includes(k))||item.locked!==undefined&&typeof item.locked!=='boolean')throw bad();
    const row=env.rows[name];
    if(row.unavailable)throw protectedFile();
    let after=row.value;
    if(Object.hasOwn(item,'value')){
      if(name==='poster'){
        jpeg=await image(item.value,ffmpeg);
        after=digest(jpeg);
      }else after=validate(name,item.value);
    }
    const updated=!same(row.value,after);
    const locked=item.locked??(updated||row.locked);
    if(!updated&&locked===row.locked)continue;
    if(name!=='poster'&&!same(env.old[name],row.value))throw protectedFile();
    changes.push({name,label:row.label,before:row.value,after,updated,locked,wasLocked:row.locked});
  }
  if(!changes.length)throw fail('BAD_INPUT','尚未修改资料或锁定状态');
  return {changes,jpeg};
}
const comparison=t=>[t.id,t.source,t.seriesId,t.title,t.dir,t.library,t.editor,t.libraryData,t.posterVersion,t.archiveRecord,t.metadata,
  t.episodes.map(e=>[e.epId,e.number,e.file,e.bytes,e.status,e.superseded])];
const fingerprints=docs=>new Map(docs.flatMap(({owners})=>owners.map(t=>[t.id,sha(comparison(t))])));
// 读回实际已发布的索引，避免将后续其他任务触发的独立进度变化误判为失败。
async function verifyIndex(root,expected){
  const file=path.join(root,'downloads','tasks.json');
  const {handle,stat}=await openRegular(root,file);
  try{
    check(stat.nlink===1&&stat.size>0&&stat.size<=512*1024*1024);
    const {tasks}=JSON.parse(await handle.readFile('utf8'));
    const index=new Map(tasks.map(t=>[t.id,t]));
    check(index.size===tasks.length);
    for(const [id,proof] of expected)check(index.has(id)&&sha(comparison(index.get(id)))===proof);
  }finally{await handle.close();}
}
async function publish(root,env,ctx,plan,authority,at){
  const {scope,changes,jpeg}=plan,receipt=randomUUID(),fields={...env.fields},xml={...env.old},files=[],owners=[];
  const seasonData={};
  let picture=false;
  for(const c of changes){
    const {name,after:value,updated,locked}=c;
    fields[name]={value,locked,receipt,at,source:updated?'manual':env.rows[name].source==='手动编辑'?'manual':'local'};
    if(!updated)continue;
    if(name==='poster'){
      picture=true;
      for(const p of env.pictures)files.push({...p,next:jpeg,extra:{origin:'manual'}});
    }else{
      xml[name]=value;
      if(!env.series&&name!=='title')seasonData[name]=value;
    }
  }
  const nextXml=Buffer.from(nfo(xml,xml.title,env.number));
  if(changes.some(c=>c.updated&&c.name!=='poster'))files.push({...env.xml,next:nextXml});
  const previous=[],old=fingerprints(env.docs);
  await verifyIndex(root,old);
  for(const {t,doc,file,owners:rows} of env.docs){
    const editor={...t.editor,[scope]:fields};
    editedArchive(doc,editor);
    doc.updatedAt=at;
    const next=Buffer.from(JSON.stringify(doc,null,2)+'\n');
    if(next.length>16*1024*1024)throw fail('TOO_BIG','本季档案容量超限');
    files.push({...file,next,extra:{updatedAt:at}});
    for(const row of rows)owners.push({row,editor});
  }
  const posterVersion=Math.max(at,...owners.map(({row})=>(row.posterVersion||0)+1));
  function commit(){
    authority();
    for(const {row,editor} of owners){
      const update={editor,...(picture&&{posterVersion})};
      if(Object.keys(seasonData).length)update.libraryData={...row.libraryData,...seasonData};
      for(const [key,value] of Object.entries(update)){
        previous.push([row,key,Object.hasOwn(row,key),row[key]]);
        row[key]=value;
      }
    }
    return ()=>{for(const [row,key,had,val] of previous.splice(0)){if(had)row[key]=val;else delete row[key];}};
  }
  async function verifyFiles(){
    for(const {owners,doc} of env.docs)check(same(await readAuditArchive(root,owners),doc));
    const verify=new Set(files);
    if(!files.some(f=>f.file===env.xml.file))verify.add(env.xml);
    if(!picture&&changes.some(c=>c.name==='poster'))for(const f of env.pictures)verify.add(f);
    for(const f of verify)check((await managed(root,f.record,16*1024*1024)).hash===(f.next?digest(f.next):f.hash));
  }
  await replaceRegistered(root,files.map(f=>({...f,authority})),async rollback=>{
    // 索引写入槽末端复核旧登记及新文件；重命名返回异常时只在证明旧索引仍在时回退。
    await ctx.save(rollback,{
      beforeRename:async()=>{await verifyIndex(root,old);await verifyFiles();},
      assertRename:authority,
      verifyFailure:async()=>{await verifyIndex(root,old);return 'old';},
    });
    try{
      await verifyIndex(root,fingerprints(env.docs));
      await verifyFiles();
    }catch{throw Object.assign(protectedFile(),{indexUncertain:true});}
  },commit);
  return {ok:true,receipt,updated:changes.length,seasons:env.docs.length,message:'已保存并核对 '+changes.length+' 项资料'};
}
export function createFieldEditor({root,locked,ffmpeg='ffmpeg',clock=Date.now}){
  const plans=new Map();
  return async function edit(uid,source,id,b,preflight,authority=()=>{}){
    const {scope,mode,token}=b;
    if(!['season','series'].includes(scope)||!['read','preview','apply'].includes(mode))throw bad();
    authority();
    let plan;
    if(mode==='apply'){
      plan=plans.get(token);
      if(!plan||plan.uid!==uid||plan.source!==source||plan.id!==id||plan.scope!==scope||plan.expiresAt<=clock())throw stale();
      plans.delete(token);
      await preflight?.();
    }
    return locked(source,id,async ctx=>{
      authority();
      const env=await environment(root,ctx,scope);
      authority();
      if(mode==='read')return {scope,season:env.number,version:env.version,fields:env.rows,seasons:env.docs.length,
        ...(env.pictures.length&&{poster:photo(env.pictures[0].data)})};
      if(mode==='apply'){
        if(plan.version!==env.version||plan.expiresAt<=clock())throw stale();
        return publish(root,env,ctx,plan,authority,clock());
      }
      if(b.version!==env.version)throw stale();
      const {changes,jpeg}=await preview(env,b.fields,ffmpeg);
      authority();
      const key=randomUUID(),expiresAt=clock()+120000;
      while(plans.size>=6)plans.delete(plans.keys().next().value);
      plans.set(key,{uid,source,id,scope,changes,jpeg,expiresAt,version:env.version});
      setTimeout(()=>plans.delete(key),120000).unref();
      return {scope,changes,token:key,expiresAt,seasons:env.docs.length,...(jpeg&&{candidate:photo(jpeg)})};
    },{skipClean:true,editScope:scope});
  };
}
