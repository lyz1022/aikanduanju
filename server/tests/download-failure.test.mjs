import test from 'node:test';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {downloadFailure, failureFields, knownFailure} from '../download-failure.mjs';
import {selectDownload} from '../download-quality.mjs';
import {fixture,task,episode} from './task-fixture.mjs';

const privateText='https://example.invalid/stream?token=private /Users/hidden/file.mp4 Authorization: Bearer TESTVALUE';
const sensitive=/https?:|example\.invalid|private|\/Users|hidden|\.mp4|Bearer|TESTVALUE|token/i;

test('下载归类只输出固定文案，重读旧记录和新文案结果相同',()=>{
  for(const [kind,error] of [
    ['track','未能核实分集视频轨，请稍后重试'],['track','分集视频轨在选档后发生变化，请重试'],
    ['network',{message:'fetch failed',cause:{code:'ENOTFOUND'}}],['network','getaddrinfo EAI_AGAIN host'],
    ['source',{code:'ROUTE_PLAYBACK'}],['network',{code:'ROUTE_DNS'}],['access',{code:'HTTP_403'}],
    ['source','高清源暂不可用，请稍后重试'],['source','无法续传媒体分块，HTTP 404'],
    ['access',{response:{status:403}}],['limited',{code:'RATE_LIMITED'}],
    ['timeout',{code:'ETIMEDOUT'}],['transcode','转码文件帧数、时长或音轨校验未通过，未保存'],
    ['transcode',{transcoding:true,message:'ffmpeg 处理失败'}],['mux','ffmpeg 处理失败'],
    ['permission','EACCES: open'],['storage',{code:'EIO'}],['space',{code:'ENOSPC'}],
    ['protected','原片已变化'],['authorization','版本下载授权或原片状态已变化'],
    ['unknown',privateText],
  ]) {
    const problem=failureFields(typeof error==='string'?error+' '+privateText:{...error,message:(error.message||'')+' '+privateText});
    assert.equal(problem.failure.kind,kind);
    assert.deepEqual(failureFields(problem.error),problem);
    assert.doesNotMatch(JSON.stringify(problem),sensitive);
  }
  assert.equal(knownFailure('__proto__'),undefined);
});

test('最高档文件头无法取得与成功读取但视频轨不符应分开说明，不能退到已验证的低档',async()=>{
  const low={height:720,url:'lo'}, high={height:1080,url:'hi'}, copy={...high,url:'copy'};
  for(const [cause,kind] of [[null,'track'],['ETIMEDOUT','timeout'],['HTTP 404','source'],['unreadable','header'],['mixed','header']]){
    const visited=[];
    await assert.rejects(selectDownload({list:async()=>[high,copy,low],inspect:async t=>{
      visited.push(t.url);
      if(t===low)return {prepared:{total:500},video:{width:1280,height:720,codec:'hevc'}};
      if(!cause||cause==='mixed'&&t===copy)return {prepared:{total:900},video:null};
      throw new Error((cause==='mixed'?'ETIMEDOUT':cause)+' '+privateText);
    }}),e=>{
      assert.equal(e.code,'DOWNLOAD');
      assert.equal(downloadFailure(e).kind,kind);
      assert.doesNotMatch(e.message,sensitive);
      return true;
    });
    assert.deepEqual(visited,['hi','copy','lo']);
  }
});

test('同季多次补集只展示未补回分集的安全原因，不改变旧索引、目标任务和原始下标',async t=>{
  const failed=(i,error)=>({...episode(i,'failed'),error:error+' '+privateText});
  const before=task(1,[failed(89,'请求超时'),failed(95,'EACCES')]);
  const later=task(2,[episode(89),failed(95,'未能核实分集视频轨，请稍后重试')]);
  const {summary,downloads,http,dir}=await fixture(t,[before,later]);
  await writeFile(join(dir,'90.mp4'),'abc');
  const [row]=(await summary()).tasks;
  assert.equal(row.episodes.length,1);
  assert.equal(row.episodes[0].index,95);
  assert.equal(row.episodes[0].taskId,later.id);
  assert.equal(row.episodes[0].failure.kind,'track');
  assert.doesNotMatch(JSON.stringify(row),sensitive);
  const detail=await http('/'+later.id);
  assert.equal(detail.episodes[1].failure.kind,'track');
  assert.doesNotMatch(detail.episodes[1].error,sensitive);
  assert.equal(downloads.shelfTasks().find(t=>t.id===later.id).episodes[1].error,later.episodes[1].error);
});
