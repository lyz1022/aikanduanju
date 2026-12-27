import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { setup } from './backup-fixture.mjs';
import { createTranscodeSettings } from '../transcode-settings.mjs';
import { transcodeEncoderInfo, resetTranscodeEncoderCache, h264Args } from '../transcode.mjs';
import { UserStore } from '../users.mjs';
import { createAccountAccess } from '../account-access.mjs';
import { createFamily } from '../permissions.mjs';
import { createServer } from '../http.mjs';
import { createBackups } from '../backup.mjs';
import { createRestore } from '../restore-preview.mjs';

const allow = () => {};
const save = (mode, hevc = false) => ({ action: 'save', mode, hevc });
const yes = { available:true, reason:'' };
const no = { available:false, reason:'合成设备不支持' };
const gpu = { vaapi:yes, qsv:yes, hevc:yes, checkedAt:1 };
const cpu = { vaapi:no, qsv:no, hevc:no, checkedAt:2 };
const table = db => db.prepare("SELECT 1 FROM sqlite_schema WHERE name='transcode_settings'").get();
function fixture(t) {
  const env = { ...process.env };
  process.env.TRANSCODE_ENCODER = 'auto';
  process.env.TRANSCODE_HEVC_HWACCEL = 'vaapi';
  process.env.HONGGUO_HEVC_TRANSCODE = '1';
  resetTranscodeEncoderCache();
  t.after(() => { process.env = env; resetTranscodeEncoderCache(); });
  return setup(t);
}

