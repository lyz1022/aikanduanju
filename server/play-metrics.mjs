// 播放诊断与个人历史完全分开。仅存北京时间自然日、固定枚举与聚合直方图。
import { isArchivedSource } from "./source-archive.mjs";
import {fail} from './errors.mjs';
import {isMature} from './recommend-pool.mjs';

const DAY=86400000, DAYS=30;
const providers=new Set(['hongguo','haokan','hema','huangguo','huangtao','huangju','huolong','qimao','xifan','external']);
const routes=new Set(['local','transcode','direct','proxy','resolve']);
const reasons=new Set(['network','decode','timeout','format','source','other']);
const timed=new Set(['frame','next','warm','stall']);
const bucket=ms=>{
  const step=ms<=3000?25:ms<=60000?250:1000;
  return Math.ceil(ms/step)*step;
};
const invalid=()=>{throw fail('BAD_INPUT','播放诊断参数无效');};
const distribution=()=>({count:0,totalMs:0,bins:new Map()});
function add(stat,row) {
  stat.count+=row.n;
  stat.totalMs+=row.total;
  stat.bins.set(row.slot,(stat.bins.get(row.slot)||0)+row.n);
}
function finish(stat) {
  const {count,totalMs,bins}=stat;
  let seen=0,p50=null,p95=null;
  for(const [slot,n] of [...bins].sort((a,b)=>a[0]-b[0])){
    seen+=n;
    if(seen>=count*.5)p50??=slot;
    if(seen>=count*.95){p95=slot;break;}
  }
  return {count,totalMs,p50,p95};
}

