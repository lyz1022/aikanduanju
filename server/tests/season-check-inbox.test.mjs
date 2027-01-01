import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {openDb} from '../db.mjs';
import {createNoticeCenter} from '../notice-center.mjs';
import {seasonCheckLifetime} from '../inbox.mjs';

function fixture(t){
  let db,center,time=Date.UTC(2027,0,1);
  const dir=mkdtempSync(path.join(tmpdir(),'aikan-season-check-'));
  const denied=new Set();
  const access={primary:uid=>uid===1};
  const tasks=[],subscriptions={calendarCurrent:()=>true};
  const downloads={shelfTasks:()=>tasks};
  function restart(){
    center?.stop();db?.close();
    db=openDb(dir);
    db.exec("INSERT OR IGNORE INTO users VALUES(1,'primary','','',1),(2,'member','','',1)");
    center=createNoticeCenter({db,access,subscriptions,downloads,now:()=>time,can:(uid,k)=>uid>0&&!denied.has(k),
      localScope:uid=>(source,id)=>!denied.has(uid+'|'+source+'|'+id),
      allowed:(uid,e)=>uid>0&&e.source==='hongguo'&&!denied.has(e.source)});
  }
  restart();
  t.after(()=>{center.stop();db.close();rmSync(dir,{recursive:true,force:true});});
  const season=()=>({key:randomUUID(),source:'hongguo',id:'710000000001',targetId:'710000000002',
    title:'仅在处理页面展示',date:'2027-01-01',adult:false,season:2,episodes:51,downloadable:true});
  return {restart,denied,access,tasks,subscriptions,downloads,tick:ms=>time+=ms,get db(){return db;},get center(){return center;},
    job:patch=>({id:randomUUID(),owner:0,adult:false,total:54,checked:54,failed:0,doneAt:time,items:[season()],...patch}),
    list:(uid=1,adult=false)=>center.list(uid,adult).items,
    action:(id,action='open',uid=1,adult=false)=>center.action(uid,{id,scope:'u'+uid,action,adult})};
}

test('后台查新按任务投递。重启后旧消息仍能读回各自的结果，列表不含处理凭据或剧名',t=>{
  const f=fixture(t),a=f.job();
  assert.ok(f.center.seasonChecked(1,a));
  assert.equal(f.center.seasonChecked(1,a),false);
  f.tick(1000);
  const b=f.job({failed:1});
  assert.ok(f.center.seasonChecked(1,b));
  assert.equal(f.center.seasonChecked(1,a),false);
  f.restart();
  const rows=f.list();
  assert.equal(rows.length,2);
  assert.deepEqual(f.center.seasonPending(1,false),b);
  for(const [i,job]of [b,a].entries()){
    const row=rows[i];
    assert.equal(row.kind,'seasonCheck');
    assert.equal(row.actionLabel,'处理更新');
    assert.equal(row.expiresAt,job.doneAt+86400000);
    for(const key of [job.id,job.items[0].key,job.items[0].id,job.items[0].targetId,job.items[0].title])
      assert.ok(!JSON.stringify(rows).includes(key));
    assert.deepEqual(f.action(row.id).target,{kind:'seasonCheck',job:job.id,expiresAt:row.expiresAt});
    assert.deepEqual(f.center.seasonResult(1,job.id,false),job);
  }
  assert.match(rows[0].subtitle,/1 部暂未核实/);
  assert.ok(f.list().every(r=>r.read));
});

test('处理期从完成时刻起算，满 24 小时后只标已读，重投和重启不续期',t=>{
  const f=fixture(t),job=f.job();
  f.center.seasonChecked(1,job);
  f.tick(86400000-1);
  const [row]=f.list();
  assert.equal(seasonCheckLifetime,86400000);
  assert.equal(row.actionLabel,'处理更新');
  assert.equal(f.center.seasonResult(1,job.id,false).id,job.id);
  f.tick(1);
  assert.equal(f.center.seasonChecked(1,{...job,doneAt:job.doneAt+86400000}),false);
  f.restart();
  const [expired]=f.list();
  assert.equal(expired.expiresAt,row.expiresAt);
  assert.equal(expired.subtitle,'检查时发现 1 季更新');
  assert.equal(expired.actionLabel,undefined);
  assert.equal(expired.read,false);
  assert.deepEqual(f.action(row.id),{ok:true,changed:true});
  assert.equal(f.list()[0].read,true);
  assert.equal(f.center.seasonResult(1,job.id,false),undefined);
  assert.equal(f.center.seasonPending(1,false),undefined);
});

