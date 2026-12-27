import test from 'node:test';
import assert from 'node:assert/strict';
import {compareEdition} from '../edition-evidence.mjs';

const epId='7000000000000000168';
const local={duration:100,width:1080,height:1920,bytes:10000000};
const tier=(size,height=1080)=>({key:height+'p',height,size});
const inspect=(duration,bytes)=>compareEdition({epId,local,
  provider:{quality:async()=>({duration,tiers:[tier(bytes)]})}});

test('只查分集时长和大小，编码大小波动不影响短时差判断，时长缩短也可识别',async()=>{
  assert.equal((await inspect(99,10000000)).state,'changed');
  assert.equal((await inspect(101,10200000)).state,'changed');
  assert.equal((await inspect(100.001,6315100)).state,'unchanged');
  assert.equal((await inspect(100.001,15000000)).state,'uncertain');
  assert.equal((await inspect(100,5000000)).state,'uncertain');
  for(const [number,before,after,oldBytes,newBytes,expect] of [
    [168,82.965,241.419,4011547,12667191,'changed'],[169,82.965,82.966,4011547,3327664,'unchanged'],
    [170,153.437,153.438,14269787,11718586,'unchanged'],[171,78.971,167.393,6595855,11925136,'changed']]){
    const r=await compareEdition({epId:String(number),local:{...local,duration:before,bytes:oldBytes},
      provider:{quality:async()=>({duration:after,tiers:[tier(newBytes)]})}});
    assert.equal(r.state,expect);
  }
});

test('只比较同档大小，跨档不误报。整季检查不会申请播放链接或读取视频正文',async()=>{
  let streams=0;
  const read=tiers=>compareEdition({epId,local,provider:{
    quality:async(id,timeout,{editionSignal})=>{
      assert.equal(id,epId);assert(editionSignal instanceof AbortSignal);
      return {duration:100,tiers};
    },stream:()=>{streams++;}}});
  assert.equal((await read([tier(3000000,720),tier(9500000)])).state,'unchanged');
  assert.equal((await read([tier(3000000,720)])).state,'blocked');
  assert.equal((await read([tier(0)])).state,'blocked');
  assert.equal(streams,0);
});

test('未核实时长、文件大小、网络错误和取消都不能产生可替换项',async()=>{
  for(const [duration,bytes] of [[0,100],[Infinity,100],[100,NaN],[100,-1]])
    assert.equal((await inspect(duration,bytes)).state,'blocked');
  const error=await compareEdition({epId,local,provider:{quality(){throw Error('private-marker');}}});
  assert.equal(error.state,'blocked');assert(!JSON.stringify(error).includes('private-marker'));
  const ac=new AbortController();
  const request=compareEdition({epId,local,signal:ac.signal,provider:{quality:()=>new Promise(()=>{})}});
  ac.abort();assert.match((await request).message,/取消/);
});
