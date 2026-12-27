// C04/C05 在独立临时目录生成所有资料和索引；不读取当前站点或调用真实来源。
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,readFileSync,statSync} from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {openDb} from '../db.mjs';

export const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
export function setup(t){
  const root=mkdtempSync(path.join(tmpdir(),'aikan-daily-'));
  const dataDir=path.join(root,'data'),backupDir=path.join(root,'daily');
  const join=(...p)=>path.join(dataDir,...p);
  for(const dir of [backupDir,join('downloads'),join('online-posters'),join('sources')])mkdirSync(dir,{recursive:true,mode:0o700});
  const db=openDb(dataDir);
  db.exec(`CREATE TABLE offline_state(k TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE offline_seen(user_id INTEGER,k TEXT,seen INTEGER,at INTEGER,pos REAL,dur REAL,PRIMARY KEY(user_id,k));
    INSERT INTO users VALUES (7,'private-user','pass-hash-never-show','salt',1);
    INSERT INTO history(user_id,source,vod_id,updated_at) VALUES (7,'hongguo','101',1);
    INSERT INTO subscriptions VALUES (0,'hongguo','101','rev1',1,'{}','{}',1,1);
    INSERT INTO offline_state VALUES ('["clean","hongguo","101","148"]','true');
    INSERT INTO offline_seen VALUES (7,'["hongguo","102","01"]',0,1,20,60);`);
  const write=(file,data)=>{const bytes=Buffer.isBuffer(data)?data:Buffer.from(data);writeFileSync(file,bytes);
    const st=statSync(file);
    return {path:file,digest:hash(bytes),bytes:st.size,modified:st.mtimeMs,dev:st.dev,ino:st.ino};};
  const tasks=[1,2].map(n=>{
    const seriesId=String(100+n),seriesDir=join('shorts','合成剧'),dir=path.join(seriesDir,'Season 0'+n);
    mkdirSync(dir,{recursive:true});
    const file='1.mp4',media=write(path.join(dir,file),'video'+n);
    const doc=JSON.stringify({format:'aikanduanju/season',version:1,source:'hongguo',seriesId,season:n,groupId:'g',episodes:[]});
    return {id:'dl-test-00000'+n,status:'done',title:'合成剧'+n,source:'hongguo',seriesId,dir,
      library:{season:n,seriesDir,groupId:'g',root:join('shorts')},
      metadata:[write(path.join(dir,'poster.jpg'),'poster'+n),write(path.join(dir,'season.nfo'),'<season>'+n+'</season>')],
      archiveRecord:write(path.join(dir,'aikanduanju-season-0'+n+'.json'),doc),
      episodes:[{epId:'01',file,number:1,index:0,status:'done',bytes:media.bytes,modified:media.modified}],merged:{status:'none'}};
  });
  const index=join('downloads','tasks.json'),save=(rows=tasks,queue=[])=>write(index,JSON.stringify({version:1,tasks:rows,queue}));
  save();
  write(join('downloads','settings.json'),'{"subdir":"shorts"}');
  write(join('online-posters','poster-settings.json'),'{"limitMB":512}');
  write(join('online-posters','regenerated.poster'),'unrelated');
  write(join('sources','test.js'),'/* source */');
  write(join('config.json'),'{"secret":"must-not-appear"}');
  let clock=Date.UTC(2026,0,1,3,10),closed=false;
  const close=()=>{if(!closed){db.close();closed=true;}};
  t.after(()=>{close();rmSync(root,{recursive:true,force:true,maxRetries:3});});
  const notices=[],ctx={dataDir,backupDir,db,now:()=>clock,version:'2.4.0',inbox:{record:item=>notices.push(item)}};
  return {...ctx,ctx,join,index,tasks,save,write,close,root,notices,
    advance:n=>clock+=n,load:()=>JSON.parse(readFileSync(index,'utf8'))};
}