export function createPlayMetrics({db,now=Date.now,sources}){
  db.exec(`
    CREATE TABLE IF NOT EXISTS play_metric_settings (
      id INTEGER PRIMARY KEY CHECK(id=1),enabled INTEGER NOT NULL,epoch INTEGER NOT NULL);
    INSERT OR IGNORE INTO play_metric_settings VALUES (1,1,1);
    CREATE TABLE IF NOT EXISTS play_metric_counts (
      day INTEGER NOT NULL,adult INTEGER NOT NULL,source TEXT NOT NULL,route TEXT NOT NULL,
      kind TEXT NOT NULL,reason TEXT NOT NULL,slot INTEGER NOT NULL,n INTEGER NOT NULL,total INTEGER NOT NULL,
      PRIMARY KEY(day,adult,source,route,kind,reason,slot)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS play_metric_encodes (
      day INTEGER NOT NULL,decoder TEXT NOT NULL,encoder TEXT NOT NULL,fallback INTEGER NOT NULL,n INTEGER NOT NULL,
      PRIMARY KEY(day,decoder,encoder,fallback)) WITHOUT ROWID;`);
  const day=()=>Math.floor((now()+8*3600000)/DAY);
  const settings=db.prepare('SELECT enabled,epoch FROM play_metric_settings WHERE id=1');
  const set=db.prepare('UPDATE play_metric_settings SET enabled=?, epoch=epoch+1 WHERE id=1');
  const count=db.prepare(`INSERT INTO play_metric_counts VALUES (?,?,?,?,?,?,?,1,?)
    ON CONFLICT DO UPDATE SET n=n+1,total=total+excluded.total`);
  const encode=db.prepare(`INSERT INTO play_metric_encodes VALUES (?,?,?,?,1)
    ON CONFLICT DO UPDATE SET n=n+1`);
  const trim=['play_metric_counts','play_metric_encodes'].map(table=>db.prepare('DELETE FROM '+table+' WHERE day<?'));
  const query=db.prepare(`SELECT source,route,kind,reason,slot,sum(n) n,sum(total) total FROM play_metric_counts
    WHERE day BETWEEN ? AND ? AND adult<=? GROUP BY source,route,kind,reason,slot`);
  const codecs=db.prepare(`SELECT decoder,encoder,fallback,sum(n) count FROM play_metric_encodes
    WHERE day BETWEEN ? AND ? GROUP BY decoder,encoder,fallback`);
  let state=settings.get(),closed=false,previousDay;
  const config=()=>({enabled:!!state.enabled&&!closed,epoch:state.epoch});
  function expire(){
    const today=day();
    if(today===previousDay||closed)return;
    for(const q of trim)q.run(today-DAYS+1);
    previousDay=today;
  }
  expire();
  const timer=setInterval(()=>{try{expire();}catch{/* 稍后再试，读取时仍按日期筛选 */}},60000);
  timer.unref?.();

  function sample(data){
    if(isArchivedSource(data?.source)||!config().enabled||data?.epoch!==state.epoch)return {...config(),accepted:false};
    const {route,kind}=data;
    if(!routes.has(route))invalid();
    const source=providers.has(data.source)?data.source:'other';
    const adult=data.adult===true||isMature({source},sources);
    let ms=0,reason='';
    if(timed.has(kind)){
      if(!Number.isSafeInteger(data.ms)||data.ms<=0||data.ms>DAY||route==='resolve')invalid();
      ms=data.ms;
    }else if(kind==='failure'){
      if(!reasons.has(data.reason))invalid();
      reason=data.reason;
    }else if(kind!=='recovered')invalid();
    expire();
    count.run(day(),Number(adult),source,route,kind,reason,bucket(ms),ms);
    return {...config(),accepted:true};
  }

  // 只由服务端实际生成分片的路径调用。预取可能预先生成分片，次数不代表播放次数。
  function beginEncode(){
    const {enabled,epoch}=config();
    if(!enabled)return;
    return ({decoder,encoder,fallback=false})=>{
      if(closed||epoch!==state.epoch||!state.enabled)return;
      if(!['h264_vaapi','h264_qsv','libx264'].includes(encoder)||
        !(decoder==='software'||decoder==='vaapi'&&encoder==='h264_vaapi'||decoder==='qsv'&&encoder==='h264_qsv')||
        fallback&&decoder!=='software')return;
      expire();
      encode.run(day(),decoder,encoder,Number(fallback===true));
    };
  }

  function report({adult=false}={}){
    expire();
    const groups=new Map(),today=day(),start=today-DAYS+1;
    for(const row of query.iterate(start,today,Number(adult===true))){
      const {source,route,kind,reason,n}=row;
      if(isArchivedSource(source)||(adult!==true&&isMature({source},sources)))continue;
      const key=source+'|'+route;
      if(!groups.has(key))groups.set(key,{source,route,frame:distribution(),next:distribution(),
        warm:distribution(),stall:distribution(),failures:{},recovered:0});
      const group=groups.get(key);
      if(kind==='failure')group.failures[reason]=(group.failures[reason]||0)+n;
      else if(kind==='recovered')group.recovered+=n;
      else {
        add(group[kind],row);
        if(kind==='warm')add(group.next,row);
        if(kind==='warm'||kind==='next')add(group.frame,row);
      }
    }
    const rows=[...groups.values()].map(group=>{
      for(const k of timed)group[k]=finish(group[k]);
      return group;
    });
    const encodes=codecs.all(start,today).map(r=>({...r,fallback:!!r.fallback}));
    return {...config(),days:DAYS,rows,encodes};
  }

  function change(body){
    if(closed||body?.epoch!==state.epoch)throw fail('BUSY','播放诊断设置已变化，请刷新');
    const clear=body.clear===true,toggle=typeof body.enabled==='boolean';
    if(toggle===clear)invalid();
    if(toggle&&body.enabled===!!state.enabled)return config();
    db.exec('SAVEPOINT play_metrics');
    try{
      if(clear)db.exec('DELETE FROM play_metric_counts;DELETE FROM play_metric_encodes;');
      set.run(toggle?Number(body.enabled):state.enabled);
      const next=settings.get();
      db.exec('RELEASE play_metrics');
      state=next;
    }catch(error){
      db.exec('ROLLBACK TO play_metrics;RELEASE play_metrics');throw error;
    }
    return config();
  }
  function stop(){closed=true;clearInterval(timer);}
  return {config,report,sample,beginEncode,change,stop};
}
