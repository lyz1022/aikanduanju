// 只用公开剧号重建预约页。用户粘贴的设备、分享者信息和跳转地址不参与请求。
import { readResponseLimited } from './sources/runtime.mjs';
import { fail } from './errors.mjs';
import calendar from '../web/season-calendar.js';
import TitleSearch from '../web/title-search.js';

const validId=id=>typeof id==='string' && /^[1-9]\d{9,29}$/.test(id);
const cache=new Map(), pending=new Map();
export function firstTitleKey(title){
  if(typeof title!=='string'||title.length>160)return '';
  const text=title.normalize('NFKC').trim().replace(/[\p{P}\s]+$/gu,'');
  // 仅允许省略季号或明示第一季。数字尾缀及不明确的续作不能推断为首播。
  const base=text.replace(/(?:第\s*(?:一|1)\s*季|season\s*1|s1)$/i,'').trim();
  if(!base || /第\s*[\d零一二两三四五六七八九十百]+\s*[季部篇卷]|番外|特别篇|续集|续篇|下部|预告|敬请期待|[＃#]|\d[,:，：]|\d[\p{P}\s]*$/iu.test(base))return '';
  return TitleSearch.compile(base).key;
}

export function parseReminder(html,id){
  if(!validId(id))return null;
  const match=/<script\b[^>]*>\s*(?:window\.)?_ROUTER_DATA\s*=\s*/i.exec(html);
  if(!match)return null;
  const start=match.index+match[0].length, end=html.indexOf('</script>',start);
  if(end<start)return null;
  let page;
  try{
    const json=html.slice(start,end).split(/;\s*function runWindowFn\s*\(/,1)[0].trim().replace(/;$/,'');
    page=JSON.parse(json).loaderData['video-remind-share_page'];
  }catch{return null;}
  const params=page?.linkParams?.schemeParams, data=page?.pageData;
  const detail=data?.video_detail_data, info=detail?.series_episode_info;
  if(params?.video_id!==id || params.vs_id_type!=='1' || params.video_series_id!=='' ||
     data?.BaseResp?.StatusCode!==0 || info?.episode_cnt!==0 || info.episode_total_cnt!==0 ||
     info.series_status!==1 || !firstTitleKey(detail.title))return null;
  const tags=detail.series_subtitles;
  // 已播作品和普通预告也会返回 0 集及「即将上线」。必须有实际的预约标志。
  if(!Array.isArray(tags)||!tags.some(s=>typeof s==='string' && /^\d+(?:\.\d+)?[万亿]?人预约$/.test(s)))return null;
  const dates=tags.filter(s=>calendar.parseDate(s));
  if(dates.length>1)return null;
  const cover=typeof detail.cover_url==='string' && /^https:\/\/[\w.-]+\.fqnovelpic\.com\//i.test(detail.cover_url)?detail.cover_url:'';
  return {source:'hongguo',id,builtin:true,title:detail.title.trim(),cover,
    desc:typeof detail.series_intro==='string'?detail.series_intro.slice(0,2000):'',
    playable:false,episodes:[],lines:[],seasons:[],noSeasonTable:false,seasonLookupOk:false,
    premiere:{status:'upcoming',releaseText:dates[0]||'',origin:'reminder'}};
}

export function hasReminder(id){return cache.get(id)?.until>Date.now();}

async function fetchReminder(id){
  const url=new URL('https://novelquickapp.com/hongguo/ug/pages/video-remind-share');
  const params={video_series_id:'',vs_id_type:'1',source:'8',module_name:'share',video_id:id};
  url.search=new URLSearchParams({share_type:'13',landing_source:'share',entrance:'video_detail_share_button',
    zlink:'https://applink.novelquickapp.com/?schemeParams='+encodeURIComponent(JSON.stringify(params))});
  const signal=AbortSignal.timeout(6500);
  // 与内置官网源相同，固定 HTTPS 主机并禁止跳转。唯一变量是已校验的十进制剧号。
  const res=await fetch(url,{signal,redirect:'manual',credentials:'omit',headers:{'Accept-Encoding':'identity'}});
  if(res.status!==200){
    await res.body?.cancel();
    if(res.status===404)return null;
    throw fail('UPSTREAM','红果预约页暂时无法读取');
  }
  // fetch 已经解码传输压缩，只对解码后的正文计数。
  const buf=await readResponseLimited(new Response(res.body),{maxBytes:1024*1024,signal,timeoutMs:6000,label:'红果预约页'});
  return parseReminder(buf.toString('utf8'),id);
}

export async function readReminder(id,{fresh=false}={}){
  if(!validId(id))return null;
  if(!fresh && hasReminder(id))return cache.get(id).result;
  if(!pending.has(id))pending.set(id,fetchReminder(id).then(result=>{
    cache.delete(id);
    if(result)cache.set(id,{result,until:Date.now()+600000});
    if(cache.size>250)cache.delete(cache.keys().next().value);
    return result;
  }).finally(()=>pending.delete(id)));
  return pending.get(id);
}
