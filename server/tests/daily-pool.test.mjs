import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {setImmediate as flush} from 'node:timers/promises';
import {createPool} from '../recommend-pool.mjs';

const HOUR=3600000, start=Date.UTC(2026,11,29);
const catalogRows=['hongguo','qimao','xifan','hema','haokan','huolong','huangguo','huangtao','huangju'];
function fixture(t,options={}){
  const db=new DatabaseSync(':memory:');
  let clock=start;
  const sources=new Map(catalogRows.map(id=>[id,{id,name:id,builtin:true,version:'1.0',type:'js'}]));
  sources.list=()=>({sources:[...sources.values()]});
  const create=()=>createPool({db,sources,catalog:options.catalog||{},now:()=>clock});
  let pool=create();
  t.after(()=>{pool.stop();db.close();});
  return {sources,db,pool,advance:ms=>{clock+=ms;},restart(){pool.stop();return pool=create();}};
}
const card=(id,props)=>({id,title:'测试'+id,...props});
const home=(source,items,extra={})=>({source,classes:[],page:1,items,...extra});
const one=(pool,source,id,adult=false)=>pool.featured(source,adult).find(x=>x.id===id);
const category=(source,tid,items,page=1)=>({source,tid,page,items});

test('首页与上新榜各自留证，不把采集、年份或数字 ID 当上映时间，不用普通分类伪造名次', t=>{
  const {pool}=fixture(t);
  pool.observe(home('hongguo',[card('1'),card('2',{year:'2026',stamp:start})]));
  pool.observe(category('hongguo','short',[card('2')]),'',{kind:'category',sortType:'2'});
  pool.observe(category('hongguo','rank_hot',[card('3',{rank:77})],2));
  pool.observe(category('hongguo','short',[card('4')],2),'',{kind:'category',sortType:'2'});
  assert.equal(one(pool,'hongguo','2').hotRank,2);
  assert.equal(one(pool,'hongguo','2').newRank,1);
  assert.equal(one(pool,'hongguo','2').publishedAt,undefined);
  assert.equal(one(pool,'hongguo','3').hotRank,77);
  assert.equal(one(pool,'hongguo','4').newRank,undefined);
  for(const source of ['qimao','xifan']){
    pool.observe(home(source,[card('9999999999999')],{classes:[{id:'a',name:'都市'}]}));
    const row=one(pool,source,'9999999999999');
    assert.equal(row.hotRank,undefined);
    assert.equal(row.newRank,undefined);
    assert.equal(row.publishedAt,undefined);
    assert(row.tags.includes('都市'));
  }
  pool.observe(home('hema',[card('normal')],{featured:[card('pick')]}));
  assert.equal(one(pool,'hema','pick').hotRank,1);
  pool.observe(home('haokan',[card('hot')],{homeTid:'1'}));
  pool.observe(category('haokan','2',[card('new')]));
  assert.equal(one(pool,'haokan','hot').hotRank,1);
  assert.equal(one(pool,'haokan','new').newRank,1);
});
test('火龙逐次复核即时有效性，只用榜单已确认的名次',t=>{
  const {pool,sources}=fixture(t);
  const available=new Set(['ok','tail']);
  sources.runtime=()=>({isVerified:id=>available.has(id),featuredRanks:()=>({new:new Map([['ok',7]]),hot:new Map()})});
  const items=[card('tail'),card('expired'),card('ok')];
  pool.observe(home('huolong',items,{homeTid:'verified',featured:items}));
  pool.observe(category('huolong','new',items));
  assert.deepEqual(pool.featured('huolong').map(i=>i.id).sort(),['ok','tail']);
  assert.equal(one(pool,'huolong','ok').newRank,7);
  assert.equal(one(pool,'huolong','tail').hotRank,undefined);
  assert.equal(one(pool,'huolong','tail').newRank,undefined);
  available.clear();assert.deepEqual(pool.featured('huolong'),[]);
});
test('三家限制平台的榜单、普通目录与已归档平台相互隔离',t=>{
  const {pool,sources}=fixture(t);
  for (const [source,hot,fresh]of [['huangguo','rank:hot','latest-duanju'],['huangtao','rank:week','updates'],['huangju','completed','new']]){
    pool.observe(category(source,hot,[card('1',{rank:7})]));
    pool.observe(category(source,fresh,[card('1'),card('2')]));
    assert.deepEqual(pool.featured(source),[]);
    assert.equal(one(pool,source,'1',true).hotRank,7);
    assert.equal(one(pool,source,'1',true).newRank,1);
    assert.equal(one(pool,source,'2',true).newRank,2);
    assert.equal(one(pool,source,'2',true).hotRank,undefined);
  }
  pool.observe(home('huangju',[card('future',{rank:3,bang:'新剧榜'})],{homeTid:'new',featured:[card('future',{rank:3,bang:'新剧榜'})]}));
  assert.equal(one(pool,'huangju','future',true).hotRank,undefined);
  assert.equal(one(pool,'huangju','future',true).newRank,3);
  for(const id of ['niuniu','huangdou']){
    sources.set(id,{id,type:id==='huangdou'?'local':'js',builtin:true});
    pool.observe(home(id,[card('one')]));
    assert.deepEqual(pool.featured(id,true),[]);
  }
  pool.observe(home('hongguo',[card('1'),card('2',{playable:false})]));
  pool.observe({...home('hongguo',[card('1',{rating:'18+'})]),stale:true});
  assert.deepEqual(pool.featured('hongguo'),[]);
  assert.equal(pool.featured('hongguo',true).length,1);
});

