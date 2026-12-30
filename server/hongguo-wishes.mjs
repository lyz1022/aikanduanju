// 只有剧名时保存个人心愿。搜索只产生候选，不能据同名结果建立订阅、认领片库或下载。
import { randomUUID } from 'node:crypto';
import { detailFailure } from './availability.mjs';
import { fail } from './errors.mjs';
import { firstTitleKey } from './hongguo-reminder.mjs';
import { premiereId, verifiedPremiere, sameWork } from './hongguo-premiere.mjs';

const source='hongguo',day=86400000;
function itemOf(d){
  return {source,id:d.id,title:d.title,cover:typeof d.cover==='string'?d.cover:'',
    ...(d.premiere?.status==='upcoming'&&{premiere:{status:'upcoming',releaseText:d.premiere.releaseText||''}}),
    ...(d.adult===true&&{adult:true})};
}

export function createWishes({db,now,authorize,allowed,stopped,catalog,lookup,ratings,commit,notify}){
  db.exec(`CREATE TABLE IF NOT EXISTS hongguo_wishes(
    owner INTEGER NOT NULL,key TEXT NOT NULL,title TEXT NOT NULL,normalized TEXT NOT NULL,
    enabled INTEGER NOT NULL,revision TEXT NOT NULL,candidates TEXT NOT NULL,
    last_check INTEGER NOT NULL,next_check INTEGER NOT NULL,message TEXT NOT NULL,
    PRIMARY KEY(owner,key),UNIQUE(owner,normalized));
    CREATE INDEX IF NOT EXISTS idx_hg_wishes_due ON hongguo_wishes(enabled,next_check);
    CREATE TRIGGER IF NOT EXISTS forget_hongguo_wishes AFTER DELETE ON users BEGIN
      DELETE FROM hongguo_wishes WHERE owner=OLD.id;
    END;`);
  const rows=db.prepare('SELECT * FROM hongguo_wishes WHERE owner=? ORDER BY rowid DESC');
  const row=db.prepare('SELECT * FROM hongguo_wishes WHERE owner=? AND key=?');
  const drop=db.prepare('DELETE FROM hongguo_wishes WHERE owner=? AND key=?');
  const due=db.prepare('SELECT * FROM hongguo_wishes WHERE enabled=1 AND next_check<=? ORDER BY next_check,rowid LIMIT 1');
  const save=db.prepare(`UPDATE hongguo_wishes SET last_check=?,next_check=?,candidates=?,message=?,revision=?
    WHERE owner=? AND key=? AND revision=?`);
  const candidate=db.prepare(`SELECT 1 FROM hongguo_wishes AS w,json_each(w.candidates) AS c
    WHERE w.owner=? AND w.enabled=1 AND json_extract(c.value,'$.id')=?
    AND json_extract(c.value,'$.premiere.status')='upcoming' LIMIT 1`);
  const running=new Map();
  function list(owner,{hideAdult=false}={}){
    if(!allowed(owner,source))return [];
    const {rated}=ratings();
    return rows.all(owner).map(w=>({
      key:w.key,title:w.title,enabled:!!w.enabled,lastCheckAt:w.last_check,nextCheckAt:w.enabled?w.next_check:0,
      revision:w.revision,message:w.message,
      candidates:JSON.parse(w.candidates).map(c=>rated(c)).filter(c=>!hideAdult||!c.adult)
    }));
  }
  async function refresh(w){
    const {owner,key,title,revision}=w;
    let candidates=JSON.parse(w.candidates),message,changed=false;
    try{
      const results=await catalog.searchTitles(source,title,1);
      if(results.source!==source||!Array.isArray(results.items))throw fail('UPSTREAM','未取得红果结果');
      const seen=new Set(),{rated}=ratings();
      const matches=results.items.filter(c=>{
        if(!premiereId(c?.id)||c.source&&c.source!==source||c.season>1||seen.has(c.id)||
           firstTitleKey(c.title)!==w.normalized)return false;
        seen.add(c.id);return true;
      }).slice(0,8).map(c=>itemOf(rated({...c,source})));
      changed=matches.some(item=>!candidates.some(c=>c.id===item.id));
      // 某一条检索通道暂时失败时，不能用另一个通道的同名已播剧挤掉原先的预约候选。
      const partial=results.partial||results.fallback||results.note;
      if(!matches.length&&partial)throw fail('UPSTREAM','未取得完整结果');
      candidates=partial?[...matches,...candidates.filter(c=>!seen.has(c.id))].slice(0,8):matches;
      message=candidates.length?'请打开详情核对剧名和版本，再确认订阅。':'尚未找到匹配作品，每天自动查找。';
    }catch{
      message='红果搜索暂时不可用，保留上次结果，稍后复查。';
    }
    if(stopped()||!allowed(owner,source))return;
    const at=now(),next=changed?randomUUID():revision;
    const event=changed?{owner,source,title,at,action:'candidate',wishKey:key,revision:next}:null;
    const store=()=>save.run(at,at+day,JSON.stringify(candidates),message,next,owner,key,revision);
    if(commit)commit(event,store);
    else if(store().changes&&event)notify?.(event);
  }
  function check(w){
    if(!running.has(w.revision))running.set(w.revision,refresh(w).finally(()=>running.delete(w.revision)));
    return running.get(w.revision);
  }
  async function scan(){
    if(running.size||stopped())return;
    const w=due.get(now());
    if(!w)return;
    if(!allowed(w.owner,source)){
      db.prepare('UPDATE hongguo_wishes SET next_check=? WHERE owner=? AND key=? AND revision=?').run(now()+day,w.owner,w.key,w.revision);
      return;
    }
    await check(w);
  }
  function permit(owner){
    authorize(owner);
    if(stopped()||!allowed(owner,source))throw fail('PROTECTED','当前账号不可使用红果预约');
  }
  async function change(owner,body,{hideAdult=false}={}){
    permit(owner);
    if(body?.source!==source)throw fail('BAD_INPUT','仅支持红果新剧');
    const {action,key}=body;
    const title=typeof body.title==='string'?body.title.trim():'';
    if(action==='resolve'){
      // 只接收页面已提取的十进制剧号，不处理分享者参数或任意 URL。
      if(!premiereId(title))throw fail('BAD_INPUT','请输入有效的红果剧号');
      let d;
      try{d=await lookup(title);}
      catch(err){
        const reason=detailFailure(err);
        if(reason==='restricted')throw fail('EPISODE_PERMISSION','红果暂不允许读取这部剧');
        if(!['missing','conflict','gone'].includes(reason)&&!['SERIES_REJECTED','EPISODE_EMPTY'].includes(err.code))
          throw fail('UPSTREAM','暂时无法核对红果剧号，请稍后重试');
      }
      permit(owner);
      if(!verifiedPremiere(d,title)&&!(sameWork(d,title)&&!d.premiere&&d.episodes?.length))
        return {unbound:true,title:'',message:'尚未核实这部剧的首播信息，可以直接搜索剧名或加入心愿单。'};
      const item=itemOf(ratings().rated(d));
      if(hideAdult&&item.adult)throw fail('PROTECTED','此项目在当前范围不可见');
      return {item};
    }
    if(action==='add'){
      const normalized=firstTitleKey(title);
      if(!normalized||title.length>80||/[\x00-\x1f\x7f]|:\/\/|[?&][\w-]+=|(?:encrypt_did|zlink|schemeParams|user_id|video_id)=/i.test(title))
        throw fail('BAD_INPUT','请填写 80 字以内的首播剧名，已有剧号可直接核对');
      if(rows.all(owner).length>=100)throw fail('BAD_INPUT','心愿单已满，请先整理已有心愿');
      const k=randomUUID();
      const result=db.prepare(`INSERT INTO hongguo_wishes VALUES(?,?,?,?,1,?,'[]',0,?,'等待首次查找')
        ON CONFLICT(owner,normalized) DO NOTHING`).run(owner,k,title,normalized,randomUUID(),now());
      if(!result.changes)throw fail('BAD_INPUT','这部剧已经在心愿单中');
      await check(row.get(owner,k));
    }else{
      const w=typeof key==='string' && row.get(owner,key);
      if(!w)throw fail('NOT_FOUND','心愿不存在');
      if(action==='remove')drop.run(owner,key);
      else if(action==='check'&&w.enabled)await check(w);
      else if(action==='resume'||action==='pause'){
        const enabled=action==='resume';
        db.prepare('UPDATE hongguo_wishes SET enabled=?,revision=?,next_check=? WHERE owner=? AND key=?')
          .run(+enabled,randomUUID(),now(),owner,key);
        if(enabled)await check(row.get(owner,key));
      }else throw fail('BAD_INPUT','请确认心愿状态和操作');
    }
    permit(owner);
    return {wishes:list(owner,{hideAdult})};
  }
  function confirm(owner,key,d){
    if(key===undefined)return;
    const wish=typeof key==='string'&&row.get(owner,key);
    if(!wish?.enabled||d?.source!==source||!JSON.parse(wish.candidates).some(c=>c.id===d.id)||
       firstTitleKey(d.title)!==wish.normalized)
      throw fail('BUSY','心愿候选已变化，请重新打开详情确认');
  }
  return {list,change,scan,confirm,hasCandidate:(owner,id)=>!!candidate.get(owner,id),consume:(owner,key)=>{if(key!==undefined)drop.run(owner,key);},
    busy:()=>running.size>0};
}
