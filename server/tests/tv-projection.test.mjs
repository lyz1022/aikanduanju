import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createTelevision} from '../television.mjs';

const source='hongguo';
const actor={owner:1,platforms:[source],login:'guest'};
const secret='private-marker';
function setup(t,items=[]){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const result=async()=>({items,hasMore:true});
  return createTelevision({db,sources:{get:id=>({id})},catalog:{home:result,searchTitles:result}});
}

test('电视首页与搜索只给已授权的作品附加题材，保留去重、分级和页上限',async t=>{
  const row={source,id:'001',title:'远山',kind:'漫剧',cover:'https://invalid.example/'+secret,
    tags:[' 古装 ','古装','悬疑','https://invalid.example/'+secret,'/home/'+secret,
      'Bearer '+secret,'token='+secret,{name:secret},'超'.repeat(33)],manager:secret,rank:9};
  const tv=setup(t,[row,{...row,tags:['同名']},{...row,id:'002',adult:true},
    {...row,id:'003',tags:['成人专属']},{...row,id:'004',source:'other'},
    {id:'005',title:'海岸',kind:'js',tags:Array.from({length:40},(_,n)=>'题材'+n)},
    ...Array.from({length:120},(_,i)=>({id:'a'+i,title:'样片'}))]);
  for(const path of ['home?source=hongguo','search?source=hongguo&q=山']){
    const {items,hasMore}=await tv.browse(actor,new URL('http://tv.local/api/tv/'+path));
    assert.equal(hasMore,true);
    assert.equal(items.length,100);
    assert.deepEqual(items.slice(0,3).map(i=>i.id),['001','005','a0']);
    assert.deepEqual(items[0].tags,['古装','悬疑']);
    assert.equal(items[0].kind,'漫剧');
    assert.match(items[0].cover,/^\/api\/tv\/asset\/[a-f0-9-]+\.jpg$/);
    assert.equal(items[0].rank,undefined);
    assert.equal(items[1].tags.length,16);
    assert.equal(items[1].kind,undefined);
    assert.equal(items[2].tags,undefined);
    assert.ok(!JSON.stringify(items).includes(secret));
  }
  await assert.rejects(tv.browse(actor,new URL('http://tv.local/api/tv/home?source=other')),e=>e.code==='PROTECTED');
});

test('电视片库只返回排序与待补集所需的数值和枚举，不暴露任务详情',t=>{
  const tv=setup(t);
  const item={source,seriesId:'1',seriesName:'远山',title:'远山',season:1,total:9,ready:8,
    type:'短剧',tags:['悬疑','家庭'],bytes:2**34,gaps:1,downloadedAt:123,pinnedAt:1810000000000,
    triage:{kind:'wait',target:secret,label:secret},facts:{reason:'gap',waitingNumbers:[9],note:secret},
    policy:{owner:secret},dir:secret,desc:secret,libraryData:{tags:[secret]},episodes:[]};
  const shelf=JSON.parse(JSON.stringify(tv.localRecord(item,true)));
  assert.deepEqual(shelf,{source,seriesId:'1',seriesName:'远山',title:'远山',season:1,total:9,ready:8,
    kind:'短剧',tags:['悬疑','家庭'],bytes:2**34,gaps:1,downloadedAt:123,pinnedAt:1810000000000,triage:{kind:'wait'},facts:{reason:'gap'},episodes:[]});
  for(const pinnedAt of [0,-1,1.2,1e30,secret,{secret}])assert.equal(tv.localRecord({pinnedAt},true).pinnedAt,undefined);
  assert.deepEqual(tv.localRecord({facts:{reason:'disputed'}},true).facts,{reason:'disputed'});
  const unsafe=tv.localRecord({bytes:1e24,gaps:-2,kind:secret,tags:[null,3,''],facts:{reason:secret},triage:{kind:secret}},true);
  for(const key of ['tags','kind','bytes','gaps','facts','triage'])assert.equal(unsafe[key],undefined);
});