test('已读回执提交时恰好到期也不能跳转',t=>{
  const f=fixture(t),job=f.job();
  f.center.seasonChecked(1,job);
  const [row]=f.list();
  f.tick(86400000-1);
  f.db.function('tick_clock',()=>{f.tick(1);return 1;});
  f.db.exec('CREATE TEMP TRIGGER tick_read AFTER INSERT ON inbox_read BEGIN SELECT tick_clock(); END');
  assert.deepEqual(f.action(row.id),{ok:true,changed:true});
  assert.equal(f.list()[0].read,true);
  assert.equal(f.center.seasonResult(1,job.id,false),undefined);
});

test('最近一轮已核实为空或已移除时不提示旧结果，不把检查失败说成暂无更新',t=>{
  const f=fixture(t),first=f.job();
  f.center.seasonChecked(1,first);
  // 同一毫秒的后投递结果也必须优先。
  for(const failed of [0,2,54]){
    const latest=f.job({items:[],failed});
    f.center.seasonChecked(1,latest);
    const [row]=f.list();
    assert.equal(row.actionLabel,undefined);
    assert.equal(row.expiresAt,undefined);
    assert.equal(f.action(row.id).target,undefined);
    if(!failed)assert.equal(row.subtitle,'暂无更新');
    else{
      assert.doesNotMatch(row.subtitle,/暂无更新/);
      assert.match(row.subtitle,/暂未核实/);
    }
    assert.deepEqual(f.center.seasonPending(1,false),latest);
    assert.deepEqual(f.center.seasonResult(1,latest.id,false),latest);
  }
  const removed=f.job();
  f.center.seasonChecked(1,removed);
  const [row]=f.list();
  f.action(row.id,'remove');
  f.restart();
  assert.ok(!f.list().some(r=>r.id===row.id));
  assert.equal(f.action(row.id).target,undefined);
  assert.equal(f.center.seasonResult(1,removed.id,false),undefined);
  assert.equal(f.center.seasonPending(1,false),undefined);
  assert.deepEqual(f.center.seasonResult(1,first.id,false),first);
});

test('自动追季入队与已下载归档都从消息可处理数扣除，点开前再次复核，保留原始结果用于去重',t=>{
  const f=fixture(t),job=f.job();
  job.items.push({...f.job().items[0],id:'720000000001',targetId:'720000000002'});
  f.center.seasonChecked(1,job);
  const [first,second]=job.items;
  const [before]=f.list();
  assert.equal(before.subtitle,'有 2 季更新');
  f.tasks.push({source:'hongguo',seriesId:first.targetId,status:'queued'});
  const [partial]=f.list();
  assert.equal(partial.subtitle,'有 1 季更新');
  assert.equal(partial.actionLabel,'处理更新');
  assert.equal(f.action(partial.id).target.job,job.id);
  // 页面仍显示有 1 季，另一设备已经完成最后一季。点击旧行只能已读。
  f.tasks.push({source:'other',seriesId:'x',archiveSource:'hongguo',archiveSeriesId:second.targetId,status:'done'});
  assert.deepEqual(f.action(partial.id),{ok:true,changed:true});
  f.restart();
  const [done]=f.list();
  assert.equal(done.subtitle,'已全部处理');
  assert.equal(done.processed,true);
  assert.equal(done.actionLabel,undefined);
  assert.equal(done.read,true);
  assert.deepEqual(f.center.seasonResult(1,job.id,false),job);
});

test('仅用本人可见的任务判定已处理，同次列表复用一次片库快照，过期结果无需再查库',t=>{
  const f=fixture(t),first=f.job(),next=f.job(),member=f.job({owner:2});
  const item=first.items[0];
  f.center.seasonChecked(1,first);f.center.seasonChecked(1,next);f.center.seasonChecked(2,member);
  f.tasks.push({source:'hongguo',seriesId:item.targetId,status:'done'});
  f.denied.add('2|hongguo|'+item.targetId);
  let reads=0;
  f.downloads.shelfTasks=()=>{reads++;return f.tasks;};
  const mine=f.list();
  assert.equal(mine.length,2);
  assert.ok(mine.every(row=>row.processed&&!row.actionLabel));
  assert.equal(reads,1);
  const [other]=f.list(2);
  assert.equal(other.actionLabel,'处理更新');
  assert.equal(reads,2);
  f.subscriptions.calendarCurrent=()=>false;
  assert.equal(f.action(other.id,'open',2).target,undefined);
  assert.equal(reads,3);
  f.tick(86400000);
  assert.ok(f.list().every(r=>!r.actionLabel&&r.subtitle==='检查时发现 1 季更新'));
  assert.equal(reads,3);
});

