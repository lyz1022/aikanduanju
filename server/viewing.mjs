// 观看用量和回放位置分别记录。UTC+8 自然日内对同一家庭成员的所有实际播放区间取并集。
import {createHash} from 'node:crypto';
import {fail} from './errors.mjs';

const MIN=60000, DAY=1440*MIN, OFFSET=480*MIN;
const dayAt=t=>Math.floor((t+OFFSET)/DAY), dateOf=d=>new Date(d*DAY).toISOString().slice(0,10);
const invalid=()=>{throw fail('BAD_INPUT','请核对观看时长、时段或日期');};
const deny=()=>{throw fail('PROTECTED','无权操作该账号的观看信息');};
const string=(s,n)=>typeof s==='string'&&s.length>0&&s.length<=n&&!/[\u0000-\u001f\u007f]/.test(s);
const num=(x,end)=>Number.isInteger(x)&&x>=0&&x<end;
const hash=(...args)=>createHash('sha256').update(JSON.stringify(args)).digest('hex');
const limitMessage=reason=>reason==='daily'?'今天的观看时间已用完':'当前不在允许观看的时段';
const defaults={revision:0,minutes:0,start:null,end:null};
const limited=p=>p.minutes>0||p.start!==null;

// 与服务器时间相交。跨午夜时每一日独立扣时，跨夜允许时段拆成两段。
function windows({start,end}){
  if(start===null)return [[0,DAY]];
  return start<end?[[start*MIN,end*MIN]]:[[0,end*MIN],[start*MIN,DAY]];
}
function addSpan(spans,start,end,remaining){
  // 重合部分不再扣时。即使两个设备的心跳错开也按真实区间计算。
  const next=[];
  let added=0,cursor=start;
  function fill(bound){
    const length=Math.min(bound-cursor,remaining-added);
    if(length>0){next.push([cursor,cursor+length]);added+=length;}
  }
  for(const interval of spans){
    fill(Math.min(end,interval[0]));
    next.push(interval);
    cursor=Math.max(cursor,interval[1]);
  }
  fill(end);
  const merged=[];
  for(const interval of next){
    const prev=merged.at(-1);
    if(prev&&prev[1]===interval[0])prev[1]=interval[1];
    else merged.push(interval);
  }
  return {spans:merged,added};
}
export function createViewing({db,access,now=Date.now,mature=()=>false}){
  db.exec(`
    CREATE TABLE IF NOT EXISTS viewing_policy(
      uid INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,revision INTEGER NOT NULL,
      minutes INTEGER NOT NULL,start INTEGER,end INTEGER,changed INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS viewing_days(
      uid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,day INTEGER NOT NULL,
      ms INTEGER NOT NULL CHECK(ms BETWEEN 0 AND 86400000), spans TEXT NOT NULL, PRIMARY KEY(uid,day));
    CREATE TABLE IF NOT EXISTS viewing_titles(
      uid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,day INTEGER NOT NULL,source TEXT NOT NULL,
      series TEXT NOT NULL,title TEXT NOT NULL, adult INTEGER NOT NULL,ms INTEGER NOT NULL,
      PRIMARY KEY(uid,day,source,series));
  `);
  const query=db.prepare('SELECT revision,minutes,start,end,changed FROM viewing_policy WHERE uid=?');
  const set=db.prepare('INSERT OR REPLACE INTO viewing_policy VALUES(?,?,?,?,?,?)');
  const role=db.prepare('SELECT role FROM family_roles WHERE uid=?');
  const total=db.prepare('SELECT COALESCE(SUM(ms),0) ms FROM viewing_days WHERE uid=?');
  const daily=db.prepare('SELECT ms,spans FROM viewing_days WHERE uid=? AND day=?');
  const used=db.prepare('SELECT ms FROM viewing_days WHERE uid=? AND day=?');
  const days=db.prepare('SELECT day,ms,spans FROM viewing_days WHERE uid=? AND day BETWEEN ? AND ? ORDER BY day');
  const trend=db.prepare('SELECT day,ms FROM viewing_days WHERE uid=? AND day BETWEEN ? AND ? ORDER BY day');
  const first=db.prepare('SELECT min(day) AS day FROM viewing_days WHERE uid=?');
  const put=db.prepare('INSERT OR REPLACE INTO viewing_days VALUES(?,?,?,?)');
  const titleRows=db.prepare(`SELECT day,source,series AS id,title,adult,ms FROM viewing_titles
      WHERE uid=? AND day BETWEEN ? AND ? ORDER BY day,source,series`);
  const track=db.prepare(`INSERT INTO viewing_titles VALUES(?,?,?,?,?,?,?) ON CONFLICT(uid,day,source,series)
      DO UPDATE SET ms=ms+excluded.ms,title=excluded.title,adult=max(adult,excluded.adult)`);
  const pulses=new Map();
  function status(uid,t=now(),p=query.get(uid)||defaults){
    const day=dayAt(t),pos=t+OFFSET-day*DAY,todayMs=used.get(uid,day)?.ms||0;
    const remainingMs=p.minutes?Math.max(0,p.minutes*MIN-todayMs):null;
    const window=windows(p).find(([s,e])=>pos>=s&&pos<e);
    const reason=!window?'window':remainingMs===0?'daily':'';
    let untilMs=reason?0:remainingMs;
    if(!reason&&p.start!==null&&(window[1]!==DAY||p.end===0)){
      untilMs=Math.min(remainingMs??Infinity,window[1]-pos);
    }
    // 午夜后额度重新计算。不能用前一天的剩余额度人为延长或缩短次日时间。
    if(!reason&&untilMs!=null&&untilMs>DAY-pos)untilMs=null;
    return {todayMs,remainingMs,untilMs,reason,allowed:!reason,limited:limited(p)};
  }
  function enforce(uid){
    const p=query.get(uid);
    if(!p||!limited(p))return false;
    const {reason}=status(uid,now(),p);
    if(reason)throw fail('PROTECTED',limitMessage(reason));
    return true;
  }
  function manage(actor,uid){
    if(!access.primary(actor)||!Number.isSafeInteger(uid)||uid<=0||uid===actor||
      !['child','member'].includes(role.get(uid)?.role))deny();
  }
  function configure(actor,b){
    if(!b||Array.isArray(b)||Object.keys(b).some(k=>!['uid','revision','minutes','start','end'].includes(k)))invalid();
    const {uid,revision,minutes,start,end}=b;
    manage(actor,uid);
    if(!num(minutes,1441)||!(start===null&&end===null||num(start,1440)&&num(end,1440)&&start!==end))invalid();
    const policy=query.get(uid)||defaults;
    if(revision!==policy.revision)throw fail('BUSY','限制已变化，请刷新后再保存');
    set.run(uid,revision+1,minutes,start,end,now());
    return report(actor,{uid});
  }
  function report(actor,{uid,date,month,adult=false}={}){
    const own=uid===undefined;
    if(!own)manage(actor,uid);
    else uid=actor;
    const t=now(),d=dayAt(t),p=query.get(uid)||defaults;
    let from=d-29,last=d;
    if(month!==undefined){
      if(!/^20[0-9]{2}-(0[1-9]|1[0-2])$/.test(month))invalid();
      const [y,m]=month.split('-').map(Number);
      from=Date.UTC(y,m-1,1)/DAY;
      last=Math.min(d,Date.UTC(y,m,1)/DAY-1);
      if(from>d)invalid();
    }
    const {revision,minutes,start,end}=p;
    // 角色由服务端读取，只有主管理员可以查看儿童的明细。普通成员分支不读取时段或剧目表。
    const child=role.get(uid)?.role==='child';
    const range=(own||child?days:trend).all(uid,from,last);
    const counts=new Map(range.map(r=>[r.day,r.ms]));
    const result={policy:{revision,minutes,start,end},...status(uid,t,p),totalMs:total.get(uid).ms,
      days:Array.from({length:last-from+1},(_,i)=>({date:dateOf(from+i),ms:counts.get(from+i)||0})),
      firstDate:dateOf(first.get(uid)?.day??d),today:dateOf(d)};
    if(!own&&!child)return result;
    if(!own&&child)result.childDetail=true;
    const selected=date===undefined?last:from+result.days.findIndex(row=>row.date===date);
    if(selected<from)invalid();
    const periods=[],hours=Array(24).fill(0),hour=60*MIN;
    for(const r of range){
      if(date!==undefined&&r.day!==selected)continue;
      for(const [start,end]of JSON.parse(r.spans)){
        for(let n=Math.floor(start/hour);n*hour<end;n++){
          hours[n]+=Math.min(end,(n+1)*hour)-Math.max(start,n*hour);
        }
        if(r.day!==selected)continue;
        const prev=periods.at(-1);
        if(prev&&start-prev.end<=MIN){prev.ms+=end-start;prev.end=end;}
        else periods.push({start,end,ms:end-start});
      }
    }
    const titles=new Map();
    if((!own&&child)||access.can(uid,'personal'))for(const row of titleRows.iterate(uid,date===undefined?from:selected,selected)){
      const {source,id,ms}=row,k=JSON.stringify([source,id]);
      const current=titles.get(k)||{source,id,ms:0,days:[],adult:false};
      current.adult||=!!row.adult;
      current.title=row.title;current.ms+=ms;current.days.push({date:dateOf(row.day),ms});
      titles.set(k,current);
    }
    const visible=[...titles.values()].filter(row=>access.canPlatform(uid,row.source)&&
      (adult||!row.adult&&!mature(row.source,row.id))).sort((a,b)=>b.ms-a.ms);
    return {...result,date:dateOf(selected),periods,hours,titles:visible};
  }
  function pulse({uid,login,sync=true},b){
    if(!b||!string(b.session,128)||!num(b.seq,Number.MAX_SAFE_INTEGER)||!b.seq||
      typeof b.active!=='boolean'||!num(b.elapsedMs,Number.MAX_SAFE_INTEGER)||!string(b.source,64)||
      !string(b.id,256)||!string(login,1024))invalid();
    const key=hash(uid,login,b.session),old=pulses.get(key),t=now(),p=query.get(uid)||defaults;
    if(old&&(old.source!==b.source||old.id!==b.id))invalid();
    if(old&&(b.seq<=old.seq||old.at>t||b.elapsedMs<old.elapsed))return status(uid,t,p);
    const visible=sync&&(access.can(uid,'personal')||role.get(uid)?.role==='child')&&string(b.title,512);
    const meta={source:b.source,id:b.id,seq:b.seq,elapsed:b.elapsedMs,active:b.active,at:t,
      adult:!!old?.adult||b.adult===true||mature(b.source,b.id),unreported:{...old?.unreported}};
    // 不接受客户端日期、身份或影片位置。重播/倍速按真实时间计。限制失联后的补报跨度。
    const delta=Math.min(15000,b.elapsedMs-(old?.elapsed||0),old?t-old.at:15000);
    const begin=Math.max(t-delta,p.changed||0);
    if(begin<t){
      db.exec('SAVEPOINT viewing_pulse');
      try{
        for(let d=dayAt(begin);d<=dayAt(t);d++){
          const midnight=d*DAY-OFFSET,prior=daily.get(uid,d);
          let ms=prior?.ms||0,spans=JSON.parse(prior?.spans||'[]');
          for(const [left,right] of windows(p)){
            const start=Math.max(left,begin-midnight),end=Math.min(right,t-midnight);
            if(start>=end)continue;
            const margin=(p.minutes?p.minutes*MIN:DAY)-ms;
            if(margin<=0)break;
            const merge=addSpan(spans,start,end,margin);
            ms+=merge.added;spans=merge.spans;
            if(visible&&merge.added)meta.unreported[d]=(meta.unreported[d]||0)+merge.added;
          }
          if(ms>(prior?.ms||0))put.run(uid,d,ms,JSON.stringify(spans));
        }
        // 不足十秒仅纳入时长，不创建观看历史或逐剧记录。未同步的电视始终只共享额度。
        if(visible&&b.elapsedMs>10000){
          for(const [d,ms]of Object.entries(meta.unreported)){
            track.run(uid,Number(d),b.source,b.id,b.title,+meta.adult,ms);
          }
          meta.unreported={};
        }
        db.exec('RELEASE viewing_pulse');
      }catch(e){db.exec('ROLLBACK TO viewing_pulse; RELEASE viewing_pulse');throw e;}
    }
    pulses.delete(key);pulses.set(key,meta);
    for(const [k,v]of pulses){
      if(pulses.size<=4096&&v.at>=t-1800000)break;
      pulses.delete(k);
    }
    return status(uid,t,p);
  }
  return {status,pulse,enforce,configure,report};
}
