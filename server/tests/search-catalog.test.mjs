import test from 'node:test';
import assert from 'node:assert/strict';
import {createCatalog} from '../catalog.mjs';
import {createServer} from '../http.mjs';

function fixture(){
  const entries=[{id:'hongguo',type:'builtin'},{id:'hema',type:'js'},{id:'xifan',type:'js'}];
  const sources={list:()=>({sources:entries}),get:id=>entries.find(s=>s.id===id),
    runtime:id=>({call:async(method,[q])=>{
      if(id==='xifan')return {list:[{id:'z',title:'九品权臣'}]};
      return {list:q==='九恶妃'?[{id:'a',title:'九恶妃外传'},{id:'a',title:'九恶妃外传'}]:
        [{id:'b',title:'古装传奇',tags:['重生']},{id:'c',title:'恶妃归来'}]};
    }})};
  const provider={
    search:async q=>({channel:'app',items:q==='临死 师尊'?[]:q==='临死'?[{id:'m',title:'临死之前我吻了师尊'}]:
      [{id:'a',title:'九恶妃'},{id:'b',title:'九恶妃第三季'},{id:'t',title:'无关',tags:['重生'],remarks:'重生'}]}),
    seriesSeasons:async()=>[{id:'z',season:2,title:'九恶妃第二季',playable:true},
      {id:'p',season:4,title:'九恶妃第四季',playable:false}]};
  return {sources,provider,catalog:createCatalog({sources,provider})};
}

test('页面搜索与后台换源隔离，不用推荐填充首页，不混入简介字段',async()=>{
  const {catalog:c}=fixture();
  const loose=await c.search('hema','九恶妃归来',1);
  assert(loose.items.some(row=>row.id==='c'));
  const legacy=await c.search('xifan','九恶妃',1);
  assert(legacy.fallback && legacy.items.length===1);
  const strict=await c.searchTitles('xifan','九恶妃',1);
  assert.deepEqual(strict.items,[]);
  assert.equal(strict.hasMore,false);
  assert.equal((await c.searchTitles('hongguo','重生')).items.length,0);
  const related=await c.searchTitles('hema','重生');
  assert.equal(related.items[0].match.kind,'topic');
  assert.equal(related.total,0);
});
test('补查结果仍需匹配原查询，官方季表不引入待上线或其他季',async()=>{
  const {catalog:c}=fixture();
  assert.deepEqual((await c.searchTitles('hongguo','临死 师尊')).items.map(x=>x.id),['m']);
  assert.deepEqual((await c.searchTitles('hongguo','九惡妃Ｓ０２')).items.map(x=>x.id),['z']);
  assert.deepEqual((await c.searchTitles('hongguo','九恶妃第四季')).items,[]);
  assert.deepEqual((await c.searchTitles('hongguo','九恶妃第三季')).items.map(x=>x.id),['b']);
});
test('真实 HTTP 路由按来源和剧目 ID 关联订阅和下载信息，账号间隔离',async t=>{
  const {catalog,provider,sources}=fixture();
  const server=createServer({catalog,provider,sources,webDir:process.cwd(),token:'example-only',
    users:{auth:v=>v==='mine'?{id:4}:null},
    subscriptions:{has:(uid,source,id)=>uid===4&&source==='hema'&&id==='a'},
    downloads:{shelfTasks:()=>[{source:'hongguo',seriesId:'a',episodes:[{status:'done',file:'test.mp4',bytes:1}]}]}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  async function find(source,user){
    const u=new URL('http://127.0.0.1:'+server.address().port+'/api/search');
    u.search=new URLSearchParams({source,q:'九恶妃',page:'1'});
    const res=await fetch(u,{headers:{authorization:'Bearer example-only',...(user?{'x-auth-token':user}:{})}});
    assert.equal(res.status,200);
    return res.json();
  }
  const all=await find('__all','mine');
  assert.deepEqual(all.items.map(x=>[x.source,x.id,x.downloaded,x.subscribed]),
    [['hongguo','a',true,false],['hongguo','b',false,false],['hema','a',false,true]]);
  for(const user of [undefined,'expired'])assert.equal((await find('hema',user)).items[0].subscribed,false);
});

test('过滤掉空页后仍可按明确页数继续；组合词补查翻页继续验证全部关键词',async()=>{
  const {catalog:c,sources}=fixture();
  sources.runtime=()=>({call:async(_,[q,,page])=>({
    page,pagecount:3,list:[{id:'row'+page,title:q==='临死'&&page!==2?'临死之前我吻了师尊':'师尊归来'}]
  })});
  const first=await c.searchTitles('hema','临死 师尊');
  assert(first.continueExtra && first.hasMore && first.total===1);
  const middle=await c.searchTitles('hema','临死 师尊',2,null,first.continueExtra);
  assert(middle.hasMore && middle.explicitPages && middle.total===0);
  const last=await c.searchTitles('hema','临死 师尊',3,null,middle.continueExtra);
  assert.equal(last.items[0].id,'row3');
  assert.equal(last.hasMore,false);
});

test('不将红果 App 的变长分页扩大到缺少标志的结果或其他平台',async()=>{
  const {catalog,provider,sources}=fixture(),q='山海回翻';
  const rows=page=>Array.from({length:page},(_,i)=>({id:page+'-'+i,title:q+i}));
  provider.search=async(_,page)=>({items:rows(page),channel:'app'});
  sources.runtime=()=>({call:async(_,[,,page])=>({list:rows(page),hasMore:true})});
  for(const source of ['hongguo','hema']){
    assert.ok((await catalog.searchTitles(source,q,1)).hasMore);
    assert.ok((await catalog.searchTitles(source,q,2)).hasMore);
    assert.equal((await catalog.searchTitles(source,q,1)).hasMore,false);
  }
  provider.search=async(_,page)=>({items:rows(page),channel:'web',pageCount:2});
  assert.ok((await catalog.searchTitles('hongguo',q,1)).hasMore);
  assert.equal((await catalog.searchTitles('hongguo',q,2)).hasMore,false);
});
