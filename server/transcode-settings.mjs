// 只存偏好，不存设备路径或上次试转结果。换机启动后必须按新容器的能力重选。
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { fail } from './errors.mjs';
import {
  activateTranscodeEncoder, hevcTranscodeEnabled, probeTranscodeHardware, selectTranscodeEncoder,
  transcodeDeployment, transcodeEncoderCached,
} from './transcode.mjs';

const probeTask = 'aikan-transcode-probe';
if (!isMainThread && workerData === probeTask) parentPort.postMessage(probeTranscodeHardware());

function probeWorker() {
  // 转码器内的同步试编带超时，最长约 61 秒。不可在 HTTP 或健康检查线程内运行。
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: probeTask, execArgv: [] });
    const failed = () => reject(fail('BUSY', '硬件检测未完成，请稍后重试'));
    worker.once('message', resolve);
    worker.once('error', failed);
    worker.once('exit', failed); // 正常返回时 message 已先完成
  });
}

const modes = ['inherit', 'adaptive', 'auto', 'x264', 'qsv', 'vaapi'];
const valid = ({ mode, hevc }) => modes.includes(mode) && typeof hevc === 'boolean' &&
  (!hevc || mode === 'auto' || mode === 'vaapi');
function readPolicy(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='transcode_settings'").get())
    return { mode: 'inherit', hevc: false };
  const row = db.prepare('SELECT * FROM transcode_settings WHERE id=1').get();
  if (!row || ![0, 1].includes(row.hevc) || !valid({ mode: row.mode, hevc: !!row.hevc }))
    throw Error('转码设置不完整，请核对原配置');
  return { mode: row.mode === 'inherit' && row.adaptive === 1 ? 'adaptive' : row.mode, hevc: !!row.hevc };
}
function savePolicy(db, { mode, hevc }) {
  // 首次保存才建表。只打开设置或检测硬件不会改动旧库。
  db.exec('SAVEPOINT transcode_save');
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS transcode_settings (
      id INTEGER PRIMARY KEY CHECK(id=1),
      mode TEXT NOT NULL CHECK(mode IN ('inherit','auto','x264','qsv','vaapi')),
      hevc INTEGER NOT NULL CHECK(hevc=0 OR (hevc=1 AND mode IN ('auto','vaapi')))
    )`);
    // 旧表的 mode 有 CHECK 约束。只在用户选择新模式时加一列；旧版本仍能读取部署默认值。
    const extended = db.prepare("SELECT 1 FROM pragma_table_info('transcode_settings') WHERE name='adaptive'").get();
    const adaptive = mode === 'adaptive';
    if (adaptive && !extended)
      db.exec('ALTER TABLE transcode_settings ADD COLUMN adaptive INTEGER NOT NULL DEFAULT 0 CHECK(adaptive IN (0,1))');
    db.prepare(`INSERT INTO transcode_settings(id,mode,hevc) VALUES(1,?,?)
      ON CONFLICT(id) DO UPDATE SET mode=excluded.mode, hevc=excluded.hevc`).run(adaptive ? 'inherit' : mode, Number(hevc));
    if (extended || adaptive) db.prepare('UPDATE transcode_settings SET adaptive=? WHERE id=1').run(Number(adaptive));
    db.exec('RELEASE transcode_save');
  } catch (error) {
    db.exec('ROLLBACK TO transcode_save; RELEASE transcode_save');
    throw error;
  }
}

export function createTranscodeSettings({ db, probe = probeWorker }) {
  let policy = readPolicy(db), capabilities = null, pending, saving = false;
  function status() {
    const deployment = transcodeDeployment();
    const { device, ...current } = transcodeEncoderCached() || {
      configured: deployment.encoder, active: 'pending', hevcDecoder: 'pending',
      vvcDecoder: 'software', hardware: false, reason: '首次转码时检测',
    };
    return { ...policy, hevcEnabled: hevcTranscodeEnabled(), deployment, current, capabilities };
  }
  function inspect() {
    pending ??= Promise.resolve().then(probe).then(value => capabilities = value).finally(() => { pending = null; });
    return pending;
  }
  const needsProbe = ({ mode }) => ['adaptive','auto','vaapi','qsv'].includes(mode === 'inherit' ? transcodeDeployment().encoder : mode);
  function activate(next, caps) {
    policy = next;
    activateTranscodeEncoder(selectTranscodeEncoder(next, caps), () => {
      // 已开始的任务持有旧快照，迟到的复测不得覆盖新的管理员选择。
      if (needsProbe(next)) inspect().then(result => {
        if (policy === next) activate(next, result);
      }).catch(() => {}); // 线程异常时保留已核实的选择，下次使用再测
    });
  }
  async function start() {
    if (policy.mode === 'inherit' && !transcodeDeployment().adaptive) return;
    activate(policy, needsProbe(policy) ? await inspect() : null);
  }
  async function change(body, authorize) {
    if (body?.action === 'probe' && Object.keys(body).length === 1) {
      await inspect();
      authorize();
      return status();
    }
    if (body?.action !== 'save' || Object.keys(body).length !== 3 || !valid(body))
      throw fail('BAD_INPUT', '请选择有效的编码和解码组合');
    const { mode, hevc } = body;
    if (hevc && !hevcTranscodeEnabled()) throw fail('BAD_INPUT', '部署配置已关闭 HEVC 转码');
    if (saving) throw fail('BUSY', '正在保存转码设置，请稍后重试');
    saving = true;
    try {
      const next = { mode, hevc };
      const caps = needsProbe(next) ? await inspect() : null;
      // 试转可能跨越登录失效、权限撤回或保护状态变化，写入前必须重新核实。
      authorize();
      if ((mode === 'vaapi' || mode === 'qsv') && !caps[mode].available)
        throw fail('BAD_INPUT', caps[mode].reason);
      if (hevc && !caps.hevc.available) throw fail('BAD_INPUT', caps.hevc.reason);
      savePolicy(db, next);
      activate(next, caps);
      return status();
    } finally { saving = false; }
  }
  return { start, status, change };
}
