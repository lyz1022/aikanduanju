import { isMature } from "./recommend-pool.mjs";
import { seasonTable, seasonMismatch } from "./subscriptions.mjs";
import { episodeNumber } from "./episode-gaps.mjs";
import { createDispatchGrants } from "./season-policy.mjs";
import { isOfficialReservation } from "./season-calendar.mjs";

const confirmedRow = row => row?.playable === true && !row.status && Number.isSafeInteger(row.episodes) && row.episodes > 0;

function verifiedChild(detail, item, parent, announced) {
  if (!detail?.builtin || detail.source !== item.source || detail.id !== item.id ||
      detail.provisional || detail.directoryPending || detail.numberConflict || detail.countDisputed) return false;
  const table = seasonTable(detail);
  if (!table?.current || seasonMismatch(detail, table, {
    parentId:parent.current.id, parentSeason:parent.current.season, firstId:parent.firstId, season:item.season,
  })) return false;
  if (item.season < parent.current.season && (!confirmedRow(table.playable.find(r => r.id === parent.current.id)) ||
      detail.seasons.some(r => r.source != null && r.source !== item.source))) return false;
  const eps = detail.episodes;
  return table.current.playable === true && !table.current.status && table.current.episodes === announced &&
    Array.isArray(eps) && eps.length > 0 && eps.length <= announced &&
    eps.every((ep,i) => typeof ep?.id === "string" && /^[1-9]\d{9,29}$/.test(ep.id) &&
      episodeNumber(ep) && (!i || episodeNumber(ep) > episodeNumber(eps[i-1]))) &&
    new Set(eps.map(ep => ep.id)).size === eps.length;
}

