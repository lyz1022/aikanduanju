// 申请只保存孩子主动填写的内容。提交、查询和通知绝不返回待授权片库或搜索结果。
import {randomUUID} from 'node:crypto';
import {fail} from './errors.mjs';
const forbidden=()=>{throw fail('PROTECTED','当前账号不能处理这份申请');};
const invalid=()=>{throw fail('BAD_INPUT','请核对申请内容或刷新后重试');};
function exact(body,keys){
  if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length!==keys.length||
     !keys.every(key=>Object.hasOwn(body,key)))invalid();
}
export function createChildRequests({access,family,db,now=Date.now}){
  db.exec(`
    CREATE TABLE IF NOT EXISTS child_view_requests (
      id TEXT PRIMARY KEY, uid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title TEXT NOT NULL, season INTEGER NOT NULL, at INTEGER NOT NULL,
      state TEXT NOT NULL, resolved INTEGER, acknowledged INTEGER DEFAULT 0 NOT NULL);
    CREATE INDEX IF NOT EXISTS child_waiting ON child_view_requests(uid,state,at);
    CREATE TRIGGER IF NOT EXISTS child_request_role AFTER UPDATE OF role ON family_roles
    WHEN OLD.role='child' AND NEW.role<>'child' BEGIN
      DELETE FROM child_view_requests WHERE uid=OLD.uid;
    END;
  `);
  const waiting=db.prepare(`SELECT r.id,r.uid,r.title,r.season,r.at FROM child_view_requests r
    JOIN family_accounts a USING(uid) JOIN family_roles f USING(uid)
    WHERE a.enabled=1 AND f.role='child' AND r.state='pending' ORDER BY r.at`);
  const mine=db.prepare(`SELECT id,title,season,at,state,resolved,acknowledged FROM child_view_requests WHERE uid=?
    ORDER BY (state='pending') DESC,coalesce(resolved,at) DESC,rowid DESC LIMIT 50`);
  const pending=db.prepare("SELECT * FROM child_view_requests WHERE uid=? AND id=? AND state='pending'");
  const insert=db.prepare("INSERT INTO child_view_requests(id,uid,title,season,at,state) VALUES(?,?,?,?,?,'pending')");
  const child=uid=>{const p=access.profile(uid);return p.role==='child'&&p.enabled;};
  function list(uid,body){
    if(!child(uid))forbidden();
    if(body!==undefined){
      if(body?.action==='ack'){
        exact(body,['action','ids']);
        if(!Array.isArray(body.ids)||!body.ids.length||body.ids.length>50||
            body.ids.some(id=>typeof id!=='string'||id.length!==36))invalid();
        db.prepare("UPDATE child_view_requests SET acknowledged=1 WHERE uid=? AND state<>'pending' AND id IN (SELECT value FROM json_each(?))")
          .run(uid,JSON.stringify(body.ids));
      }else if(body?.action==='withdraw'){
        exact(body,['action','id']);
        if(typeof body.id!=='string'||!pending.get(uid,body.id))invalid();
        db.prepare("UPDATE child_view_requests SET state='withdrawn',resolved=?,acknowledged=1 WHERE uid=? AND id=?").run(now(),uid,body.id);
      }else{
        exact(body,['action','title','season']);
        const {title,season}=body;
        if(body.action!=='ask'||typeof title!=='string'||!title.trim()||title.length>80||/[\p{Cc}\p{Cf}]/u.test(title)||
           !Number.isSafeInteger(season)||season<1||season>999)invalid();
        const text=title.trim().normalize('NFC'),at=now();
        if(db.prepare("SELECT 1 FROM child_view_requests WHERE uid=? AND state='pending' AND title=? AND season=?").get(uid,text,season))
          throw fail('CONFLICT','这份申请正在等家长处理');
        if(db.prepare("SELECT count(*) n FROM child_view_requests WHERE uid=? AND (state='pending' OR at>=?)").get(uid,at-3600000).n>=10)
          throw fail('RATE_LIMITED','待审或近期申请较多，请稍后再试');
        insert.run(randomUUID(),uid,text,season,at);
      }
    }
    return {items:mine.all(uid)};
  }
  function review(user,body){
    if(!access.primary(user.id))forbidden();
    const yes=body?.action==='approve';
    exact(body,['action','id','uid','revision',...(yes?['source','seriesId','groupId']:[])]);
    const {id,uid,revision,source,seriesId,groupId}=body;
    if((!yes&&body.action!=='reject')||typeof id!=='string'||!Number.isSafeInteger(uid)||revision!==access.revision())invalid();
    const r=pending.get(uid,id);
    if(!r||!child(uid))forbidden();
    db.exec('SAVEPOINT child_review');
    try{
      if(yes){
        // 管理员必须选定本人片库的一季。复用主动核准的分级、平台、归属、当前登录校验。
        const item=family.adminInfo(user.id).library.find(v=>v.source===source&&v.seriesId===seriesId);
        if(!item||item.groupId!==groupId||item.season!==r.season)forbidden();
        family.change(user,{action:'approval',uid,revision,source,seriesId,value:true},false);
      }
      const done=db.prepare("UPDATE child_view_requests SET state=?,resolved=? WHERE uid=? AND id=? AND state='pending'")
        .run(yes?'approved':'rejected',now(),uid,id);
      if(done.changes!==1)invalid();
      family.audit(user.id,yes?'request-approve':'request-reject',uid);
      db.exec('RELEASE child_review');
      return {uid,revision:access.revision()};
    }catch(e){db.exec('ROLLBACK TO child_review; RELEASE child_review');throw e;}
  }
  function summary(uid){
    if(access.primary(uid)){
      const count=waiting.all().length;
      return count?{kind:'parent',count}:undefined;
    }
    if(!child(uid))return;
    const count=mine.all(uid).filter(r=>r.resolved&&!r.acknowledged).length;
    return count?{kind:'child',count}:undefined;
  }
  return {list,review,summary,waiting:uid=>access.primary(uid)?waiting.all():undefined};
}
