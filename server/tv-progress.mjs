import {randomUUID} from 'node:crypto';
import {fingerprint} from './tv-accounts.mjs';
import {fail} from './errors.mjs';
const ignored=()=>({ok:true,ignored:true});
const bad=()=>{throw fail('BAD_INPUT','播放会话或分集无效');};
const positive=n=>Number.isSafeInteger(n)&&n>0;

// 同步账号还须持有账号层的最新播放权。电视专用凭据不写入个人登录表。
export function tvProgress({db,users,playSessions,now=Date.now,presence}){
  db.exec(`CREATE TABLE IF NOT EXISTS tv_completed(
    account INTEGER NOT NULL REFERENCES tv_accounts(id) ON DELETE CASCADE,
    source TEXT NOT NULL,series TEXT NOT NULL,episode TEXT NOT NULL,local INTEGER NOT NULL,
    PRIMARY KEY(account,source,series,episode,local)) WITHOUT ROWID`);
  const complete=db.prepare('INSERT OR IGNORE INTO tv_completed VALUES(?,?,?,?,?)');
  const heads=db.prepare('SELECT * FROM tv_sessions WHERE version=? AND account=? AND login=?');
  const prior=db.prepare('SELECT * FROM tv_history WHERE account=? ORDER BY stamp DESC LIMIT 200');
  const put=db.prepare('INSERT OR REPLACE INTO tv_history VALUES(?,?,?,?,?)');
  const channel=Object.fromEntries(['l','h','status'].map(k=>[k,db.prepare(
    'UPDATE tv_sessions SET '+k+'=? WHERE version=? AND '+k+'<?')]));
  function txn(run){
    db.exec('SAVEPOINT tv_progress');
    try{const result=run();db.exec('RELEASE tv_progress');return result;}
    catch(err){db.exec('ROLLBACK TO tv_progress; RELEASE tv_progress');throw err;}
  }
  function start(actor,item,entry){
    const session=randomUUID(),{source,id,episodeId}=item;
    if(!source||!id||!episodeId)bad();
    const result=txn(()=>{
      const scope=fingerprint(source,id),sid=fingerprint(session);
      const insert=db.prepare('INSERT OR REPLACE INTO tv_sessions(account,scope,media,login,sid) VALUES(?,?,?,?,?)');
      const version=Number(insert.run(actor.account,scope,fingerprint(episodeId),actor.login,sid).lastInsertRowid);
      if(actor.sync)playSessions.tvStart(actor.owner,scope,episodeId,actor.login,sid);
      return {session,version};
    });
    presence?.start?.(actor,item,entry,result.version);
    return result;
  }
  function check(actor,p){
    if(!p||typeof p.session!=='string'||!positive(p.version)||!positive(p.seq)||typeof p.active!=='boolean')return;
    const ref=heads.get(p.version,actor.account,actor.login);
    return ref?.sid===fingerprint(p.session)?ref:null;
  }
  function status(actor,p){
    const row=check(actor,p);
    if(!row||!channel.status.run(p.seq,p.version,p.seq).changes)return ignored();
    if(p.seq>Math.max(row.h,row.l))presence?.update?.(actor,p);
    return {ok:true};
  }
  function accept(actor,kind,item,entry,write){
    const p=item.play,row=check(actor,p),key=kind==='history'?'h':'l';
    const source=item.source,id=key==='l'?item.seriesId:item.id,episodeId=key==='l'?item.id:item.episodeId;
    if(!row||row.scope!==fingerprint(source,id)||row.media!==fingerprint(episodeId)||
      !Number.isFinite(item.watchedMs)||item.watchedMs<=10000||!Number.isFinite(item.dur)||item.dur<=0||
      !Number.isFinite(item.pos)||item.pos<0||!entry)return ignored();
    const result=txn(()=>{
      if(!channel[key].run(p.seq,p.version,p.seq).changes)return ignored();
      const stamp=now();
      const commit=at=>{
        if(key==='l')return write(item);
        const data={source,id,title:entry.title,episodeId,epName:entry.name,epIdx:entry.index,lineIdx:0,lineName:entry.local?'本地播放':'在线播放',
          adult:entry.adult,pos:Math.min(item.pos,item.dur),dur:item.dur,watchedMs:item.watchedMs,at};
        if(actor.sync)return users.putHistory(actor.owner,data);
        put.run(actor.account,source,id,JSON.stringify(data),stamp);
        if(!entry.adult&&item.pos>=item.dur*.95&&item.pos<=item.dur)
          complete.run(actor.account,source,id,episodeId,Number(!!entry.local));
        return {ok:true};
      };
      if(!actor.sync)return commit(stamp);
      return playSessions.tvAccept(actor.owner,actor.login,row.sid,source,id,p,kind,commit);
    });
    if(!result?.ignored&&p.seq>Math.max(row.h,row.l,row.status))
      presence?.update?.(actor,p,{source,id,episodeId},entry);
    return result;
  }
  function history(actor){
    return actor.sync?users.listHistory(actor.owner,200):prior.all(actor.account).map(row=>JSON.parse(row.content));
  }
  return {start,status,history,accept};
}
