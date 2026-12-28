import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createCatalog} from '../catalog.mjs';
import {createTelevision} from '../television.mjs';

function setup(t,source,catalog,sources=new Map([[source,{id:source}]])){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const tv=createTelevision({db,sources,catalog});
  const actor={account:1,owner:1,login:'l1',revision:2,platforms:[source]};
  function request(path,params={},as=actor){
    const url=new URL('http://tv.local/api/tv/'+path);
    url.search=new URLSearchParams({source,...params});
    return tv.browse(as,url);
  }
  return {tv,request,actor};
}
const title=id=>({id,title:'样片 '+id});
const invalid={code:'BAD_INPUT'},denied={code:'PROTECTED'};

test('电视搜索贯通真实目录，内置和脚本源的命中、空结果、分级和平台权限互不干扰',async t=>{
  for(const source of ['hongguo','qimao']){
    const calls=[];
    const rows=[
      {id:'1',title:'测试样片3D'},
      {id:'2',title:'测试样片3D 特别篇',adult:true},
      {id:'3',title:'热门推荐',desc:'测试样片3D'},
      {id:'1',title:'测试样片3D 重复'}
    ];
    const candidates=(q,page)=>{calls.push([q,page]);return q==='空列表'?[]:rows;};
    const sources={
      get:id=>id===source?{id,type:id==='hongguo'?'builtin':'js'}:null,
      runtime:()=>({call:async(method,[q,,page])=>{
        assert.equal(method,'search');return {list:candidates(q,page),pagecount:1};
      }})
    };
    const provider={search:async(q,page)=>({channel:'app',items:candidates(q,page),pageCount:1})};
    const {request,actor}=setup(t,source,createCatalog({sources,provider}),sources);
    const ids=data=>data.items.map(item=>item.id);
    for(const q of ['测试样片','3D']){
      const data=await request('search',{q});
      assert.deepEqual(ids(data),['1']);
      assert.equal(data.items[0].source,source);
      assert.equal(data.hasMore,false);
      assert.doesNotMatch(JSON.stringify(data),/特别篇|热门推荐|重复|subscribed|downloaded/);
    }
    for(const q of ['别的名字','空列表'])assert.deepEqual(await request('search',{q}),{items:[],hasMore:false});
    const query={q:'3D',adult:1};
    assert.deepEqual(ids(await request('search',query,{...actor,adult:true})),['1','2']);
    const total=calls.length;
    await assert.rejects(request('search',query),denied);
    await assert.rejects(request('search',{q:'3D'},{...actor,platforms:[]}),denied);
    for(const q of ['  ','甲'.repeat(81)])await assert.rejects(request('search',{q}),invalid);
    await assert.rejects(request('search',{q:'3D',extra:'测试'}),invalid);
    assert.equal(calls.length,total);
  }
});

test('红果 App 搜索从长页返回短首页仍可续翻，网页与电视共用真实分页信息',async t=>{
  const source='hongguo',q='3D回翻',sources=new Map([[source,{id:source,type:'builtin'}]]);
  const dir=mkdtempSync(join(tmpdir(),'tv-page-'));
  for(const [key,value] of Object.entries({DATA_DIR:dir,HONGGUO_DEVICE_ID:'12345678901',HONGGUO_INSTALL_ID:'12345678902'})){
    const old=process.env[key];
    process.env[key]=value;
    t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old;});
  }
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  t.mock.timers.enable({apis:['setTimeout']});
  const {provider,vendor}=await import('../provider.mjs?tv-pagination');
  const rows=(start,n)=>Array.from({length:n},(_,i)=>({url:String(start+i),title:q+(start+i)}));
  const pages=[null,rows(1,6),rows(7,18),rows(25,3),rows(25,3),rows(28,18),[]];
  t.mock.method(vendor,'websiteSearch',async()=>({list:[]}));
  t.mock.method(vendor,'appSearchPage',async(_q,_type,page)=>({list:pages[page]||rows(50,18),hasMore:page!==5}));
  t.mock.method(vendor,'routerData',async()=>({loaderData:{search_page:{searchList:[]}}}));
  const catalog=createCatalog({sources,provider}),{request}=setup(t,source,catalog,sources);
  const get=page=>request('search',{q,page});
  const first=await get(1);
  assert.equal(first.items.length,6);
  assert.ok(first.hasMore);
  assert.equal((await get(2)).items.length,18);
  const again=await get(1);
  assert.ok(again.hasMore);
  assert.deepEqual(again.items.map(row=>row.id),first.items.map(row=>row.id));
  assert.ok((await catalog.searchTitles(source,q,1)).hasMore);
  assert.ok((await get(3)).hasMore);
  for(const page of [4,5,6,20])assert.equal((await get(page)).hasMore,false,'页码 '+page);
});

