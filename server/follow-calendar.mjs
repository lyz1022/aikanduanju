// 月历是已核实排期和增量的只读投影。追更检查只在原流程成功后补充观察记录。
import calendar from '../web/season-calendar.js';
import {calendarChange,keepChange,trackReleases,weakerDate} from './release-changes.mjs';
import {seasonTag} from './library.mjs';
import {seasonTable} from './subscriptions.mjs';
import {isOfficialReservation} from './season-calendar.mjs';
import {premiereId} from './hongguo-premiere.mjs';
import {isMature} from './recommend-pool.mjs';
const k=(source,id)=>JSON.stringify([source,id]);
const cnDate=ms=>new Date(ms+8*3600000).toISOString().slice(0,10);
const count=n=>Number.isSafeInteger(n)&&n>0;
const parse=s=>{try{return JSON.parse(s);}catch{return null;}};
// 只有已核实季表的跨季首次发现记录能给「已上线」落日。不能用预约、轮询或入库时间补日期。
function firstPlayable(row,source,id,season,today){
  const date=row.detected;
  if(source!=='hongguo'||row.available!==true||!count(season)||row.season===season||
      typeof row.id!=='string'||!/^[1-9]\d{0,29}$/.test(row.id)||row.id===id||
      typeof date!=='string'||!/^20\d{2}-\d{2}-\d{2}$/.test(date)||date>today)return '';
  const stamp=Date.parse(date+'T00:00:00Z');
  return Number.isFinite(stamp)&&new Date(stamp).toISOString().slice(0,10)===date?date:'';
}
export function createFollowCalendar({db,now=Date.now,log=console.warn}){
  db.exec(`
    CREATE TABLE IF NOT EXISTS follow_calendar_log (
      kind TEXT NOT NULL, owner INTEGER NOT NULL, source TEXT NOT NULL, series TEXT NOT NULL, started INTEGER NOT NULL,
      high INTEGER NOT NULL, updated INTEGER NOT NULL, info TEXT NOT NULL,
      PRIMARY KEY(kind,owner,source,series));
    CREATE TRIGGER IF NOT EXISTS follow_calendar_unfollow AFTER DELETE ON follows BEGIN
      DELETE FROM follow_calendar_log WHERE kind='follow' AND owner=OLD.user_id AND source=OLD.source AND series=OLD.vod_id;
    END;
    CREATE TRIGGER IF NOT EXISTS follow_calendar_unsubscribe AFTER DELETE ON subscriptions BEGIN
      DELETE FROM follow_calendar_log WHERE kind='subscription' AND owner=OLD.owner AND source=OLD.source AND series=OLD.vod_id;
    END;
  `);
  const read=db.prepare('SELECT * FROM follow_calendar_log WHERE kind=? AND owner=? AND source=? AND series=?');
  const subscribed=db.prepare('SELECT created_at FROM subscriptions WHERE owner=? AND source=? AND vod_id=? AND revision=?');
  const followed=db.prepare('SELECT created_at FROM follows WHERE user_id=? AND source=? AND vod_id=?');
  const upsert=db.prepare('INSERT OR REPLACE INTO follow_calendar_log VALUES(?,?,?,?,?,?,?,?)');
  // 只能由同一账号、同一生命周期的原季证明预约。供派发核对，不向浏览器公开内部剧号。
  function reserved({kind,owner,source,id,started,revision,firstId,parentSeason,target,season}={}){
    if(source!=='hongguo'||!['follow','subscription'].includes(kind)||!Number.isSafeInteger(owner)||owner<0||
        !count(parentSeason)||!count(season)||parentSeason===season||id===target||
        ![id,target,firstId].every(v=>typeof v==='string'&&/^[1-9]\d{0,29}$/.test(v))||
        !Number.isSafeInteger(started)||kind==='subscription'&&typeof revision!=='string')return false;
    const present=kind==='follow'?followed.get(owner,source,id):revision&&subscribed.get(owner,source,id,revision);
    if(present?.created_at!==started)return false;
    const snapshot=read.get(kind,owner,source,id);
    const info=snapshot?.started===started&&parse(snapshot.info);
    if(info?.season!==parentSeason||!Array.isArray(info.next))return false;
    const row=info.next.find(r=>r?.id===target&&r.season===season);
    if(!row)return false;
    if(info.firstId)return info.firstId===firstId&&row.reserved===true;
    // 旧独立追剧只有原表仍是明确预约且另一份同源快照能补证首季时，才可承接。
    if(kind!=='follow'||row.available||!calendar.parseDate(row.releaseText))return false;
    const previous=db.prepare('SELECT snapshot FROM follow_seasons WHERE user_id=? AND source=? AND vod_id=?')
      .get(owner,source,id);
    const verified=parse(previous?.snapshot)?.verified;
    return verified?.firstId===firstId&&verified.parentSeason===parentSeason&&count(verified.counts?.[id]);
  }
  function observe({kind,owner,source,id,rev,started,prev,verified,rows}){
    try{
      const present=kind==='subscription'?subscribed.get(owner,source,id,rev):followed.get(owner,source,id);
      if(!present||present.created_at!==started)return;
      const record=read.get(kind,owner,source,id);
      const old=record?.started===started?record:null;
      const info=old?parse(old.info):{updates:[]};
      if(!Array.isArray(info?.updates))return;
      const remaining=Math.max(old?.high||0,count(prev)?prev:0);
      const time=now(),date=cnDate(time);
      if(remaining&&count(verified)&&verified>remaining){
        const last=info.updates.at(-1);
        if(last?.date===date){last.epCount=verified;last.added=verified-last.prevCount;}
        else info.updates.push({date,epCount:verified,prevCount:remaining,added:verified-remaining});
      }
      const table=source==='hongguo'&&seasonTable({id,seasons:rows});
      if(table?.current&&rows.every(row=>row.source==null||row.source===source)){
        const same=info.season===table.current.season&&info.firstId===table.firstId;
        info.season=table.current.season;
        info.firstId=table.firstId;
        const next=[];
        for(const row of rows){
          if(row.season===info.season)continue;
          const prior=info.next?.find(r=>r.season===row.season&&r.id===row.id);
          const expected=row.playable===false&&row.episodes===0&&row.status!=='暂不可播放';
          const earlier=row.season<info.season,official=isOfficialReservation(row);
          const released=row.playable===true&&count(row.episodes)&&!row.status;
          // 已知可播的往季只作去重基准，过时的预约不能使其重新回到预告中。
          if(earlier&&!prior&&!official&&!released)continue;
          const title=typeof row.title==='string'&&row.title.trim()||prior?.title;
          const base={id:row.id,season:row.season,adult:!!prior?.adult||isMature(row),...(title&&{title})};
          if((same&&prior?.reserved===true)||(official&&!prior?.available&&table.current.playable===true&&
             !table.current.status&&count(table.current.episodes)))base.reserved=true;
          if(prior?.available&&!released){
            next.push({...base,available:true,detected:prior.detected});
            continue;
          }
          if(expected){
            const candidate={...base,releaseText:calendar.parseDate(row.status)?row.status:'上线时间未公布'};
            if(prior&&!prior.available){
              if(weakerDate(prior.releaseText,candidate.releaseText)){
                candidate.releaseText=prior.releaseText;
                candidate.stale=true;
              }
              // 时间暂缺时仍保存上次比较依据，待复核期间不展示变动。
              if(same)trackReleases([prior],[candidate],time,info.seasonsAt);
            }
            next.push(candidate);
          }else if(released){
            const firstRelease=!prior?.available&&info.next&&(!earlier||same&&prior);
            next.push({...base,available:true,detected:prior?.detected||(firstRelease?date:'')});
          }else if(base.reserved&&prior?.releaseText){
            // 同一预约短暂变成不可播，只保留上次排期，不能据此认定已上线。
            next.push({...prior,...base,stale:true});
          }
        }
        info.next=next;
        info.seasonsAt=time;
      }else if(old&&info.next&&!info.seasonsAt){
        // 兼容旧记录。仅看到分集数时不能让旧排期盖过另一路已核实的改期。
        info.seasonsAt=old.updated;
      }
      upsert.run(kind,owner,source,id,started,Math.max(remaining,count(verified)?verified:0),time,JSON.stringify(info));
    }catch{log(JSON.stringify({event:'calendar_observation_failed'}));}
  }
  function list({uid,subscriptionUid,follows,subscriptions,local,owned=new Set(),permit,rated,adult}){
    const catalog=new Map(),items=[],plans=new Map(),seen=new Set();
    const today=now(),todayCN=cnDate(today);
    const premiered=new Set(),premieres=new Map();
    const known=(source,id)=>owned.has(k(source,id))||premiered.has(k(source,id));
    function add(item){
      const {source,id}=item;
      if(!permit(source)||!adult&&(rated(item).adult||item.targetId&&rated({source,id:item.targetId}).adult))return;
      const unique=JSON.stringify([source,item.targetId||id,item.season,item.kind,item.date,item.epCount,item.releaseText]);
      if(!seen.has(unique)){items.push(item);seen.add(unique);}
    }
    function collect(row,kind,owner){
      const {source,id,title,cover}=row;
      if(!source||!id||!permit(source)||!adult&&rated(row).adult)return;
      const key=k(source,id),entry=catalog.get(key)||{source,id,title,cover,adult:!!rated(row).adult};
      if(kind==='subscription')entry.subscribed=true;else entry.followed=true;
      if(row.seasonNumber)entry.season=row.seasonNumber;
      entry.epCount=Math.max(entry.epCount||0,row.total||row.epCount||0);
      catalog.set(key,entry);
      if(kind==='subscription'&&count(row.done))premiered.add(key);
      // 新剧首播以自己的剧号作入口，不需要已播母季或本地视频。首播标识只取自当前订阅。
      if(kind==='subscription'&&source==='hongguo'&&premiereId(id)){
        const released=count(row.premieredAt)&&row.premieredAt<=today;
        const pending=['upcoming','review','canceled'].includes(row.premiere?.status);
        if(released||pending){
          if(title)entry.title=title;
          if(cover)entry.cover=cover;
          if(released)premiered.add(key);
          premieres.set(key,row);
        }
      }
      const snapshot=read.get(kind,owner,source,id);
      if(!snapshot||kind==='follow'&&snapshot.started!==row.at)return;
      const info=parse(snapshot.info);
      if(!info||!Array.isArray(info.updates))return;
      if(info.season){entry.season=info.season;premiered.add(key);}
      (entry.events??=[]).push(...info.updates);
      for(const candidate of info.next||[]){
        const pair=k(source,candidate.id);
        const at=info.seasonsAt||snapshot.updated;
        const previous=plans.get(pair);
        const next={key,at,row:{...candidate,detected:firstPlayable(candidate,source,id,info.season,todayCN),
          comparedAt:candidate.comparedAt??info.seasonsAt}};
        // 不同锚点读取时间不一致时，旧预约晚返回也不能覆盖已上线的同一季。
        const preferKnown=previous&&previous.row.season===candidate.season&&!!previous.row.available!==!!candidate.available;
        const [newer,older]=(preferKnown?previous.row.available:previous&&previous.at>at)?[previous,next]:[next,previous];
        if(older){
          newer.row=keepChange(newer.row,older.row);
          // 同一目标可能由多季分别发现。新锚点第一次看到已上线时没有发现日期，
          // 不能冲掉另一锚点已有的上线记录，也不能降低已确认的分级。
          if(older.row.adult)newer.row.adult=true;
          if(older.row.season===newer.row.season&&older.row.available&&older.row.detected&&
             newer.row.available&&(!newer.row.detected||older.row.detected<newer.row.detected))
            newer.row.detected=older.row.detected;
        }
        plans.set(pair,newer);
      }
    }
    for(const f of follows)collect(f,'follow',uid);
    for(const r of subscriptions)collect(r,'subscription',subscriptionUid);
    // 本地附表可能比首播订阅先检查到上线。不能再用旧预告盖掉已上线的同一剧号。
    if(premieres.size)for(const book of local||[]){
      if(book.source!=='hongguo'||!permit(book.source))continue;
      for(const row of book.upcoming||[]){
        const slot=k(book.source,row.id);
        if(premieres.has(slot)&&row.available)premiered.add(slot);
      }
    }
    const used=new Set();
    for(const [key,entry]of catalog){
      const {events=[],...base}=entry;
      const local=owned.has(key),subscription=premieres.get(key);
      const first=subscription?.premiere,at=subscription?.premieredAt;
      const released=count(at)&&at<=today;
      const remote=plans.get(key)?.row;
      const pending=first&&!known(base.source,base.id)&&!remote?.available;
      const status=pending&&(first.status==='upcoming'&&subscription.enabled===false?'paused':first.status);
      add({...base,kind:'undated',local,...(status&&{premiereStatus:status,epCount:undefined})});
      for(const event of events)add({...base,kind:'detected',local,...event});
      if(!subscription)continue;
      // 日历仍可同时收到旧季表对同一剧号的预告。正式可播优先，不能在同一天重复显示。
      if(released){
        used.add(key);
        add({...base,local,kind:'released',premiereStatus:'released',dateBasis:'firstPlayable',date:cnDate(at)});
      }else if(pending){
        used.add(key);
        if(status!=='upcoming'||!adult&&remote?.adult)continue;
        const row={releaseText:calendar.parseDate(first.releaseText)?first.releaseText:'上线时间未公布',
          change:first.change,previousText:first.previousText,comparedAt:first.comparedAt??first.changedAt,
          stale:first.stale===true};
        const [current]=calendar.agenda([{upcoming:[row]}],today);
        add({...base,local:false,kind:'expected',premiereStatus:status,epCount:undefined,
          date:current.date||undefined,releaseText:row.releaseText,stale:current.review,
          ...(current.date&&!current.stamp.year&&{yearUnspecified:true}),...calendarChange(row,current,today)});
      }
    }
    // 既有附表只展示已授权本地剧、当前仍在追剧或订阅的季。已知月份不补造日号。
    function plan(book,row){
      if(!book||!count(row.season))return;
      const mature=!!(row.adult||row.id&&rated({source:book.source,id:row.id}).adult);
      if(!adult&&mature)return;
      if(!row.available&&known(book.source,row.id))return;
      const {events,...base}=book;
      // 未上线的目标不能用来导航。标题展示目标季或系列名，跳转仍沿用可打开的来源季。
      if(!book.localSchedule&&row.season!==book.season){
        const target=row.title||catalog.get(k(book.source,row.id))?.title;
        const parsed=seasonTag(target||book.title);
        base.title=target&&(!parsed.season||parsed.season===row.season)?target:parsed.title;
      }
      if(!book.localSchedule&&row.available&&row.detected){
        add({...base,local:owned.has(k(book.source,row.id)),kind:'released',dateBasis:'firstPlayable',
          season:row.season,date:row.detected,targetId:row.id,epCount:undefined,adult:!!(base.adult||mature),
          ...(row.queued&&{queued:true})});
        return;
      }

      if(book.localSchedule||owned.has(k(book.source,book.id))){
        base.local=true;
        base.otherSeason=(book.localSchedule?book.localSeason:book.season)>=row.season?'other':'previous';
      }
      // 和本地排期一致，官网不带年时只在已界定的近期窗口定位，不改写原始日期文案。
      const [current]=calendar.agenda([{upcoming:[row]}],today);
      const {date,stamp}=current,change=calendarChange(row,current,today);
      add({...base,kind:row.available?'released':'expected',season:row.season,date:row.available?undefined:date||undefined,...change,
        releaseText:row.releaseText,...(date&&!stamp.year&&{yearUnspecified:true}),stale:!!(row.stale||row.verifying),queued:!!row.queued,epCount:undefined,adult:!!(base.adult||mature)});
    }
    for(const book of local||[]){
      const key=k(book.source,book.seriesId);
      if(!book.upcoming?.length||!permit(book.source))continue;
      const parent=catalog.get(key);
      if(!parent&&!book.title)continue;
      const localParent={...parent,source:book.source,id:book.seriesId,title:book.title||parent.title,
        cover:book.cover||parent?.cover,remoteCover:parent?.cover,local:true,localSeason:book.localSeason};
      if(!adult&&rated(localParent).adult)continue;
      for(const row of book.upcoming||[]){
        const slot=k(book.source,row.id);
        if(used.has(slot))continue;
        used.add(slot);
        // 来源季可以不同，改期也不能多生成一条。冲突时不把不同季号或已上线记录当作待播。
        const remote=plans.get(slot);
        if(remote&&remote.row.season!==row.season)continue;
        if(!adult&&(row.adult||remote?.row.adult))continue;
        if(remote?.row.available&&remote.row.detected){
          plan(catalog.get(remote.key),{...remote.row,queued:row.queued});
          continue;
        }
        if(remote?.row.available&&!row.available)continue;
        const localRow={...row,comparedAt:row.comparedAt??book.calendarStatus?.lastSuccessAt};
        let latest=localRow;
        if(!row.available&&remote&&!remote.row.stale&&(row.stale||remote.at>book.calendarStatus?.lastSuccessAt)){
          latest=weakerDate(row.releaseText,remote.row.releaseText)?{...row,stale:true}:remote.row;
        }
        const schedule=keepChange(latest,latest===localRow?remote?.row:localRow);
        plan({...localParent,localSchedule:true},{...schedule,queued:row.queued,adult:row.adult||remote?.row.adult});
      }
    }
    for(const [slot,{key,row}]of plans){
      if(used.has(slot)||row.available&&!row.detected)continue;
      plan(catalog.get(key),row);
    }
    return {items};
  }
  return {observe,list,reserved};
}
