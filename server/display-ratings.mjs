import { isMature } from "./recommend-pool.mjs";

// 仅在本次响应中复用明确的同源作品证据。不把私有搜索、个人片单或浏览器偏好写进推荐池。
export function displayRatings(tasks, known, sources) {
  const marked=new Set();
  for(const t of tasks || []) {
    if (!isMature(t,sources) && !isMature(t.libraryData,sources)) continue;
    if(t.source && t.seriesId)marked.add(t.source+"|"+t.seriesId);
    if(t.archiveSource && t.archiveSeriesId)marked.add(t.archiveSource+"|"+t.archiveSeriesId);
  }
  const has=k=>marked.has(k) || !!known?.(k);
  for(const t of tasks || []) {
    if(t.archiveSource && t.archiveSeriesId && t.source && t.seriesId && has(t.archiveSource+"|"+t.archiveSeriesId))
      marked.add(t.source+"|"+t.seriesId);
  }
  function rated(item,source=item?.source) {
    if(!item || typeof item!=="object")return item;
    const id=item.seriesId || item.id;
    if(item.adult===true)return item;
    return (source && id && has(source+"|"+id)) || isMature(item,sources)
      ? {...item,adult:true} : item;
  }
  function project(data) {
    const result={...rated(data)};
    for (const field of ["items","featured","seasons","updates","follows","candidates"]) {
      if (Array.isArray(data[field])) result[field]=data[field].map(row=>rated(row,row?.source||data.source));
    }
    return result;
  }
  return {has,rated,project};
}