test('电视搜索组合词补查翻页保留原词限制，明确有后页时允许翻过无命中页',async t=>{
  const source='hema',q='临死 师尊',calls=[];
  const sources={
    get:id=>id===source?{id,type:'js'}:null,
    runtime:()=>({call:async(method,[word,,page])=>{
      assert.equal(method,'search');calls.push([word,page]);
      const title=word==='临死'&&page!==2?'临死之前我吻了师尊':'师尊归来';
      return {page,pagecount:3,list:[{id:'row'+page,title}]};
    }})
  };
  const {request}=setup(t,source,createCatalog({sources,provider:{}}),sources);
  const first=await request('search',{q});
  assert.ok(first.hasMore&&first.continueExtra);
  assert.equal(first.items[0].id,'row1');
  const middle=await request('search',{q,page:2,extra:1});
  assert.deepEqual(middle,{items:[],hasMore:true,continueExtra:true});
  const last=await request('search',{q,page:3,extra:1});
  assert.equal(last.items[0].id,'row3');
  assert.equal(last.hasMore,false);
  assert.deepEqual(calls,[[q,1],['临死',1],['临死',2],['临死',3]]);
});

test('电视按季搜索兼容预先追季的季表证据，只展示官方可播且有权限的目标季',async t=>{
  const source='hongguo',q='山海之间第二季';
  const sources=new Map([[source,{id:source,type:'builtin',builtin:true}]]);
  const row=season=>({vod_id:String(100+season),vod_name:'山海之间第'+season+'季',season,vod_episodes:12,playable:true});
  let evidence;
  const calls=[];
  const provider={
    search:async()=>({items:[{id:'101',title:'山海之间'}],pageCount:1}),
    seriesSeasons:async(id,opts)=>{calls.push([id,opts.evidence]);return evidence;}
  };
  const {request}=setup(t,source,createCatalog({sources,provider}),sources);
  evidence={value:[row(1),row(2),row(3)]};
  const found=await request('search',{q});
  assert.deepEqual(found.items.map(item=>[item.id,item.season]),[['102',2]]);
  assert.deepEqual(calls,[['101',true]]);
  for(evidence of [
    {value:[],noSeasonTable:true},
    {value:[row(2)],rejected:true},
    {value:[row(1),{...row(2),playable:false},row(3)]},
    {value:[{...row(2),adult:true}]}
  ]){
    assert.deepEqual((await request('search',{q})).items,[]);
  }
  assert.equal(calls.length,5);
});

