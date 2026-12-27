// 旧版站点只有共享离线进度和跳过设置。导入只发生一次，显式清空的记录不会在重启时复活。
// 同一剧已有个人设置时保留个人值。共享订阅继续由原来的 owner=0 调度，不复制任务。
export function importSharedProgress(db,uid){
  if(!Number.isSafeInteger(uid)||uid<1)throw new Error('未找到主管理员');
  db.exec('SAVEPOINT import_shared_progress');
  try{
    db.exec('CREATE TABLE IF NOT EXISTS shared_progress_import (id INTEGER PRIMARY KEY CHECK(id=1),uid INTEGER NOT NULL)');
    const row=db.prepare('SELECT uid FROM shared_progress_import WHERE id=1').get();
    if(row&&row.uid!==uid)throw new Error('旧版进度已关联其他账号，请核对备份');
    if(!row){
      const has=name=>db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
      if(has('offline_seen'))db.prepare(`INSERT OR IGNORE INTO offline_seen(user_id,k,seen,at,pos,dur)
        SELECT ?,k,seen,at,pos,dur FROM offline_seen WHERE user_id=0`).run(uid);
      if(has('offline_state')){
        const insert=db.prepare('INSERT OR IGNORE INTO offline_state(k,value) VALUES(?,?)');
        for(const {k,value} of db.prepare("SELECT k,value FROM offline_state WHERE k LIKE '[\"skip\",0,%'").all()){
          const parts=JSON.parse(k);
          if(parts.length===4&&parts[0]==='skip'&&parts[1]===0)
            insert.run(JSON.stringify(['skip',uid,parts[2],parts[3]]),value);
        }
      }
      db.prepare('INSERT INTO shared_progress_import VALUES(1,?)').run(uid);
    }
    db.exec('RELEASE import_shared_progress');
  }catch(error){
    db.exec('ROLLBACK TO import_shared_progress;RELEASE import_shared_progress');
    throw error;
  }
}
