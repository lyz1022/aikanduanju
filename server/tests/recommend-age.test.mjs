import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {isMature} from '../recommend-pool.mjs';
import assert from 'node:assert/strict';
import {createCatalog} from '../catalog.mjs';
import {createRecommend} from '../recommend.mjs';
const clean={id:'one',title:'样本一',source:'demo'};
const restricted={id:'two',title:'样本二',source:'demo',rating:'１８＋'};
const ids=result=>result.items.map(i=>i.id);
test('推荐榜保留规范化前唯一的分级证据，不展开媒体',async()=>{
  const catalog=createCatalog({sources:new Map(),provider:{recommendPool:async()=>[clean,restricted]}});
  const {items}=await catalog.recommend();
  assert.ok(!items[0].adult);
  assert.equal(items[1].adult,true);
});
test('访客/账号、在线/本地、下一批、稀疏更新、来源标记切换和旧缓存',async()=>{
  const sources=new Map([['demo',{name:'测试源'}],['other',{name:'其他源'}]]);
  const rec=createRecommend({sources,catalog:{recommend:async()=>({items:[]})},
    users:{listHistory:()=>[],listFavorites:()=>[],listFollows:()=>[]}});
  const other={id:'three',source:'other',title:'样本三'};
  try{
    rec.observe({source:'demo',items:[clean,restricted]});
    rec.observe({source:'demo',items:[{...restricted,rating:undefined}]});
    rec.observe({source:'other',items:[other]});
    assert.deepEqual(ids(await rec.forYou({mode:'local',candidates:[clean,{...restricted,rating:null}]})),['one']);
    for(const user of [null,{id:1}]){
      for(const batch of [0,1]){
        const args={user,batch};
        assert.deepEqual(ids(await rec.forYou(args)).sort(),['one','three']);
        assert.ok(ids(await rec.forYou({...args,adult:true})).includes('two'));
        assert.deepEqual(ids(await rec.forYou({...args,mode:'local',candidates:[clean,{...restricted,rating:null,archiveSource:'huangtao'}]})),['one']);
        assert.deepEqual(ids(await rec.forYou({...args,mode:'home',source:'demo',candidates:[clean,{...restricted,rating:null,type_name:'18＋'}]})),['one']);
      }
    }
    sources.get('other').adult=true;
    assert.deepEqual(ids(await rec.forYou({user:{id:1},batch:1})),['one']);
  }finally{rec.stop();}
});

test('旧持久候选首次启动，清洗前不展示丢失标记的行，普通新候选仍可用',async()=>{
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE users(id INTEGER PRIMARY KEY); CREATE TABLE taste_catalog(k TEXT PRIMARY KEY, entry TEXT NOT NULL, stamp INTEGER NOT NULL)');
  db.prepare('INSERT INTO taste_catalog VALUES(?,?,?)').run('demo|two',JSON.stringify({...restricted,rating:undefined,adult:false}),Date.now());
  const catalog={recommend:async()=>({source:'demo',items:[clean,restricted]})};
  const rec=createRecommend({db,catalog});
  try{
    assert.deepEqual(ids(await rec.forYou({batch:1})),['one']);
    assert.deepEqual(ids(await rec.forYou({batch:2})),['one']);
    assert.ok(ids(await rec.forYou({adult:true,batch:1})).includes('two'));
  }finally{rec.stop();db.close();}
});

test('结构化分类经 vendor → rankCard → catalog 保留唯一分级标记',async()=>{
  const vendor=readFileSync(new URL('../vendor/hongguo.cjs',import.meta.url),'utf8');
  const provider=readFileSync(new URL('../provider.mjs',import.meta.url),'utf8');
  const piece=(text,from,to)=>text.slice(text.indexOf(from),text.indexOf(to,text.indexOf(from)));
  const convert=vm.runInNewContext(piece(vendor,'function itemToCard(', 'function categoryData(')+
    piece(vendor,'function rankItemToCard(', 'async function rankPayload(')+
    piece(provider,'const rankCard =','// 并发抓四条榜')+'(row)=>rankCard(rankItemToCard(row))',
    {posterRules:null,isMature,str:v=>String(v||''),cleanUrl:v=>String(v||''),normalizeCoverUrl:v=>v});
  const base={seriesId:'2',title:'样本二'};
  for(const evidence of [{classificationTags:[{label:'１８＋'}]},
    {category_list:[{name:'18+'}]},{video_data:{series_id:'2',series_name:'样本二'},classificationTags:[{name:'18+'}]}]){
    const row=convert({...base,...evidence});
    assert.equal(row.adult,true);
    const catalog=createCatalog({sources:new Map(),provider:{recommendPool:async()=>[row]}});
    assert.equal((await catalog.recommend()).items[0].adult,true);
  }
  assert.ok(!convert({...base,classificationTags:[{name:'118+ 集'}]}).adult);
});
test('已明确标记跨候选过期、重启保留，普通榜单响应仅副本补标',async()=>{
  const db=new DatabaseSync(':memory:');db.exec('CREATE TABLE users(id INTEGER PRIMARY KEY)');
  let now=Date.now();
  const args={db,now:()=>now,catalog:{recommend:async()=>({items:[clean]})}};
  let rec=createRecommend(args);
  const sparse={...restricted,rating:undefined};
  try{
    assert.equal(rec.observe({source:'demo',items:[restricted]}).items[0].adult,true);
    now+=8*86400000;
    rec.observe({source:'demo',items:[clean]});
    assert.equal(db.prepare("SELECT COUNT(*) n FROM taste_catalog").get().n,1);
    rec.stop();rec=createRecommend(args);
    const cached={source:'demo',items:[clean,sparse]};
    const result=rec.observe(cached);
    assert.ok(!cached.items[1].adult);
    assert.equal(result.items[1].adult,true);
    assert.ok(!result.items[0].adult);
    assert.deepEqual(ids(await rec.forYou({batch:1})),['one']);
    assert.deepEqual(ids(await rec.forYou({adult:true,batch:1})).sort(),['one','two']);
    assert.deepEqual(db.prepare("SELECT k FROM taste_mature_keys").all().map(r=>r.k),['demo|two']);
  }finally{rec.stop();db.close();}
});