test('稀疏回包和重启后仍有可靠的评分、标签、合集、海报与同剧热度增长，内部信息不出现在旧接口',t=>{
  const {pool,advance,restart}=fixture(t);
  const rich=card('2',{rank:13,heat:'2万热度',tags:['仙侠'],cover:'https://example.invalid/tag.jpg',
    score:'9.1',remarks:'全13集',collectionId:'series',season:2,publishedAt:start/1000-86400});
  const input=home('hongguo',[rich]);
  const seen=pool.observe(input);
  assert.deepEqual(seen,input);
  assert.equal(one(pool,'hongguo','2').heatGrowth,undefined);
  advance(6*HOUR);
  pool.observe(home('hongguo',[card('2',{rank:12,heat:'3万热度'})]));
  pool.observe(category('hongguo','short',[card('2',{tags:['冒险']})]),'',{sortType:2});
  const next=restart();
  const x=one(next,'hongguo','2');
  assert.equal(x.firstSeenAt,start);
  assert.equal(x.publishedAt,start-24*HOUR);
  assert.equal(x.score,9.1);
  assert.equal(x.rank,12);assert.equal(x.hotRank,12);assert.equal(x.newRank,1);
  assert(x.heatGrowth>0&&x.heatGrowth<=1);
  for(const prop of ['cover','remarks','collectionId','season'])assert.equal(x[prop],rich[prop]);
  for(const tag of ['仙侠','冒险'])assert(x.tags.includes(tag));
  for (const row of [next.lookup('hongguo|2'),...next.values()]){
    for(const key of ['firstSeenAt','publishedAt','newRank','hotRank','heatGrowth','daily'])assert(!Object.hasOwn(row,key));
  }
  advance(8*24*HOUR);
  assert.deepEqual(next.featured('hongguo'),[]);
});
test('候选不跨版本、来源、注册实例；旧自装脚本缓存和晚到的旧响应不参与精选',t=>{
  const {db,pool,sources,restart}=fixture(t);
  const old={id:'external',type:'js',version:'1',builtin:false};
  sources.set(old.id,old);
  pool.observe(home(old.id,[card('first')]));
  assert.equal(pool.featured(old.id).length,1);
  sources.delete(old.id);assert.equal(pool.featured(old.id).length,0);
  sources.set(old.id,{...old});
  pool.observe(home(old.id,[card('delayed')]),'',{entry:old});
  assert.deepEqual(pool.featured(old.id),[]);
  pool.observe(home('hongguo',[card('other',{source:'haokan'}),card('first')]));
  assert.deepEqual(pool.featured('hongguo').map(i=>i.id),['first']);
  sources.get('hongguo').version='2';
  assert.deepEqual(pool.featured('hongguo'),[]);
  db.prepare('INSERT INTO taste_catalog VALUES (?,?,?)').run('external|legacy',JSON.stringify({...card('legacy'),source:'external',visibilitySchema:1}),start);
  const next=restart();assert.deepEqual(next.featured('external'),[]);
  next.observe(home(old.id,[card('second')]));
  assert.deepEqual(next.featured(old.id).map(i=>i.id),['second']);
});

test('后台按原预算单任务预热，红果请求明确的最新排序，好看取新剧，18+ 首次开启仅唤醒尚未预热的平台',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const calls=[];
  const catalog={
    async recommend(page){calls.push('recommend'+page);return {source:'hongguo',recommend:true,page,items:[]};},
    async home(source){
      calls.push(source+' home');
      const classes={
        hongguo:[['short','短剧'],['rank_hot','红果热播榜'],['rank_ai','AI剧热播榜']],
        haokan:[['1','热播剧'],['2','新剧']],
        huolong:[['verified','全部'],['hot','最热'],['new','最新']],
        huangtao:[['updates','最近更新']]
      }[source]||[];
      return home(source,[card('home')],{classes:classes.map(([id,name])=>({id,name})),
        homeTid:source==='haokan'?'1':source==='huolong'?'verified':''});
    },
    async category(source,tid,page,extend){
      calls.push([source,tid,extend.sort_type||'default'].join(' '));
      return category(source,tid,[card(tid)],page);
    },
  };
  const {pool,advance,sources}=fixture(t,{catalog});
  sources.set('niuniu',{id:'niuniu',type:'js',builtin:true});
  sources.set('local',{id:'local',type:'local',builtin:true});
  const step=async ms=>{
    advance(ms);t.mock.timers.tick(ms);
    await flush();
  };
  pool.activate();
  await step(12000);
  for(let i=0;i<15;i++)await step(3500);
  assert(calls.includes('hongguo short 2'));
  assert(calls.includes('haokan 2 default'));
  assert(calls.includes('huolong hot default'));
  assert(!calls.includes('haokan 1 default'));
  assert(!calls.includes('huolong new default'));
  assert(!calls.some(s=>s.startsWith('huang')||s.startsWith('local')||s.startsWith('niuniu')));
  assert.equal(one(pool,'hongguo','short').newRank,1);
  assert.equal(one(pool,'haokan','2').newRank,1);
  const normal=calls.length;
  pool.activate(true);
  for(let i=0;i<10;i++)await step(3500);
  assert(calls.slice(normal).every(s=>s.startsWith('huang')));
  assert(calls.includes('huangtao updates default'));
  assert.equal(one(pool,'huangtao','updates',true).newRank,1);
  const final=calls.length;
  pool.activate(true);await step(12000);
  assert.equal(calls.length,final);
  pool.stop();
  await step(8*HOUR);
  assert.equal(calls.length,final);
});

