// 预约、改期、上线和首次入队均为一次性状态变化。通知失败时与状态一起保存重投凭据。
// 不让通知错误重放订阅或下载。仅在原订阅/心愿仍属于同一人、同一轮时重投。
export function createPremiereNotices({db,now,send,allowed}){
  db.exec(`CREATE TABLE IF NOT EXISTS hongguo_notice_retry(
    revision TEXT PRIMARY KEY,owner INTEGER NOT NULL,item TEXT NOT NULL,event TEXT NOT NULL,due INTEGER NOT NULL);
    CREATE TRIGGER IF NOT EXISTS forget_hg_sub_notice AFTER DELETE ON subscriptions WHEN OLD.source='hongguo' BEGIN
      DELETE FROM hongguo_notice_retry WHERE owner=OLD.owner AND item=OLD.vod_id;
    END;
    CREATE TRIGGER IF NOT EXISTS forget_hg_user_notice AFTER DELETE ON users BEGIN
      DELETE FROM hongguo_notice_retry WHERE owner=OLD.id;
    END;`);
  const retry=db.prepare('INSERT OR REPLACE INTO hongguo_notice_retry VALUES(?,?,?,?,?)');
  const due=db.prepare('SELECT * FROM hongguo_notice_retry WHERE due<=? ORDER BY rowid LIMIT 16');
  const done=db.prepare('DELETE FROM hongguo_notice_retry WHERE revision=?');
  const current=db.prepare("SELECT state FROM subscriptions WHERE owner=? AND source='hongguo' AND vod_id=?");
  function push(event){
    try{send(event);return true;}
    catch{
      retry.run(event.revision,event.owner,event.id||event.wishKey,JSON.stringify(event),now()+60000);
      return false;
    }
  }
  function commit(event,save){
    if(!send||!event)return save();
    db.exec('SAVEPOINT hg_notice');
    try{
      const result=save();
      if(result.changes)push(event);
      db.exec('RELEASE hg_notice');
      return result;
    }catch(e){db.exec('ROLLBACK TO hg_notice; RELEASE hg_notice');throw e;}
  }
  function flush(){
    if(!send)return;
    for(const row of due.all(now())){
      const e=JSON.parse(row.event);
      if(!allowed(row.owner,'hongguo')){done.run(row.revision);continue;}
      if(e.id){
        const s=JSON.parse(current.get(row.owner,e.id)?.state||'{}');
        if(!e.premiereKey||s.premiereKey!==e.premiereKey){done.run(row.revision);continue;}
        // 同一预约的首播和入队可能在一次检查中连续写入。改期和待核提示只接受最新证据。
        if(['reserved','released','queued'].includes(e.action))e.revision=s.premiereRevision;
        else if(s.premiereRevision!==e.revision){done.run(row.revision);continue;}
      }else{
        const wish=db.prepare('SELECT revision FROM hongguo_wishes WHERE owner=? AND key=? AND enabled=1').get(row.owner,e.wishKey);
        if(wish?.revision!==e.revision){done.run(row.revision);continue;}
      }
      try{send(e);done.run(row.revision);}
      catch{db.prepare('UPDATE hongguo_notice_retry SET due=? WHERE revision=?').run(now()+60000,row.revision);}
    }
  }
  return {commit,flush};
}
