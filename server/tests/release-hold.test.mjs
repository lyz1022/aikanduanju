import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { releaseHold } from '../release-hold.mjs';

function setup(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'aikan-review-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const hold=path.join(root,'review-2.4.0'),done=path.join(root,'accepted-2.4.0');
  return {root,hold,done};
}
test('没有部署标记时，普通安装与其他版本不推迟派发',t=>{
  const {root,hold}=setup(t);
  fs.mkdirSync(hold);
  for(const review of [releaseHold(),releaseHold(root,'2.4.1')]){
    let n=0;
    review.start(()=>n++);
    assert.equal(review.held,false);
    assert.equal(n,1);
    review.stop();
  }
});
test('验收期只允许查询和登录，未明确放行不能触发追更',t=>{
  const {root,hold,done}=setup(t);
  fs.mkdirSync(hold);
  const review=releaseHold(root,'2.4.0');
  let n=0;
  t.after(()=>review.stop());
  review.start(()=>n++);
  assert.equal(review.held,true);
  for(const [verb,route,ok] of [['GET','/api/backups',true],['GET','/api/downloads',true],
    ['POST','/api/auth/login',true],['POST','/api/backups/run',true],
    ['POST','/api/backups/settings',false],['POST','/api/backups/preview',false],['POST','/api/auth/logout',true],['POST','/api/offline/episodenfoapply',false],
    ['POST','/api/subscriptions/check',false],['DELETE','/api/downloads',false],['GET','/api/play',false],
    ['GET','/api/downloads/task/episodes/2',false],['GET','/api/search',false]]){
    assert.equal(review.allows(verb,route),ok,verb+route);
  }
  fs.rmdirSync(hold);
  review.check();
  assert.equal(n,0);
  fs.symlinkSync(root,done);
  review.check();
  assert.equal(n,0);
  fs.unlinkSync(done);
  fs.mkdirSync(hold);
  fs.renameSync(hold,done);
  review.check();review.check();
  assert.equal(n,1);
  assert.equal(review.held,false);
  assert.equal(review.allows('POST','/api/subscriptions/check'),true);
  assert.equal(releaseHold(root,'2.4.0').held,false);
});
test('验收中关闭服务后不再启动队列，验收前重启仍等待',t=>{
  const {root,hold,done}=setup(t);
  fs.mkdirSync(hold);
  const a=releaseHold(root,'2.4.0');
  a.start(()=>assert.fail());
  a.stop();
  assert.equal(releaseHold(root,'2.4.0').held,true);
  fs.renameSync(hold,done);
  a.check();
});