test('新一轮全部未核实可继续处理上一轮，跨重启与多轮失败生效，不延长原截止时间',t=>{
  const f=fixture(t),first=f.job();
  f.center.seasonChecked(1,first);
  f.tick(1000);
  const failure=()=>f.job({failed:54,items:[]});
  f.center.seasonChecked(1,failure());
  f.tick(1000);
  const last=failure();
  f.center.seasonChecked(1,last);
  f.restart();
  assert.deepEqual(f.center.seasonPending(1,false),first);
  assert.deepEqual(f.center.seasonResult(1,last.id,false),last);
  assert.equal(f.list()[0].actionLabel,undefined);
  f.subscriptions.calendarCurrent=()=>false;
  assert.deepEqual(f.center.seasonPending(1,false),last);
  f.subscriptions.calendarCurrent=()=>true;
  f.tick(86400000-2000);
  assert.deepEqual(f.center.seasonPending(1,false),last);
  assert.equal(f.center.seasonResult(1,first.id,false),undefined);
});

test('后续检查全失败时不越过中间的成功空结果、已移除记录或当前分级',t=>{
  const f=fixture(t),first=f.job();
  const failed=()=>f.job({failed:54,items:[]});
  f.center.seasonChecked(1,first);
  f.center.seasonChecked(1,f.job({items:[]}));
  f.center.seasonChecked(1,failed());
  f.center.seasonChecked(1,f.job({adult:true}));
  assert.equal(f.center.seasonPending(1,false).failed,54);
  f.center.seasonChecked(1,f.job());
  f.action(f.list()[0].id,'remove');
  const final=failed();
  f.center.seasonChecked(1,final);
  assert.deepEqual(f.center.seasonPending(1,false),final);
  assert.equal(f.center.seasonPending(1,true).items.length,1);
});

test('主管理员共享策略 0 仅发给本人，按账号、分级和当前权限重新核验',t=>{
  const f=fixture(t),job=f.job(),adult=f.job({adult:true}),member=f.job({owner:2});
  f.center.seasonChecked(1,job);
  f.center.seasonChecked(1,adult);
  f.center.seasonChecked(2,member);
  const [row]=f.list(),[other]=f.list(1,true);
  assert.deepEqual(f.list(0),[]);
  assert.equal(f.list(1,true).length,1);
  assert.equal(f.list(1,false).length,1);
  assert.notEqual(row.id,other.id);
  assert.equal(f.action(other.id,'open',1,false).target,undefined);
  assert.equal(f.list(1,true)[0].read,false);
  assert.equal(f.list(2).length,1);
  assert.equal(f.center.seasonPending(1,false).id,job.id);
  assert.equal(f.center.seasonPending(1,true).id,adult.id);
  assert.equal(f.center.seasonPending(2,false).id,member.id);
  assert.equal(f.center.seasonResult(2,job.id,false),undefined);
  assert.equal(f.center.seasonResult(1,job.id,true),undefined);
  assert.equal(f.center.seasonResult(1,adult.id,false),undefined);
  assert.equal(f.action(row.id,'open',2).target,undefined);
  assert.equal(f.action(row.id,'open',1,true).target,undefined);
  assert.throws(()=>f.center.action(2,{id:row.id,scope:'u1',action:'open'}));
  for(const cap of ['personal','download','subscribe','hongguo']){
    f.denied.add(cap);
    assert.deepEqual(f.list(),[]);
    assert.equal(f.action(row.id).target,undefined);
    assert.equal(f.center.seasonPending(1,false),undefined);
    assert.equal(f.center.seasonResult(1,job.id,false),undefined);
    f.denied.delete(cap);
  }
  assert.equal(f.list()[0].read,false);
  f.access.primary=()=>false;
  assert.deepEqual(f.list(),[]);
  assert.equal(f.center.seasonResult(1,job.id,false),undefined);
  assert.equal(f.center.seasonPending(1,false),undefined);
  assert.equal(f.action(row.id).target,undefined);
});

test('拒绝无主、错归属、无效分级或非法来源的任务，只保留处理所需字段',t=>{
  const f=fixture(t),job=f.job();
  for(const [uid,patch]of [[0,{}],[1,{owner:2}],[2,{}],[1,{checked:53}],[1,{failed:55}],[1,{id:'unknown'}],
      [1,{items:[{...job.items[0],source:'other'}]}],[1,{items:[{...job.items[0],adult:true}]}]]){
    assert.throws(()=>f.center.seasonChecked(uid,{...job,...patch}));
  }
  assert.throws(()=>f.center.inbox.record({kind:'seasonCheck',sequence:1,version:'fake',source:'hongguo',seriesId:'1'}));
  assert.deepEqual(f.list(),[]);
  f.center.seasonChecked(1,{...job,other:'不保存',items:[{...job.items[0],raw:'不保存'}]});
  assert.deepEqual(f.center.seasonResult(1,job.id,false),job);
  assert.doesNotMatch(f.db.prepare("SELECT payload FROM inbox_event WHERE kind='seasonCheck'").get().payload,/不保存/);
});
