// 合成片库里的四季沿用旧库归属。新增的第五季内容相同，专门检验跨账号查重。
import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as wait} from 'node:timers/promises';
import {setup,source} from './release24-acl-fixture.mjs';
const id='1000000105',first='1000000101';
async function open(t){
  const x=await setup({accounts:true});t.after(x.close);
  await x.family.library.ready;
  const {admin,trusted}=x.actors,{req}=x;
  const create=await req(trusted,'downloads',{source,id,episodeIds:['ep'+id],mode:'selection',merge:false});
  assert.equal(create.status,201);
  const row=()=>x.downloads.shelfTasks().find(t=>t.id===create.data.id);
  for(let n=0;n<400&&row()?.status!=='done';n++)await wait(25);
  assert.equal(row()?.status,'done');
  assert.equal(x.family.localScope(admin.id)(source,id),false);
  const absent=r=>{
    assert.equal(r.status,200);
    for(const privateValue of [id,create.data.id,'未授权样片',row().episodes[0].file])
      assert.ok(!r.text.includes(privateValue),'返回了非本人片库的资料');
  };
  return {...x,admin,trusted,absent};
}
test('全库查重只列本人已登记的私有文件，分级开关不改变归属。过期游标和确认凭据不可跨片单复用',async t=>{
  const {req,admin,trusted,absent,family}=await open(t);
  for(const adult of [false,true]){
    const res=await req(admin,'offline/versionlist',{scan:true,adult});
    absent(res);
    assert.ok(res.data.groups.some(g=>g.files.some(f=>f.seriesId===first)));
    assert.ok(res.data.groups.every(g=>g.files.every(f=>f.source!=='external')));
  }
  const scan=await req(admin,'offline/versionlist',{scan:true,adult:true});
  const group=scan.data.groups.find(g=>g.kind==='copy');
  assert.ok(group);
  const p=await req(admin,'offline/versionpreview',{ref:group.ref,adult:true,action:'ignore'});
  assert.equal(p.status,200);
  const affected=group.files[0].seriesId;
  family.library.claim(trusted.id,source,affected);
  assert.equal((await req(admin,'offline/versionapply',{token:p.data.token,adult:true})).status,403);
  family.library.unlist(admin.id,source,affected);
  assert.equal((await req(admin,'offline/versionlist',{cursor:scan.data.cursor,adult:true})).status,403);
  assert.equal((await req(admin,'offline/versionpreview',{ref:group.ref,adult:true,action:'ignore'})).status,403);
});
test('片库核验、扫描与批量补档不计入其他账号私有季',async t=>{
  const {req,admin,absent,downloads}=await open(t);
  let report=await req(admin,'offline/audit',{command:'start',adult:true});
  for(let n=0;n<160&&report.data?.status==='running';n++){
    await wait(25);report=await req(admin,'offline/audit',{command:'status',adult:true});
  }
  absent(report);assert.equal(report.data.total,4);
  const touched=[];
  downloads.buildArchive=async(s,seriesId)=>{touched.push(seriesId);return {count:1,refs:{},missing:[]};};
  for(const operation of ['scan','backfill']){
    const job=await req(admin,'offline/'+operation,{});
    assert.equal(job.status,200);
    for(let n=0;n<160;n++){
      await wait(25);report=await req(admin,'offline/job?id='+job.data.jobId);
      if(report.data.status!=='running')break;
    }
    absent(report);assert.equal(report.data.status,'done');assert.equal(report.data.total,4,operation);
  }
  assert.ok(!touched.includes(id));assert.ok(touched.includes(first));
});