test('容量淘汰仍保留明确正证据，不因同名或相同 ID 跨源误标',()=>{
  const db=new DatabaseSync(':memory:');db.exec('CREATE TABLE users(id INTEGER PRIMARY KEY)');
  const rec=createRecommend({db,catalog:{recommend:async()=>({items:[]})}});
  try {
    rec.observe({source:'demo',items:[restricted]});
    for(let p=0;p<35;p++)rec.observe({source:'demo',items:Array.from({length:150},(_,i)=>({id:'r'+(p*150+i),title:'普通样本'}))});
    assert.equal(db.prepare('SELECT COUNT(*) n FROM taste_catalog').get().n,5000);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM taste_catalog WHERE k=?').get('demo|two').n,0);
    assert.equal(rec.observe({source:'demo',items:[{id:'two',title:'普通样本'}]}).items[0].adult,true);
    assert.ok(!rec.observe({source:'other',items:[{id:'two',title:'普通样本'}]}).items[0].adult);
  } finally {rec.stop();db.close();}
});

test('已登录旧缓存：无标题正标立即覆盖普通候选，重启仍有效且不跨源',async()=>{
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE users(id INTEGER PRIMARY KEY); INSERT INTO users VALUES(1)');
  const args={db,users:{listHistory:()=>[],listFavorites:()=>[],listFollows:()=>[]},catalog:{recommend:async()=>({items:[]})}};
  let rec=createRecommend(args);
  const feed={user:{id:1},batch:1};
  const row={id:'two',title:'普通样本'};
  try{
    rec.observe({source:'demo',items:[row]});
    rec.observe({source:'other',items:[row]});
    assert.equal((await rec.forYou(feed)).items.length,2);
    assert.equal((await rec.forYou(feed)).cached,true);
    rec.observe({source:'demo',items:[{id:'two',adult:true}]});
    const closed=await rec.forYou(feed);
    assert.equal(closed.cached,false);
    assert.deepEqual(closed.items.map(i=>i.source),['other']);
    assert.equal((await rec.forYou({...feed,adult:true})).items.length,2);
    rec.stop();rec=createRecommend(args);
    assert.deepEqual((await rec.forYou(feed)).items.map(i=>i.source),['other']);
  }finally{rec.stop();db.close();}
});

test('公开目录超150与stale明确正标同样持久化，不刷新旧候选',async()=>{
  const db=new DatabaseSync(':memory:');db.exec('CREATE TABLE users(id INTEGER PRIMARY KEY)');
  const rec=createRecommend({db,catalog:{recommend:async()=>({items:[]})}});
  try {
    const rows=Array.from({length:150},(_,i)=>({id:'p'+i,title:'普通样本'}));
    rec.observe({source:'demo',items:[...rows,restricted],featured:[{...restricted,id:'featured'}]});
    rec.observe({source:'demo',stale:true,items:[{...restricted,id:'stale'}]});
    assert.deepEqual(db.prepare('SELECT k FROM taste_mature_keys ORDER BY k').all().map(r=>r.k),['demo|featured','demo|stale','demo|two']);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM taste_catalog').get().n,150);
    const out=rec.observe({source:'demo',items:['two','stale','featured'].map(id=>({id,title:'稀疏样本'}))});
    assert.ok(out.items.every(i=>i.adult===true));
    assert.ok((await rec.forYou({batch:1})).items.every(i=>!i.adult));
  }finally{rec.stop();db.close();}
});
test('历史索引迁移写入失败不误删旧候选',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE users(id INTEGER PRIMARY KEY); CREATE TABLE taste_catalog(k TEXT PRIMARY KEY,entry TEXT NOT NULL,stamp INTEGER NOT NULL); CREATE TABLE taste_mature_keys(k TEXT PRIMARY KEY) WITHOUT ROWID; CREATE TRIGGER reject_evidence BEFORE INSERT ON taste_mature_keys BEGIN SELECT RAISE(ABORT,"test write blocked"); END;');
    const entry=JSON.stringify({...restricted,adult:true});
    db.prepare('INSERT INTO taste_catalog VALUES(?,?,?)').run('demo|two',entry,Date.now());
    assert.throws(()=>createRecommend({db,catalog:{}}),/test write blocked/);
    assert.equal(db.prepare('SELECT entry FROM taste_catalog WHERE k=?').get('demo|two').entry,entry);
  }finally{db.close();}
});

test('内置、普通来源详情归一化保留明确分级，不按同名或资料不齐推断',async()=>{
  const sources=new Map([['builtin',{id:'builtin',type:'builtin'}],['plain',{id:'plain',type:'js'}]]);
  const provider={detail:async id=>({title:'示例',isAdult:id==='1',episodes:[]})};
  sources.runtime=()=>({call:async(_,[id])=>[{vod_id:id,vod_name:'示例',rating:id==='marked'?'１８＋':'',vod_play_url:''}]});
  const catalog=createCatalog({sources,provider});
  for(const [source,marked,other] of [['builtin','1','2'],['plain','marked','other']]){
    assert.equal((await catalog.detail(source,marked,{metadataOnly:true})).adult,true);
    assert(!((await catalog.detail(source,other,{metadataOnly:true})).adult));
  }
});