test('稀疏分类不清空可靠名次，明确撤销评分生效，陈旧数据和重复热度不形成新信号',t=>{
  const {pool,advance}=fixture(t);
  const sample=(props={})=>card('7',{heat:'2万热度',...props});
  pool.observe(home('hongguo',[sample({score:9,rank:7})]));
  advance(30*60000);
  pool.observe(category('hongguo','comic',[sample({heat:'4万热度',score:0,rank:0})]));
  let x=one(pool,'hongguo','7');
  assert.equal(x.hotRank,7);
  assert.equal(x.rank,7);
  assert.equal(x.score,9);
  assert.equal(x.heatGrowth,undefined);
  const result=pool.observe({source:'hongguo',stale:true,items:[sample({rank:1,score:8})]});
  assert.equal(result.items[0].score,8);
  assert.deepEqual(one(pool,'hongguo','7'),x);
  advance(25*HOUR);
  pool.observe(category('hongguo','comic',[sample({score:null})]));
  x=one(pool,'hongguo','7');
  assert.equal(x.hotRank,undefined);assert.equal(x.score,undefined);
  assert.equal(x.heatGrowth,undefined);
  pool.observe(category('hongguo','comic',[sample({publishedAt:start+72*HOUR})]));
  assert.equal(one(pool,'hongguo','7').publishedAt,undefined);
});

test('首页、分类和推荐榜切换不借用错误源或下一页的显示次序，未核定的旧来源正向标记继续生效',t=>{
  const {pool}=fixture(t);
  pool.observe({source:'hongguo',page:1,recommend:true,items:[card('mix',{score:9.9})]});
  assert.equal(one(pool,'hongguo','mix').hotRank,undefined);
  pool.observe({source:'huangju',page:2,recommend:true,tid:'new',items:[card('new',{rank:40})]});
  const upcoming=one(pool,'huangju','new',true);
  assert.equal(upcoming.hotRank,undefined);assert.equal(upcoming.newRank,40);
  pool.observe({source:'hema',items:[card('child')]},'',{kind:'category',name:'18+特辑'});
  assert.equal(one(pool,'hema','child'),undefined);
  assert.equal(one(pool,'hema','child',true)?.adult,true);
});

test('红果公开片单经真实目录适配后保留官方首次可见时间，不把更新时间当作上线时间',async t=>{
  const {mkdtempSync,rmSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const initial=process.env.DATA_DIR,dir=mkdtempSync(join(tmpdir(),'aikan-featured-'));
  process.env.DATA_DIR=dir;
  t.after(()=>{
    if(initial===undefined)delete process.env.DATA_DIR;else process.env.DATA_DIR=initial;
    rmSync(dir,{recursive:true,force:true});
  });
  const {provider,vendor}=await import('../provider.mjs?daily-home');
  const {createCatalog}=await import('../catalog.mjs');
  const {pool,sources}=fixture(t);
  sources.set('hongguo',{id:'hongguo',type:'builtin',builtin:true});
  const catalog=createCatalog({sources,provider});
  const first=String(Math.floor((Math.min(start,Date.now())-3*HOUR)/1000));
  vendor.categoryPage=async()=>({loaderData:{category_page:{recommendList:[
    {video_data:{series_id:'100011',series_name:'合成一',first_visible_time:first,episode_cnt:23}},
    {series_id:'100012',series_name:'合成二',update_time:first},
    {series_id:'100013',series_name:'合成三',first_visible_time:'9999999999'}
  ]}}});
  const home=await catalog.home('hongguo',1);
  pool.observe(home);
  pool.observe(await catalog.category('hongguo','short',1,{sort_type:'2'}),'',{kind:'category',sortType:2});
  const row=one(pool,'hongguo','100011');
  assert.equal(row.publishedAt,Number(first)*1000);
  assert.equal(row.totalEpisodes,23);
  assert.equal(row.hotRank,1);assert.equal(row.newRank,1);
  assert.equal(one(pool,'hongguo','100012').publishedAt,undefined);
  assert.equal(one(pool,'hongguo','100013').publishedAt,undefined);
});
