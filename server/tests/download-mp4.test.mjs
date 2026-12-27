import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { downloadMp4 } from '../download-mp4.mjs';

test('站内 MP4 逐段读至声明总长，拒绝重复首段、跳段、长度变化及中途取消', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aikan-range-'));
  const data = Buffer.alloc(2097152 + 14958, 7);
  data.writeUInt32BE(32); data.write('ftyp',4); data.fill(2,2097152);
  const server = createServer((req, res) => {
    const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range);
    if (!m || req.headers.authorization !== 'Bearer local-test') return res.writeHead(400).end();
    const start = Number(m[1]), end = Math.min(Number(m[2]),data.length-1);
    const mode = req.url.split('=')[1];
    if (start && mode === 'repeat') return res.writeHead(200).end(data);
    const from = start && mode === 'skip' ? start + 1 : start;
    const size = data.length + (start && mode === 'change' ? 2 : 0);
    res.writeHead(206,{'Content-Range': 'bytes '+from+'-'+end+'/'+size}).end(data.subarray(from,end+1));
  });
  t.after(async () => {server.close();server.closeAllConnections();await rm(dir,{recursive:true,force:true});});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const selfBase = 'http://127.0.0.1:'+server.address().port;
  function run(mode) {
    const ctrl = new AbortController();
    return downloadMp4({ selfBase, route:'/api/media?case='+mode, token:'local-test',
      tmp:path.join(dir,mode), signal:ctrl.signal, progress(){ if (mode==='abort') ctrl.abort(); } });
  }
  await run('full');
  assert.deepEqual(await readFile(path.join(dir,'full')), data);
  for (const mode of ['repeat','skip','change','abort']) await assert.rejects(run(mode));
});
