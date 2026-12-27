// node server/tests/restore-scale.mjs。使用 A12 固定种子的 4 万集任务，生成同数目的媒体路径。
// 为便于验证未复制视频，除一条合成 MP4 外仅为小占位文件。此演练不评价视频解码。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {fixture,manifest} from './library-scale.mjs';
import {setup} from './backup-fixture.mjs';
import {createBackups} from '../backup.mjs';
import {episodeNfo} from '../episode-nfo.mjs';
import {createRestore} from '../restore-preview.mjs';

const cleanup=[];
const s=setup({after:f=>cleanup.push(f)});
const api=createBackups(s.ctx);
try{
  const count=40000;
  const {tasks,states,stale}=fixture(count,s.dataDir);
  const index=s.db.prepare("INSERT INTO subscriptions VALUES (0,'hongguo',?,?,1,'{}',?,1,1)");
  const started=performance.now();
  let items=0;
  const sidecars=new Map();
  const video=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=blue:s=80x128:d=0.4','-c:v','libx264',
    '-pix_fmt','yuv420p','-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1']);
  const poster=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=teal:s=64x92','-frames:v','1','-c:v','mjpeg','-f','image2pipe','pipe:1']);
  s.db.exec('BEGIN');
  for(const [i,t] of tasks.filter(t=>t.status==='done').entries()){
    index.run(t.seriesId,'rev'+i,JSON.stringify(states[i]));
    fs.mkdirSync(t.dir,{recursive:true});
    for(const ep of t.episodes){
      const bytes=items++===0?video:Buffer.from(ep.epId);
      fs.writeFileSync(path.join(t.dir,ep.file),bytes,{flag:'wx'});
      ep.bytes=ep.total=bytes.length;
      const sidecar=path.join(t.dir,ep.file.slice(0,-4)+'.nfo');
      const xml=episodeNfo({show:t.title,season:t.library.season,episode:ep.number,title:ep.name});
      fs.writeFileSync(sidecar,xml,{flag:'wx'});
      sidecars.set(path.relative(s.dataDir,sidecar),xml);
    }
    t.metadata=[s.write(path.join(t.dir,'poster.jpg'),poster),s.write(path.join(t.dir,'season.nfo'),'<season>1</season>')];
    t.archiveRecord=s.write(path.join(t.dir,'aikanduanju-season-01.json'),JSON.stringify({source:t.source,seriesId:t.seriesId,
      version:1,format:'aikanduanju/season',season:1,episodes:t.episodes.map(e=>({id:e.epId,number:e.number,file:e.file}))}));
  }
  s.db.exec('COMMIT');
  assert.equal(items,count);
  const target=path.join(s.root,'temporary');fs.mkdirSync(target,{mode:0o700});
  const queued=['dl-queue-000001','dl-queue-000002'];
  for(const id of queued)tasks.push({...tasks[0],id,status:'queued',episodes:[{number:1,epId:id,status:'pending'}]});
  s.save(tasks,queued);
  const before=manifest(tasks),startBackup=performance.now();
  const point=await api.run();
  const startRestore=performance.now();
  const result=await createRestore({...s.ctx,api}).rehearse(point.id,target);
  const b=new DatabaseSync(path.join(target,'hongguo.db'),{readOnly:true});
  assert.equal(b.prepare('SELECT COUNT(*) n FROM users').get().n,1);
  assert.equal(b.prepare('SELECT COUNT(*) n FROM subscriptions').get().n,states.length+1);
  assert.equal(b.prepare('SELECT COUNT(*) n FROM offline_state').get().n,1);
  b.close();
  // 只比对已登记视频对应的分集文件，不能把剧、季 NFO 或空位计入成功数。
  assert.equal(sidecars.size,count);
  for(const [name,xml] of sidecars){
    assert.equal(fs.readFileSync(path.join(target,name),'utf8'),xml);
    assert.equal(fs.readFileSync(path.join(s.dataDir,name),'utf8'),xml);
  }
  const after=JSON.parse(fs.readFileSync(path.join(target,'downloads','tasks.json')));
  assert.deepEqual(after.queue,queued);
  assert.equal(manifest(after.tasks),before);
  assert.equal(manifest(s.load().tasks),before);
  assert.equal(result.videoCount,count);
  assert.equal(result.artwork,states.length);
  assert.equal(result.archives,states.length);
  assert.equal(result.matches,true);
  const copied=fs.readdirSync(target,{recursive:true}).filter(name=>name.endsWith('.mp4')).length;
  assert.equal(copied,0);
  const elapsed=performance.now()-startRestore;
  assert.ok(elapsed<30*60*1000);
  console.log(JSON.stringify({os:os.platform()+'/'+os.arch(),node:process.version,at:new Date().toISOString(),seed:240,
    unique:count,episodeNfoCompared:sidecars.size,normalMP4:1,placeholders:count-1,staleFixtures:stale.length,setupMs:startBackup-started,
    backupMs:startRestore-startBackup,restoreAndVerifyMs:elapsed,bytes:point.bytes,sameTaskDigest:true,
    videoCopies:copied,...result},null,2));
}finally{
  await api.stop();
  for(const f of cleanup.reverse())f();
}
