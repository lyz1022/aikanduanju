// 本机执行。检查实际输出的 XML 及目录结构，不访问外部媒体服务器。
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readdir,readFile,rm} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {episodeFile,mergedFile} from '../library.mjs';
import {writeLibraryMetadata} from '../library-metadata.mjs';
import {episodeNfo} from '../episode-nfo.mjs';

const at=process.argv[2];
const root=await mkdtemp(path.resolve(at||tmpdir(),'aikan-nfo-'));
const ffmpeg=(...args)=>execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','color=c=teal:s=180x260:r=8:d=0.5',...args]);
const image=ffmpeg('-frames:v','1','-c:v','mjpeg','-f','image2pipe','pipe:1');
const sha=async file=>createHash('sha256').update(await readFile(file)).digest('hex');
const xml=file=>JSON.parse(execFileSync('python3',['-c',
  'import sys,xml.etree.ElementTree as ET,json; r=ET.parse(sys.argv[1]).getroot(); print(json.dumps([r.tag,{k:[n.text for n in r.findall(k)] for k in ["title","seasonnumber","season","episode","showtitle","tag","genre","plot","rating","year","actor/name"]}]))',file],{encoding:'utf8'}));
const cases=[['常规分季',[[1,2],[1,2]]],['缺集',[[1,3]]],['长片合集',[[]]],['同集多版',[[1]]]];
const apps=['极影视','Jellyfin','Emby','Plex'];
const matrix=[];
try{
  for(const [kind,series] of cases){
    const show='合成样本 & '+kind;
    const seriesDir=path.join(root,show), checks=[], episodes=[],videos=[];
    const orig=new Map();
    for(const [idx,nums] of series.entries()){
      const season=idx+1,seasonDir=path.join(seriesDir,'Season 0'+season);
      const lib={seriesName:show,standardNames:true,seasonFolders:true,season};
      const detail={title:show+' 第'+season+'季',tags:['剧情','虚构','剧情'],actors:['甲 & 乙'],year:'2026',
        score:8.3,desc:'本地验收 <中文> https://a.invalid/?token=skip'};
      await mkdir(seasonDir,{recursive:true});
      const video=async file=>{
        const target=path.join(seasonDir,file);
        ffmpeg('-c:v','libx264','-threads','1','-preset','ultrafast',target);
        orig.set(target,await sha(target));videos.push(path.relative(root,target));
      };
      if(kind==='长片合集')await video(mergedFile(lib,show));
      if(kind==='同集多版')await video(episodeFile(lib,1,'-旧版',''));
      for(const episode of nums)await video(episodeFile(lib,episode,'',''));
      const write=()=>writeLibraryMetadata({rootDir:root,seriesName:show,seriesDir,season,seasonDir,detail,
        settings:{fanart:false},artwork:{season:image},request(){throw Error('禁止外部请求');}});
      await write();
      for(const episode of nums){
        const file=episodeFile(lib,episode,'','').replace(/\.mp4$/,'.nfo');
        const dest=path.join(seasonDir,file),title='第 '+episode+' 集';
        const nfo=episodeNfo({show,season,episode,title,plot:detail.desc,tags:detail.tags,actors:detail.actors});
        await writeFile(dest,nfo,{flag:'wx'});
        const [key,ep]=xml(dest);
        assert.equal(key,'episodedetails');
        assert.deepEqual([ep.title[0],ep.showtitle[0],+ep.season[0],+ep.episode[0]],[title,show,season,episode]);
        assert.deepEqual(ep['actor/name'],['甲 & 乙']);
        assert.doesNotMatch(nfo,/token|https?:/);
        episodes.push(path.relative(root,dest));
      }
      const [tv,f]=xml(path.join(seriesDir,'tvshow.nfo'));
      const [ss,fields]=xml(path.join(seasonDir,'season.nfo'));
      assert.equal(tv,'tvshow');assert.equal(ss,'season');assert.equal(f.title[0],show);
      assert.deepEqual(f.genre,['剧情','虚构']);assert.equal(f.plot[0],'本地验收 <中文>');
      assert.equal(+fields.seasonnumber[0],season);
      const picture=path.join(seriesDir,'season0'+season+'-poster.jpg');
      for(const file of [picture,path.join(seriesDir,'poster.jpg'),path.join(seasonDir,'poster.jpg')])
        assert.ok((await readFile(file)).equals(image));
      checks.push({season,episodes:nums,tvRoot:tv,seasonRoot:ss,poster:path.relative(root,picture)});
      await write();
      if(kind==='缺集')assert.ok(!(await readdir(seasonDir)).some(f=>f.includes('E02')));
      if(kind==='长片合集')assert.ok(!(await readdir(seasonDir)).some(f=>/E\d+/.test(f)));
      if(kind==='同集多版')assert.ok(!(await readdir(seasonDir)).some(f=>f.endsWith('旧版.nfo')));
    }
    for(const [v,sum] of orig)assert.equal(await sha(v),sum);
    const tvFile=path.join(seriesDir,'tvshow.nfo'),tv=xml(tvFile)[1];
    for(const app of apps){
      if(app==='Jellyfin')assert.ok(checks.every(e=>e.seasonRoot==='season'&&e.poster.endsWith('-poster.jpg')));
      if(app==='极影视')assert.ok(tv.title[0]&&tv.plot[0]&&tv.genre.length&&tv['actor/name'].length);
      if(app==='Emby')assert.ok(episodes.every(f=>/Season \d{2}\/.* S\d{2}E\d{2}\.nfo$/.test(f)));
      if(app==='Plex')assert.equal(episodes.length,series.flat().length);
      matrix.push({app,kind,level:'files',checks,videos,episodes,unchanged:orig.size,clientImported:false,
        caveat:kind==='长片合集'?'不伪造分集号，长片由用户另行匹配':kind==='同集多版'?'保留另一版，未承诺自动分组':
          app==='Plex'?'需配置 NFO 元数据代理，不依赖季 NFO':app==='极影视'?'只核对 NFO 和本地图片，具体字段待客户端确认':'待客户端确认'});
    }
  }
  assert.equal(matrix.length,16);
  console.log(JSON.stringify({level:'files only',matrix},null,2));
  if(at)console.error('已写入本机样例',root);
}finally{if(!at)await rm(root,{recursive:true,force:true});}
