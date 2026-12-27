// 展示字段与平台标识、建库名称分离。清空并锁定的字段同样要覆盖历史补集任务里的值。
export const editableLabels=Object.freeze({title:'标题',desc:'简介',tags:'题材',actors:'演员',year:'年份',score:'评分',poster:'海报'});
const filled=v=>Array.isArray(v)?v.length>0:!!v;
export function displayFields(data,fields){
  if(!fields)return data;
  const out={...data};
  for(const name of Object.keys(editableLabels)){
    const row=fields[name];
    if(name!=='poster'&&row&&(row.locked||filled(row.value)))out[name]=row.value;
  }
  return out;
}
export function editedArchive(doc,editor){
  if(!editor)return doc;
  if(editor.series?.title?.value)doc.seriesName=editor.series.title.value;
  for(const name of Object.keys(editableLabels)){
    const row=editor.season?.[name];
    if(name!=='poster'&&row&&(row.locked||filled(row.value)))doc[name]=row.value;
  }
  doc.editor=editor;
  return doc;
}
export function inheritEditedFields(task,all){
  const {library:lib,source,seriesId}=task;
  if(!lib?.seriesDir)return;
  const related=all.filter(t=>!t.mergeOnly&&t.source===source&&t.library?.groupId===lib.groupId&&t.library?.seriesDir===lib.seriesDir);
  const series=related.findLast(t=>t.editor?.series)?.editor.series;
  const season=related.findLast(t=>t.seriesId===seriesId&&t.editor?.season)?.editor.season;
  if(!series&&!season)return;
  task.editor=structuredClone({...(series&&{series}),...(season&&{season})});
  if(season){
    task.libraryData=displayFields(task.libraryData,season);
    delete task.libraryData.title;
  }
}
// 已有值即使解锁，后续也需在平台差异预览中逐项确认后才更新。
export function acceptedFields(editor,changes,at){
  if(!editor?.season)return editor;
  const next=structuredClone(editor);
  for(const c of changes)if(next.season[c.field]&&!next.season[c.field].locked)
    next.season[c.field]={value:c.after,at,locked:false,source:'source'};
  return next;
}
