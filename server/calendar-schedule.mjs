// 已上线卡片的历史文案。排期、去重和下载仍只使用原来的季表与可播证据。
import {readFileSync} from 'node:fs';
import {isReleaseDate} from './season-calendar.mjs';

const id=value=>typeof value==='string'&&/^[1-9]\d{9,29}$/.test(value);
const key=(first,season,target)=>JSON.stringify([first,season,target]);
const time=value=>Number.isSafeInteger(value)&&value>0;

// 可选的只读历史资料仅包含旧版丢失的红果公开预约。没有原预约身份的账号不能命中。
export function reservationArchive(rows){
  const dates=new Map();
  for(const {firstId,season,previousId,seriesId,releaseText} of rows){
    const k=key(firstId,season,seriesId);
    if(![firstId,previousId,seriesId].every(id)||new Set([firstId,previousId,seriesId]).size!==3||
        !Number.isSafeInteger(season)||season<1||season>999||!isReleaseDate(releaseText)||dates.has(k))
      throw new Error('历史预约资料不完整或存在冲突');
    dates.set(k,{previousId,releaseText});
  }
  return (firstId,row)=>{
    const entry=dates.get(key(firstId,row.season,row.id));
    if(entry&&row.previousId===entry.previousId)return entry.releaseText;
  };
}
function readArchive(){
  let data;
  try{data=readFileSync(new URL('./calendar-reservations.json',import.meta.url),'utf8');}
  catch(error){if(error.code==='ENOENT')return reservationArchive([]);throw error;}
  return reservationArchive(JSON.parse(data));
}
const archive=readArchive();

// 同剧的多个已授权入口可能在不同时间完成换号。只合并同首季、同季号、同正式剧号的原预约。
// 比较的是看到预约原文的时间，不能以最新轮询或发现可播的时间决定采用哪次改期。
export function releaseSchedules(lookup=archive){
  const schedules=new Map();
  function collect(firstId,row){
    if(!id(firstId)||!id(row.id)||row.available!==true||row.reserved!==true)return;
    const own=isReleaseDate(row.scheduledText);
    const text=own?row.scheduledText:lookup(firstId,row);
    if(!text)return;
    const at=own&&time(row.scheduledAt)?row.scheduledAt:0;
    const k=key(firstId,row.season,row.id),previous=schedules.get(k);
    if(!previous||at>previous.at)schedules.set(k,{at,text});
    else if(at===previous.at&&text!==previous.text)previous.text=undefined;
  }
  function label(firstId,row){
    return schedules.get(key(firstId,row.season,row.id))?.text;
  }
  return {collect,label};
}