test('跟随部署不写旧库，独立线程只试转合成画面，硬件不可用不允许强制保存', async t => {
  const { db } = fixture(t);
  process.env.VAAPI_DEVICE = '/missing/aikan-test';
  process.env.FFMPEG_PATH = '/missing/aikan-test-ffmpeg';
  const api = createTranscodeSettings({ db });
  await api.start();
  const initial = api.status();
  assert.equal(initial.mode, 'inherit');
  assert.equal(initial.capabilities, null);
  assert.deepEqual(initial.deployment, { encoder:'auto', hevc:true });
  assert.equal(table(db), undefined);
  const checked = await api.change({ action:'probe' }, allow);
  assert.deepEqual(checked.current, initial.current);
  for (const item of ['vaapi','qsv','hevc']) {
    assert.equal(checked.capabilities[item].available, false);
    assert.ok(checked.capabilities[item].reason);
  }
  assert.doesNotMatch(JSON.stringify(checked), /\/missing\//);
  await assert.rejects(api.change(save('vaapi'), allow), { code:'BAD_INPUT' });
  assert.equal(table(db), undefined);
});

test('自动优先级和显式硬解相互独立，切换时旧任务仍持原快照，换机后重测', async t => {
  const { db } = fixture(t);
  const api = createTranscodeSettings({ db, probe:async () => gpu });
  assert.equal((await api.change(save('auto'), allow)).current.active, 'qsv');
  const first = await api.change(save('auto', true), allow);
  const snapshot = transcodeEncoderInfo();
  assert.equal(first.current.active, 'vaapi');
  assert.equal(first.current.hevcDecoder, 'vaapi');
  assert.equal(first.current.vvcDecoder, 'software');
  assert.equal('device' in first.current, false);
  assert.equal((await api.change(save('x264'), allow)).current.active, 'x264');
  assert.ok(h264Args({kind:'hevc-stream'},{encoder:snapshot.active,hevcDecoder:snapshot.hevcDecoder}).includes('-hwaccel'));
  assert.ok(h264Args({kind:'hevc-stream'}).includes('libx264'));
  assert.equal((await api.change(save('inherit'), allow)).current.active, 'qsv');
  assert.equal((await api.change(save('vaapi'), allow)).current.hevcDecoder, 'software');
  await api.change(save('vaapi', true), allow);
  resetTranscodeEncoderCache();
  const moved = createTranscodeSettings({ db, probe:async () => cpu });
  await moved.start();
  const after = moved.status();
  assert.equal(after.mode, 'vaapi');
  assert.equal(after.current.active, 'x264');
  assert.match(after.current.reason, /回退/);
  assert.equal(transcodeEncoderInfo().hevcDecoder, 'software');
  assert.equal((await moved.change(save('auto'), allow)).current.active, 'x264');
});

test('错误组合、外来参数、未通过的 HEVC、权限撤回或保存失败都不更改原设置', async t => {
  const { db } = fixture(t);
  let calls = 0;
  const api = createTranscodeSettings({ db, probe:async () => { ++calls; return { ...gpu, hevc:no }; } });
  await api.change(save('x264'), allow);
  const baseline = api.status().current;
  for (const body of [null, {}, save('shell'),save('qsv',true),save('inherit',true),save('x264',true),
    save('vaapi',1),{action:'probe',device:'other'},{ ...save('vaapi'),command:'ffmpeg' }])
    await assert.rejects(api.change(body, allow), { code:'BAD_INPUT' });
  process.env.HONGGUO_HEVC_TRANSCODE = '0';
  await assert.rejects(api.change(save('auto',true),allow), { code:'BAD_INPUT' });
  assert.equal(calls, 0);
  process.env.HONGGUO_HEVC_TRANSCODE = '1';
  await assert.rejects(api.change(save('auto',true),allow), { code:'BAD_INPUT' });
  await assert.rejects(api.change(save('qsv'), () => { throw Error('已撤销'); }), /已撤销/);
  db.exec('PRAGMA query_only=ON');
  await assert.rejects(api.change(save('auto'),allow));
  assert.equal(db.prepare('SELECT mode FROM transcode_settings').get().mode, 'x264');
  assert.deepEqual(api.status().current, baseline);
});

test('并发检测共享试转，旧探测结果不得覆盖新选择', async t => {
  const { db } = fixture(t);
  let calls = 0, finish;
  const api = createTranscodeSettings({ db, probe:() => { ++calls; return new Promise(r => { finish = r; }); } });
  const actions = [api.change(save('auto'),allow),api.change({action:'probe'},allow)];
  await assert.rejects(api.change(save('qsv'),allow), { code:'BUSY' });
  assert.equal(calls, 1);
  finish(gpu);
  await Promise.all(actions);
  t.mock.method(Date, 'now', () => 9e12);
  assert.equal(transcodeEncoderInfo().active, 'qsv');
  await api.change(save('x264'),allow);
  assert.equal(calls, 2);
  finish(gpu);
  await new Promise(r => setImmediate(r));
  assert.equal(transcodeEncoderInfo().active, 'x264');
});

test('只允许主管理员访问，跨站、普通成员、迁移保护和检测中会话失效均拒绝', async t => {
  const { db, root } = fixture(t);
  const sources = { get:id=>({id}),list:()=>({sources:[{id:'hongguo',name:'红果'}]}) };
  const users = new UserStore(db);
  const access = createAccountAccess({ db,users,sources });
  const admin = users.issueToken(access.primaryId()), member = users.issueToken(7);
  let frozen = false, probe = async () => gpu;
  const downloads = { shelfTasks:()=>[], migrationStatus:()=>({frozen}) };
  const family = createFamily({ db,users,sources,downloads,access });
  const transcodeSettings = createTranscodeSettings({ db,probe:()=>probe() });
  const server = createServer({webDir:root,users,access,downloads,sources,family,transcodeSettings,token:'synthetic'});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(async () => { server.closeAllConnections(); await new Promise(r=>server.close(r)); });
  async function request(token,body,headers={}) {
    const url = 'http://127.0.0.1:'+server.address().port+'/api/admin/transcode-settings';
    const result = await fetch(url, {method:body?'POST':'GET', body:JSON.stringify(body),
      headers:{ 'Content-Type':'application/json','x-auth-token':token,...headers }});
    await result.json();
    return result.status;
  }
  for (const body of [undefined, {action:'probe'}, save('x264')]) {
    assert.equal(await request('',body),401);
    assert.equal(await request(member,body),403);
  }
  assert.equal(await request(admin),200);
  assert.equal(await request(admin,{action:'probe'}),200);
  assert.equal(await request(admin,save('x264'),{Origin:'https://example.org'}),403);
  frozen = true;
  assert.equal(await request(admin,save('x264')),403);
  frozen = false;
  assert.equal(table(db),undefined);
  assert.equal(await request(admin,save('x264')),200);
  probe = async () => {
    db.prepare('DELETE FROM auth_tokens WHERE token=?').run(admin);
    return gpu;
  };
  assert.equal(await request(admin,save('auto')),401);
  assert.equal(transcodeSettings.status().mode,'x264');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM family_audit WHERE op='transcode-settings'").get().n,1);
});

test('日备可校验并独立恢复管理员保存的偏好，旧日备仍可读，硬件结果不跨设备保存', async t => {
  const {db, ctx, root, advance} = fixture(t);
  const api = createBackups(ctx);
  t.after(()=>api.stop());
  const original = await api.run();
  const settings = createTranscodeSettings({db,probe:async()=>gpu});
  await settings.change(save('auto', true), allow);
  advance(86400000);
  const next = await api.run();
  assert.equal((await api.verify(original.id)).manifest.audit.tables.transcode_settings,undefined);
  assert.equal((await api.verify(next.id)).manifest.audit.tables.transcode_settings.n,1);
  const restore = createRestore({...ctx,api});
  const out = path.join(root,'empty');
  mkdirSync(out);
  assert.equal((await restore.rehearse(next.id,out)).matches,true);
  const copy = new DatabaseSync(path.join(out,'hongguo.db'),{readOnly:true});
  try {
    const restored = createTranscodeSettings({db:copy,probe:async()=>cpu});
    assert.equal(restored.status().capabilities,null);
    await restored.start();
    assert.equal(restored.status().mode,'auto');
    assert.equal(restored.status().hevc,true);
    assert.equal(restored.status().current.active,'x264');
  } finally { copy.close(); }
});