test('红果首页、四个单榜和综合推荐各取自己的目录，组合筛选随分类跨页',async t=>{
  const source='hongguo',calls=[];
  const ranks=['rank_hot','rank_human','rank_comic','rank_ai'];
  const classes=['short','human','comic','ai',...ranks].map(id=>({id,name:'目录 '+id}));
  const values={background:'cate_1',topic:'cate_1021',setting:'cate_36',gender:'0',time:'7',sort_type:'2'};
  const options=Object.entries(values).map(([key,v])=>({key,name:key,value:[{n:'全部',v:''},{n:'选项',v}]}));
  const sources=new Map([[source,{id:source,type:'builtin'}]]);
  const provider={
    home:async()=>({classes,filters:{short:options,comic:options,rank_ai:options},items:[title('home')],pageCount:3}),
    category:async(tid,page,extend)=>{
      calls.push({tid,page,extend});
      return {items:[title(tid+'-'+page)],pageCount:3};
    },
    recommendPool:async()=>Array.from({length:32},(_,i)=>({...title('pool-'+i),score:9,heat:'3.2万',rank:i+1,bang:'热播榜'}))
  };
  const {request}=setup(t,source,createCatalog({sources,provider}),sources);
  const home=await request('home');
  assert.equal(home.homeTid,'short');
  assert.equal(home.supportsRecommend,true);
  assert.deepEqual(home.classes.filter(s=>s.group==='rank').map(s=>s.id),ranks);
  assert.deepEqual(home.filters,{short:options});
  assert.equal(home.items[0].id,'home');
  for(const tid of ranks){
    const page=await request('category',{tid,page:2});
    assert.equal(page.tid,tid);
    assert.equal(page.hasMore,true);
    assert.equal(page.items[0].id,tid+'-2');
    assert.equal(page.items[0].rank,undefined);
  }
  for(const page of [1,2,3]){
    const result=await request('category',{tid:'short',page,extend:JSON.stringify(values)});
    assert.equal(result.hasMore,page<3);
    assert.deepEqual(calls.at(-1),{tid:'short',page,extend:values});
  }
  const recommended=await request('recommend',{page:2});
  assert.equal(recommended.items[0].id,'pool-24');
  assert.equal(recommended.items[0].rank,25);
  assert.equal(recommended.items[0].bang,'热播榜');
  assert.equal(recommended.items[0].heat,'3.2万');
  assert.equal(recommended.items[0].score,9);
  assert.equal(recommended.hasMore,false);
  const before=calls.length;
  for(const extend of ['{','[]','null','{"sort_type":2}','{"topic":"cate_36"}','{"token":"x"}',
    '{"__proto__":{"topic":"cate_1021"}}','{"background":"cate_9999"}',' '.repeat(2001)]){
    await assert.rejects(request('category',{tid:'short',extend}),invalid);
  }
  for(const tid of ['rank_hot','comic','another','short?tab=1']){
    await assert.rejects(request('category',{tid,extend:JSON.stringify(values)}),invalid);
  }
  assert.equal(calls.length,before);
});

test('分组目录和独立推荐按来源声明解析，不用首页合集替换分类结果',async t=>{
  const source='demo',calls=[];
  const groups=['channel','genre','topic','rank','setting','attraction','item'];
  const classes=groups.map(group=>({type_id:group+':1',type_name:'分类 '+group,group}));
  const sources={
    get:id=>id===source?{id,type:'js'}:null,
    runtime:()=>({call:async(op,args)=>{
      if(op==='home')return {class:classes,home_tid:'channel:1',recommend_tid:'topic:1',
        featured:[title('featured')],list:[title('main')]};
      assert.equal(op,'category');
      const [tid,page]=args;calls.push(args);
      return {page,pagecount:3,list:[{...title(tid+'-'+page),rank:8}]};
    }})
  };
  const {request}=setup(t,source,createCatalog({sources,provider:{}}),sources);
  const home=await request('home');
  assert.equal(home.supportsRecommend,true);
  assert.equal(home.homeTid,'channel:1');
  assert.equal(home.recommendTid,'topic:1');
  assert.deepEqual(home.classes.map(c=>c.group),groups);
  assert.deepEqual(home.items.map(c=>c.id),['featured','main']);
  assert.deepEqual(home.filters,{});
  const rec=await request('recommend',{page:2});
  assert.equal(rec.tid,'topic:1');
  assert.deepEqual(rec.items.map(c=>c.id),['topic:1-2']);
  assert.equal(rec.items[0].rank,undefined);
  const chart=await request('category',{tid:'rank:1',page:3});
  assert.equal(chart.items[0].rank,8);
  assert.equal(chart.hasMore,false);
  assert.deepEqual(calls,[['topic:1',2,{},{}],['rank:1',3,{},{}]]);
  await assert.rejects(request('category',{tid:'topic:1',extend:'{"gender":"0"}'}),invalid);
});

