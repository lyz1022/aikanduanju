// 仅在本套件构造的合成库内启动子进程。模拟中途退出，不经过 JS finally 或清理钩子。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {fixture} from './field-editor-fixture.mjs';
import {hasMetadataJournal} from '../metadata-journal.mjs';
import {digest} from '../archive-replace.mjs';

const script=String.raw`
import fs from 'node:fs/promises';
import path from 'node:path';
import {createDownloads} from '../downloads.mjs';
import {createOffline} from '../offline.mjs';
import {openDb} from '../db.mjs';
import {key,image} from './field-editor-fixture.mjs';
const root=process.argv[1],stop=process.argv[2];
const db=openDb(root),downloads=createDownloads({dataDir:root,log(){}});
await downloads.ready;
const app=createOffline({db,dataDir:root,downloads,canManage:true});
const request=(mode,extra={})=>app.action(0,'fieldeditor',{scope:'season',mode,...key,...extra});
const {version}=await request('read');
const {token}=await request('preview',{version,fields:{desc:{value:'中断测试'},poster:{value:image('purple').toString('base64')}}});
const original=fs.rename;
fs.rename=async (from,to)=>{
  await original(from,to);
  if(path.basename(to)===stop)process.exit(57);
};
await request('apply',{token});
`;
for(const [stop,committed] of [['season.nfo',false],['aikanduanju-season-01.json',false],['tasks.json',true]]){
  test('C06.3 子进程在 '+stop+' 切换后退出，重启依据索引'+(committed?'提交':'回退')+'全部图文',{timeout:45000},async t=>{
    const app=await fixture();t.after(()=>app.clean());app.offline.stop();
    const before=app.current(),content=await fs.readFile(before.archiveRecord.path);
    const child=spawn(process.execPath,['--input-type=module','-e',script,app.root,stop],{cwd:import.meta.dirname,stdio:['ignore','ignore','pipe']});
    let info='';child.stderr.on('data',chunk=>info+=chunk);
    const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve);});
    assert.equal(code,57,info);
    assert(await hasMetadataJournal(app.root));
    await app.restart();
    assert(!await hasMetadataJournal(app.root));
    const row=app.current(),doc=JSON.parse(await fs.readFile(row.archiveRecord.path,'utf8'));
    assert.deepEqual(row.editor,doc.editor);
    assert.equal(doc.desc,committed?'中断测试':'山海之约');
    assert.equal((await app.edit('read')).fields.desc.locked,committed);
    if(committed)assert(row.editor.season.desc.receipt&&row.editor.season.poster.locked);
    else assert(content.equals(await fs.readFile(row.archiveRecord.path)));
    for(const f of row.metadata){
      const bytes=await fs.readFile(f.path);
      assert.equal(f.digest,digest(bytes));
      assert.equal((await fs.lstat(f.path)).nlink,1);
      if(path.basename(f.path)==='season.nfo')assert.match(bytes.toString(),new RegExp('<plot>'+doc.desc+'</plot>'));
      if(f.path.endsWith('.jpg')&&path.join(row.library.seriesDir,'poster.jpg')!==f.path)assert.equal(f.origin,committed?'manual':'source');
    }
    const left=(await fs.readdir(row.dir)).filter(f=>f.startsWith('.aikan-art-'));
    assert.deepEqual(left,[]);
  });
}