// 目前只有红果提供可核对的季表。剧名或搜索相似度不会触发无人值守下载。
export function createSeasonMonitor({ followLog, db, catalog, downloads, canDownload, subscribed = () => false,
  dispatch = createDispatchGrants(), now = Date.now }) {
  const interval = 6 * 3600_000;
  const read = db.prepare(`SELECT f.title, f.created_at, s.snapshot FROM follows f LEFT JOIN follow_seasons s
    USING(user_id, source, vod_id) WHERE f.user_id=? AND f.source='hongguo' AND f.vod_id=?`);
  const save = db.prepare(`INSERT INTO follow_seasons(user_id, source, vod_id, checked_at, snapshot)
    VALUES(?, 'hongguo', ?, ?, ?) ON CONFLICT(user_id, source, vod_id)
    DO UPDATE SET checked_at=excluded.checked_at, snapshot=excluded.snapshot`);
  const due = db.prepare(`SELECT f.user_id, f.vod_id FROM follows f LEFT JOIN follow_seasons s
    USING(user_id, source, vod_id) WHERE f.source='hongguo' AND coalesce(s.checked_at,0) < ?
    ORDER BY coalesce(s.checked_at,0), f.created_at LIMIT 20`);
  const followed = db.prepare("SELECT vod_id, snapshot FROM follows LEFT JOIN follow_seasons USING(user_id, source, vod_id) WHERE user_id=? AND source='hongguo'");
  const settings = () => downloads.getSettings().library;
  const inFlight = new Map();
  const dispatchKey = item => JSON.stringify([item.source,item.id]);
  let timer, busy = false, stopped = false;
  function tracked(includeHistory=false) {
    const tasks = downloads.shelfTasks?.() || downloads.list().tasks;
    return new Set(tasks.filter(t => t.source === 'hongguo' &&
      (includeHistory || !['failed','canceled','interrupted'].includes(t.status))).map(t => t.seriesId));
  }
  function list(uid) {
    if (!settings()?.detectSeasons) return [];
    const rows = followed.all(uid);
    const seen = new Set(rows.map(r => r.vod_id));
    const jobs = tracked(), results = [];
    for (const row of rows) {
      if (!row.snapshot) continue;
      for (const s of JSON.parse(row.snapshot).items) {
        if (seen.has(s.id) || jobs.has(s.id)) continue;
        seen.add(s.id);
        results.push({ ...s, queued: inFlight.has(s.id) });
      }
    }
    return results.sort((a, b) => a.season - b.season);
  }
  async function observe(uid, id, rows) {
    if (stopped || !settings()?.detectSeasons) return;
    const follow = read.get(uid, id);
    if (!follow) return;
    const old = follow.snapshot ? JSON.parse(follow.snapshot) : { known: [], items: [] };
    // 坏表保留上次提醒，但不再为排队中的旧任务提供下载依据。
    const table = seasonTable({id, seasons:rows});
    if (!table?.current) {
      save.run(uid, id, now(), JSON.stringify({...old, verified:undefined}));
      return;
    }
    const sample={kind:'follow',owner:uid,source:'hongguo',id,started:follow.created_at,rows};
    const changes=await followLog?.review?.(sample,key=>inFlight.get(key)||
      catalog.detail('hongguo',key,{metadataOnly:true,freshSeason:true}));
    const current=read.get(uid,id);
    if(stopped||!settings()?.detectSeasons||current?.created_at!==follow.created_at||
        current.snapshot!==follow.snapshot)return;
    const marked = new Set(old.items.filter(s=>s.adult).map(s=>s.id));
    const known = new Set(old.known);
    const blocked=key=>changes?.get(key)?.reason;
    const protectedId=key=>downloads.migrationBlocked?.("hongguo",key)||downloads.hasPendingOrder?.("hongguo",key)||
      downloads.isPaused?.("hongguo",key);
    for(const [target,change] of changes||[]){
      if(change.adult)marked.add(target);
      if(!change.detail)continue;
      if(known.has(change.previousId)||subscribed(uid,'hongguo',change.previousId)||
          tracked(true).has(change.previousId))known.add(target);
      if([id,target,change.previousId].some(protectedId)){
        change.reason='分集或档案待核实';
        delete change.detail;
      }
    }
    // 番外可能先于正季上线。往季只有在当前追剧持有同一预约时才能成为新季。
    // 身份随首季和发起季绑定，保留到派发后供队列逐集复核，已见过的旧季不补造预约。
    const {firstId,current:parent}=table;
    const reservations=[];
    if(confirmedRow(parent)&&rows.every(r=>r.source==null||r.source==='hongguo')){
      for(const row of rows){
        if(row.season>=parent.season)continue;
        const match=Array.isArray(old.reservations)&&old.reservations.some(r=>r?.id===row.id&&r.season===row.season&&
          r.firstId===firstId&&r.parentSeason===parent.season);
        const legacy=!old.reservations&&!known.has(row.id)&&old.verified?.firstId===firstId&&
          old.verified.parentSeason===parent.season&&followLog?.reserved?.({kind:'follow',owner:uid,
            source:'hongguo',id,started:follow.created_at,firstId,parentSeason:parent.season,target:row.id,season:row.season});
        const replaced=changes?.get(row.id)?.detail;
        if(match||legacy===true||(!known.has(row.id)&&(isOfficialReservation(row)||replaced)))
          reservations.push({id:row.id,season:row.season,firstId,parentSeason:parent.season});
      }
    }
    const earlier=new Set(reservations.map(r=>r.id));
    const available=table.playable.filter(s=>!blocked(s.id));
    const items = available.filter(s => s.season > parent.season || earlier.has(s.id)&&confirmedRow(s)).map(s => ({
      ...((isMature(s)||marked.has(s.id))&&{adult:true}),
      source: 'hongguo', id: s.id, title: s.title || follow.title, season: s.season, cover: s.cover || '', fromId: id,
    }));
    const enabled = () => !stopped && canDownload && settings()?.autoDownloadSeasons && settings().detectSeasons &&
      !subscribed(uid, "hongguo", id);
    // 首次只提示。关闭自动下载期间、已有记录或单独订阅的季不能在今后复活。
    const candidates = known.size && enabled() ? items.filter(s => !known.has(s.id)) : [];
    const recorded = candidates.length ? tracked(true) : new Set();
    const fresh = candidates.filter(s => (!recorded.has(s.id) || dispatch.has(dispatchKey(s))) &&
      !subscribed(uid, "hongguo", s.id));
    const pending = new Set(fresh.map(s => s.id));
    for (const s of available) if (!pending.has(s.id)&&(!earlier.has(s.id)||confirmedRow(s))) known.add(s.id);
    const confirmed = available.filter(confirmedRow);
    const verified = {firstId:table.firstId, parentSeason:table.current.season,
      counts:Object.fromEntries(confirmed.map(s=>[s.id,s.episodes]))};
    save.run(uid, id, now(), JSON.stringify({ known: [...known], items, verified, reservations }));
    followLog?.observe({...sample,changes});
    for (const item of fresh) {
      if (!enabled()) break;
      const row = confirmed.find(s => s.id === item.id);
      if (!row) continue;
      const change=changes?.get(item.id);
      const previousId=change?.previousId;
      const eligible = () => {
        if (!enabled() || subscribed(uid, "hongguo", item.id) ||
            previousId&&(subscribed(uid,"hongguo",previousId)||protectedId(previousId)) ||
            protectedId(id)||protectedId(item.id))return false;
        const latest = read.get(uid,id);
        if (!latest?.snapshot || latest.created_at !== follow.created_at) return false;
        const current = JSON.parse(latest.snapshot);
        return current.verified?.firstId === verified.firstId && current.verified.parentSeason === verified.parentSeason &&
          current.verified.counts?.[item.id] === row.episodes && current.items.some(s => s.id === item.id && s.season === item.season);
      };
      const key = dispatchKey(item), owner = JSON.stringify(["follow",uid,id]);
      const checking = inFlight.get(item.id);
      try {
        // 同时追到新季只取一次反查目录。每个账号仍须独立核对父子关系和自己的开关。
        if (!checking&&!change) inFlight.set(item.id,catalog.detail(item.source,item.id,{metadataOnly:true,freshSeason:true}));
        const detail = change?.detail||await inFlight.get(item.id);
        if (!verifiedChild(detail,item,table,row.episodes) || !eligible()) continue;
        if(await downloads.orderRecoveryPending?.("hongguo",id) ||
            await downloads.orderRecoveryPending?.("hongguo",item.id) || !eligible())continue;
        const joining = dispatch.has(key);
        if (!joining && (recorded.has(item.id) || tracked(true).has(item.id))) continue;
        // 未通过反查时保留复核机会。已核实的派发仍只试一次，失败后由用户处理。
        const latest = JSON.parse(read.get(uid,id).snapshot);
        if (latest.known.includes(item.id)) continue;
        latest.known.push(item.id);
        save.run(uid,id,now(),JSON.stringify(latest));
        const ids = detail.episodes.map(e=>e.id);
        if (joining) {
          dispatch.join(key,owner,ids,eligible);
          continue;
        }
        // 历史去重只适用于提交前。启动和逐集取流时，本次登记不能挡住自己的授权。
        const grant = dispatch.register(key,owner,ids,eligible);
        const shouldRun = () => !tracked(true).has(item.id) && (eligible() || ids.every(grant.stillAuthorized));
        try {
          await downloads.create({source:item.source, id:item.id, mode:'missing', merge:false}, {detail,shouldRun,...grant});
        } catch (error) { grant.onAuthorizationEnd(); throw error; }
      } catch (error) {
        console.warn(JSON.stringify({ event: 'new_season_download_failed', code: error.code || 'DOWNLOAD' }));
      } finally {
        if (!checking&&!change) inFlight.delete(item.id);
      }
    }
  }
  async function scan() {
    if (busy || stopped || !settings()?.detectSeasons) return;
    busy = true;
    try {
      for (const row of due.all(now() - interval)) {
        if (stopped) break;
        const seasons = await catalog.loadSeasons(row.vod_id);
        await observe(row.user_id, row.vod_id, seasons);
      }
    } finally { busy = false; }
  }
  function start() {
    if (timer) return;
    const run = async () => {
      try { await scan(); } catch { console.warn(JSON.stringify({ event: 'season_check_failed' })); }
      if (!stopped) timer = setTimeout(run, 15 * 60_000).unref();
    };
    timer = setTimeout(run, 60_000).unref();
  }
  function stop() { stopped = true; clearTimeout(timer); }
  return { busy:()=>busy, start, stop, observe, list, scan };
}