test('菜单、分页和海报按本平台及分级授权，隐藏地址、越权条目和无来源依据的榜名次',async t=>{
  const source='demo',url='https://invalid.example/private?token=hidden';
  const classes=[
    {id:'top',name:'热播榜',group:'rank',path:url},
    {id:'private',name:'成人专属',group:'rank'},
    {id:'unlisted',name:'未公开',hidden:true},
    {id:'conflict',name:'榜首',group:'rank'},{id:'conflict',name:'冲突分类',group:'genre'},
    {id:'other',name:'异源',source:'outside'},
    {id:url,name:'未知'},{id:'token',name:url}
  ];
  const items=[
    {...title('ok'),desc:'剧目简介',wide:url,rank:6,private:'hidden'},
    {...title('second'),description:url,wide:'/api/downloads/hidden/file'},
    {...title('other'),source:'outside'},
    {...title('hidden'),hidden:true},
    {...title('adult'),tags:['18+']}
  ];
  const {request,actor,tv}=setup(t,source,{
    home:async()=>({classes,items,recommendTid:'private'}),
    category:async(s,tid)=>({source:s,tid,featured:[title('featured')],items}),
    recommend:()=>assert.fail('未声明推荐频道，不能回退到首页')
  });
  const home=await request('home');
  assert.equal(home.supportsRecommend,false);
  assert.deepEqual(home.classes,[{id:'top',name:'热播榜',group:'rank'}]);
  assert.equal(home.recommendTid,undefined);
  assert.equal(home.items[0].rank,undefined);
  await assert.rejects(request('recommend'),invalid);
  await assert.rejects(request('category',{tid:'private'}),invalid);
  await assert.rejects(request('category',{tid:'top',source:'outside'}),denied);
  await assert.rejects(request('category',{tid:'top',adult:1}),denied);
  const page=await request('category',{tid:'top'});
  assert.deepEqual(page.items.map(r=>r.id),['ok','second']);
  assert.equal(page.items[0].rank,6);
  assert.equal(page.items[0].desc,'剧目简介');
  assert.equal(page.items[1].desc,undefined);
  assert.equal(page.items[1].wide,undefined);
  assert.doesNotMatch(JSON.stringify([home,page]),/invalid\.example|private|hidden/);
  assert.match(page.items[0].wide,/^\/api\/tv\/asset\/[a-f0-9-]+\.jpg$/);
  const label=page.items[0].wide.split('/').at(-1);
  assert.equal(tv.asset(actor,label).url.searchParams.get('u'),url);
  for(const change of [{login:'l2'},{revision:3},{platforms:[]}])assert.throws(()=>tv.asset({...actor,...change},label),denied);
  const adult=await request('home',{adult:1},{...actor,adult:true});
  assert.ok(adult.classes.some(c=>c.id==='private'));
  assert.ok(adult.items.some(c=>c.id==='adult'));
});

test('来源只提供普通分类或没有分类时，不从剧目标签推断榜单和目录',async t=>{
  for(const [source,id,group] of [['xifan','68@都市','genre'],['qimao','5','genre'],['yeguo','week','rank'],['demo','new','channel']]){
    const {request,actor}=setup(t,source,{home:async()=>({classes:[{id,name:'选项'}],items:[]})});
    const home=await request('home',{adult:1},{...actor,adult:true});
    assert.deepEqual(home.classes,[{id,name:'选项',group}]);
    assert.equal(home.supportsRecommend,false);
  }
  const {request}=setup(t,'demo',{home:async()=>({items:[{...title('one'),tags:['都市']} ]})});
  assert.deepEqual((await request('home')).classes,[]);
  await assert.rejects(request('category',{tid:'都市'}),invalid);
});
