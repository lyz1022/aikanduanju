import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import axios from 'axios';
import {createCatalog} from '../catalog.mjs';
import {createTelevision} from '../television.mjs';

const routes={rank_hot:'hot-drama',rank_human:'hot-real-drama',rank_comic:'hot-comic-drama',rank_ai:'hot-ai-drama'};
const first='10000000001';
const rankList=[
  {seriesId:first,title:'山海',rank:26,scoreText:'8.1',description:'山海简介',episodeCount:16,tags:['奇幻']},
  {seriesId:'错误剧号',title:'错误行',rank:27},
  {seriesId:'10000000002',title:'分级样片',rank:28,classificationTags:[{label:'18+'}]},
  {seriesId:'10000000003',title:'湖边',rank:'30',scoreText:'9.9'},
  {seriesId:'10000000004',title:'无名次'},
  {seriesId:'10000000005',title:'无效名次',rank:-3},
  {seriesId:'10000000006',title:'小数名次',rank:2.5}
];

test('红果四张单榜只读所选页，保留榜单真实名次、顺序、分级、卡片记忆和分页',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'tv-rank-')),old=process.env.DATA_DIR;
  process.env.DATA_DIR=dir;
  const db=new DatabaseSync(':memory:');
  t.after(()=>{
    db.close();
    if(old===undefined)delete process.env.DATA_DIR;else process.env.DATA_DIR=old;
    rmSync(dir,{recursive:true,force:true});
  });
  // 只替换网络边界。真实解析流程从榜单 HTML 经 vendor、provider、catalog 一直走到电视响应。
  t.mock.timers.enable({apis:['setTimeout']});
  const hits=[];
  t.mock.method(axios,'create',()=>async raw=>{
    const url=new URL(raw);
    let page;
    if(url.pathname==='/category'){
      page={category_page:{recommendList:[],pagination:{totalPages:1}}};
    }else{
      assert.match(url.pathname,/^\/rank\//);
      hits.push(url.pathname+url.search);
      const n=Number(url.searchParams.get('page')||1);
      page={ranking:{content:{rankList,pagination:{pageNum:n===4?1:n,totalPages:3}}}};
    }
    return {status:200,data:'<script>window._ROUTER_DATA='+JSON.stringify({loaderData:page})+'</script>'};
  });
  const {vendor,provider}=await import('../provider.mjs?tv-rank');
  const sources=new Map([['hongguo',{id:'hongguo',type:'builtin'}]]);
  const tv=createTelevision({db,sources,catalog:createCatalog({sources,provider})});
  const browse=(tid,page,adult=false)=>tv.browse({account:1,owner:1,platforms:['hongguo'],login:'tv',adult},
    new URL('http://tv.local/api/tv/category?source=hongguo&tid='+tid+'&page='+page+'&adult='+Number(adult)));
  for(const [tid,route] of Object.entries(routes)){
    const result=await browse(tid,2);
    assert.deepEqual(result.items.map(item=>[item.title,item.rank]),[
      ['山海',26],['湖边',30],['无名次',undefined],['无效名次',undefined],['小数名次',undefined]]);
    assert.equal(result.hasMore,true);
    assert.deepEqual(result.items[0].tags,['奇幻']);
    assert.deepEqual(hits.splice(0),['/rank/'+route+'?page=2']);
  }
  const last=await browse('rank_ai',3,true);
  assert.equal(last.items[1].adult,true);
  assert.equal(last.items[1].rank,28);
  assert.equal(last.hasMore,false);
  assert.deepEqual(hits.splice(0),['/rank/hot-ai-drama?page=3']);
  await assert.rejects(browse('rank_hot',4),/榜单/);
  t.mock.timers.tick(1001);
  const cached=JSON.parse(readFileSync(join(dir,'card-meta.json'),'utf8')).items.find(row=>row.id===first);
  assert.equal(cached.title,'山海');
  assert.equal(cached.description,'山海简介');
  assert.equal(cached.badge,'全16集');
  assert.equal(cached.rank,undefined);

  // 普通分类沿用原有筛选和适配器，不能继承榜单序号。
  const filters={topic:'cate_165',sort_type:'2'};
  vendor.categoryPage=async(query,page)=>{
    assert.deepEqual(Object.fromEntries(new URLSearchParams(query)),{tab:'1',...filters});
    assert.equal(page,2);
    return {loaderData:{category_page:{recommendList:[{series_id:first,series_name:'短剧',rank:9}],pagination:{totalPages:5}}}};
  };
  const short=await provider.category('short',2,filters);
  assert.equal(short.items[0].rank,undefined);
  assert.equal(short.pageCount,5);
  for(const name of ['human','comic','ai']){
    vendor.rule['一级']=async(id,page,_,chosen)=>{
      assert.deepEqual([id,page,chosen],[name,3,filters]);
      return [{url:first,title:'普通分类',rank:17}];
    };
    const result=await provider.category(name,3,filters);
    assert.equal(result.items[0].rank,undefined);
    assert.equal(result.items[0].title,'普通分类');
    assert.equal(result.pageCount,0);
  }
});
