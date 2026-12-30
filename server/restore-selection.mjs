// 层级只供选择，服务端仅接受白名单中的叶子。不能由浏览器传入表名、文件名或 SQL。
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import {versionedArchiveInfo} from './season-archive.mjs';
import {need,databaseReport,json,sha} from './backup-files.mjs';

const definitions=[
  ['user','用户数据',[
    ['avatars','个人头像',['profile_avatars'],'保留密码、登录状态、账号类型和权限'],
    ['favorites','我的收藏',['favorites','favorites_display']],
    ['playlists','片单和片单内容',['playlists','playlist_items']],
    ['watchlist','订阅、追剧与日历',['follows','follows_display','follow_seasons','subscriptions','follow_calendar_log','hongguo_wishes'],
      '恢复追更设置和提醒。重新开放后，已启用的订阅会按恢复后的规则运行']
  ]],
  ['settings','配置数据',[
    ['preferences','默认播放倍速',['prefs']],
    ['notifications','站内通知偏好',['inbox_prefs']],
    ['recommendations','个性推荐设置',['taste_settings']],
    ['transcoding','硬件加速配置',['transcode_settings'],'仅恢复已保存的应用配置，不更改驱动和设备挂载']
  ]],
  ['media','媒体数据',[
    ['posters','海报与背景图',[]],
    ['nfo','剧集和季 NFO',[],'不覆盖单集 NFO 或手工文件'],
    ['archives','分季 JSON 档案',[],'仅限分集和档案身份一致的资料，不改视频和编号']
  ]],
  ['play','播放数据',[
    ['history','网页观看历史与进度',['history','history_display']],
    ['tvHistory','电视观看历史与进度',['tv_history'],'保留电视登录授权'],
    ['seen','本地观看进度与已看标记',['offline_seen']],
    ['feedback','推荐反馈和观看偏好记录',['taste_events'],'保留当前观看统计、额度和儿童限制']
  ]]
];
const leaves=new Map(definitions.flatMap(([category,,children])=>children.map(([id,label,tables])=>[id,{category,label,tables}])));
export const categories=definitions.map(([id,label,children])=>({id,label,
  items:children.map(([id,label,,hint])=>({id,label,...(hint&&{hint})}))}));
export function validSelection(items){
  return Array.isArray(items)&&items.length>0&&items.length<=leaves.size&&
    new Set(items).size===items.length&&items.every(id=>leaves.has(id));
}
export function selectedItems(items){
  need(validSelection(items),'请重新勾选需要恢复的内容');
  return [...items].sort();
}
export function mediaItem(name){
  const base=path.basename(name);
  if(/^(?:poster|fanart|season\d{2,3}-poster)\.(?:jpg|jpeg|webp|png)$/.test(base))return 'posters';
  if(/^(?:tvshow|season)\.nfo$/.test(base))return 'nfo';
  if(/^aikanduanju-season-\d{2,3}\.json$/.test(base)||versionedArchiveInfo(base))return 'archives';
}
const selectedTables=items=>items.flatMap(id=>leaves.get(id).tables);
export const includesMedia=items=>items.some(id=>leaves.get(id).category==='media');
export function selectionCounts(items,audit,files,live,entries){
  return items.map(id=>{
    const {tables}=leaves.get(id);
    // 分级附表和追剧快照不能把一条收藏或同一条订阅计两次。
    const records=id==='watchlist'?['follows','subscriptions','hongguo_wishes']:tables.slice(0,1);
    const n=(report,paths)=>records.length?records.reduce((n,k)=>n+(report.tables[k]?.n||0),0):
      paths.filter(f=>mediaItem(f.path||f)===id).length;
    return {id,count:n(audit,files),current:n(live,entries)};
  });
}

// 从现库出发，只更换授权的业务记录。逐表摘要同时约束触发器和外键的附带修改。
export function selectedAudit(items,saved,live,blockers=[]){
  const tables={...live.tables},chosen=selectedTables(items);
  const same=name=>saved.tables[name]?.digest===live.tables[name]?.digest;
  if(chosen.length){
    const checks=['users','family_accounts','family_primary','family_state','family_roles','family_visible'];
    if(items.includes('tvHistory')||items.includes('seen'))checks.push('tv_accounts');
    if(items.includes('watchlist'))checks.push('account_library','account_library_import','hongguo_season_exclusions');
    if(!checks.every(same))blockers.push('账号、权限、片库归属或取消追季记录已变化，请核对所选内容');
  }
  for(const name of chosen){
    // 旧备份没有独立心愿表，不能把缺表解释为用户清空心愿。
    if(name==='hongguo_wishes'&&!saved.tables[name])continue;
    if(!!saved.tables[name]!==!!tables[name])blockers.push('所选项目的数据结构有变化，不能套用旧记录');
    else if(tables[name])tables[name]=saved.tables[name];
  }
  return {...live,tables};
}

export function writeSelected(candidate,backup,items,expected){
  const saved=new DatabaseSync(backup,{readOnly:true});
  let dest;
  try{
    saved.exec('PRAGMA trusted_schema=OFF;BEGIN');
    dest=new DatabaseSync(candidate);
    dest.exec('PRAGMA trusted_schema=OFF;PRAGMA journal_mode=DELETE;BEGIN IMMEDIATE');
    const query="SELECT sql FROM sqlite_schema WHERE type='table' AND name=?";
    const keys=selectedTables(selectedItems(items)).filter(name=>expected.tables[name]&&
      (name!=='hongguo_wishes'||saved.prepare(query).get(name)));
    for(const key of keys){
      const sql=dest.prepare(query).get(key)?.sql;
      need(sql&&sql===saved.prepare(query).get(key)?.sql,'所选项目的数据表不兼容');
    }
    for(const key of [...keys].reverse())dest.exec('DELETE FROM "'+key+'"');
    for(const key of keys){
      const rows=saved.prepare('SELECT * FROM "'+key+'"');
      rows.setReadBigInts(true);
      let add;
      for(const row of rows.iterate()){
        const values=Object.values(row);
        add??=dest.prepare('INSERT INTO "'+key+'" VALUES('+values.map(()=>'?').join(',')+')');
        add.run(...values);
      }
    }
    need(sha(json(databaseReport(dest)))===sha(json(expected)),'所选项目与未选数据无法独立恢复，未修改原库');
    dest.exec('COMMIT');
  }finally{dest?.close();saved.close();}
}
