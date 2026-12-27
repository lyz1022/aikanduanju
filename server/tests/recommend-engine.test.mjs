import test from "node:test";
import assert from "node:assert/strict";
import { rankFeed, showKey, traitsFor, genres } from "../recommend-engine.mjs";

const now = Date.UTC(2026,10,1);
const day = 86400000;
const item = (id,...tags) => ({source:"demo",id:String(id),title:"剧"+id,tags});
const watch = (id,tag,details={}) => ({
  ...item(id,tag), at:now, kind:"watch", episodeId:"e1", sessionId:"one",
  watchedMs:60000, coveredMs:60000, dur:60, ...details,
});
const rank = (options = {}) => rankFeed({now,...options});
const profile = signals => Object.fromEntries(rank({signals}).profile.map(t=>[t.tag,t.weight]));
const ids = result => result.items.map(it=>it.id);

test("别名归一且拒绝单字碰撞，组合偏好优先于同一标签，星标只引用候选评分", () => {
  assert.ok(genres.includes("仙侠"));
  assert.deepEqual(traitsFor({tags:["修真","修仙","系统流"],title:"他是我的师尊"}),["仙侠","系统","师徒"]);
  assert.deepEqual(traitsFor({title:"爱你的人在城里"}),[]);
  const candidates = [item(1,"仙侠"),item(2,"系统"),{...item(3,"修仙","系统流"),score:"8.7"}];
  const result = rank({candidates,signals:[watch("seed","修真",{tags:["仙侠","系统"]})]});
  assert.equal(result.items[0].id,"3");
  assert.equal(result.items[0].score,8.7);
  assert.ok(result.items[0].explanation.includes("组合"));
  assert.equal(result.items[1].score,undefined);
  assert.ok(!Object.hasOwn(candidates[0],"reason"));
  const cold=rank({candidates:[{...item(4),score:0}, {...item(2),score:321}, {...item(5),score:"9.5"}]});
  assert.deepEqual(cold.items.map(it=>it.score),[undefined,undefined,9.5]);
});

test("严格超过十秒才计入，不把进度或时长虚构成完播，快照和旧历史不叠加放大", () => {
  assert.deepEqual(profile([watch("1","都市",{watchedMs:10000})]),{});
  const short=watch("1","都市",{watchedMs:11000,coveredMs:11000,pos:60,complete:true});
  const snapshot=watch("1","都市",{watchedMs:17000,coveredMs:17000});
  const legacy={...short,kind:"history"};
  assert.deepEqual(profile([legacy,short,snapshot,short]),profile([snapshot]));
  assert.ok(profile([short]).都市<profile([snapshot]).都市);
  assert.ok(profile([legacy]).都市<profile([watch("1","都市")]).都市);
  assert.ok(profile([watch("1","都市",{auto:true})]).都市<profile([watch("1","都市")]).都市);
  const skipped = watch("1","都市",{coveredMs:20000});
  const full = watch("2","仙侠",{totalEpisodes:1000});
  const p = profile([skipped,full]);
  assert.ok(p.仙侠>p.都市);
  const repeat = watch("1","都市",{episodeId:"e2",at:now-day,coveredMs:20000});
  assert.ok(profile([skipped,repeat]).都市>profile([skipped]).都市);
});

test("按整剧聚合主动收藏和订阅，自动补集、自动订阅和多季重复项不放大兴趣", () => {
  const saved={...item(11,"古装"),kind:"subscribe",collectionId:"shows"};
  const extras=Array.from({length:20},(_,i)=>({...saved,id:String(i+20),season:i+2}));
  const signals=[saved,{...item(12,"热血"),kind:"favorite"}];
  assert.deepEqual(profile([...signals,...extras]),profile(signals));
  assert.deepEqual(profile([...signals,...extras.map(it=>({...it,kind:"download",auto:true}))]),profile(signals));
  const p=profile([...signals,{...item("manual","家庭"),kind:"download"},{...item("s","都市"),kind:"shared"}]);
  assert.ok(p.古装>p.家庭 && p.热血>p.家庭 && p.家庭>p.都市);
  const local=rank({candidates:[item(8,"家庭"),item(4,"古装")],local:true,signals});
  assert.equal(local.items[0].reason,"根据订阅推荐");
});

test("近期影响更大，180天前的兴趣不参与打分，重置后不从旧行为重建，偏好不跨次污染", () => {
  const a=watch("1","冒险"), b=watch("2","热血",{at:now-20*day}), c=watch("3","家庭",{at:now-181*day});
  const p=profile([a,b,c]);
  assert.ok(p.冒险>p.热血);
  assert.equal(p.家庭,undefined);
  assert.deepEqual(rank({signals:[b,c],preferences:{resetAt:now-day}}).profile,[]);
  const candidates=[item(4,"冒险"),item(5,"热血")];
  const first=rank({candidates,preferences:{liked:["热血"]}});
  assert.equal(first.items[0].id,"5");
  const second=rank({candidates,preferences:{liked:["冒险"]}});
  assert.equal(second.items[0].id,"4");
  assert.equal(rank({candidates}).profile.length,0);
  assert.equal(first.items[0].id,"5");
});

test("已观看和已屏蔽组不再推荐，同名不同平台不混，只有已确认组跨源去重", () => {
  const one={...item(1),collectionId:"a"};
  const two={...item(2),collectionId:"a"};
  const other={...one,source:"other"};
  assert.notEqual(showKey(one),showKey(other));
  const candidates=[one,two,other,{...item(3),groupId:"shared"},{...item(4),source:"other",groupId:"shared"},
    {...item(5),title:"山中少年第一季"},{...item(6),title:"山中少年第2季"}];
  assert.equal(rank({candidates}).items.length,4);
  const feedback=[{...item(4),source:"other",action:"block",at:now}];
  const result=rank({candidates,signals:[watch(1,"冒险")],preferences:{feedback},local:true});
  assert.deepEqual(result.items.map(it=>it.source),["other","demo"]);
  assert.equal(result.items[0].id,"1");
});

test("展示过滤、负反馈和换批覆盖剩余剧目，池不足仍不突破屏蔽", () => {
  const candidates=Array.from({length:100},(_,i)=>item(i+1,i%2?"爱情":"热血"));
  const first=rank({candidates,signals:[watch("seed","热血")]});
  assert.equal(first.items.length,36);
  assert.equal(first.basis.total,36);
  const feedback=first.items.map(it=>({...it,action:"seen",at:now}));
  for (const options of [{preferences:{feedback}},{exclude:ids(first).map(id=>"demo|"+id)}]) {
    const next=rank({candidates,batch:1,...options});
    assert.equal(ids(next).filter(id=>ids(first).includes(id)).length,0);
  }
  const less={...item(1,"热血"),at:now,action:"less"};
  const block={...item(2),at:now,action:"block"};
  const dislike={...item(4),at:now,action:"dislike"};
  const filtered=rank({candidates:candidates.slice(0,6),preferences:{feedback:[less,block,dislike]}});
  assert.equal(filtered.items.length,3);
  assert.equal(filtered.items[0].id,"6");
  assert.deepEqual(ids(filtered).sort(),["3","5","6"]);
  assert.notDeepEqual(ids(rank({candidates:candidates.slice(0,8),batch:1})),ids(rank({candidates:candidates.slice(0,8)})));
});

test("冷启动也会避开近日曝光内容，手动减少题材及恢复互不串用", () => {
  const candidates=[item(1,"家庭"),item(2,"玄幻"),item(3,"热血")];
  const feedback={...candidates[0],action:"seen",at:now};
  assert.equal(ids(rank({candidates,seen:[feedback]}))[0],"2");
  assert.equal(ids(rank({candidates,seen:[{...feedback,at:now-10*day}]}))[0],"2");
  assert.equal(ids(rank({candidates,seen:[{...feedback,at:now-16*day}]}))[0],"1");
  const signals=[watch("seed","家庭")];
  assert.equal(ids(rank({signals,candidates,preferences:{disliked:["家庭"]}}))[0],"2");
  assert.equal(ids(rank({signals,candidates}))[0],"1");
  const raw=watch("seed","家庭",{watchedMs:20000,coveredMs:20000});
  const short=profile([raw]), long=profile([{...raw,watchedMs:240000}]);
  assert.ok(short.家庭<long.家庭);
  assert.ok(profile([raw,{...raw,at:now-day,sessionId:"day2"}]).家庭>short.家庭);
});

test("候选充足时交错加入近期、相似、热门和探索位，且包含多个来源", () => {
  const candidates=Array.from({length:120},(_,i)=>({
    ...item(i+1),source:i%2?"hongguo":"other",tags:i<80?["都市","爱情","仙侠"]:["青春","探案"]
  }));
  const signals=Array.from({length:15},(_,i)=>watch("seed","仙侠",{tags:["仙侠","都市"],episodeId:i}));
  const result=rank({candidates,signals});
  assert.deepEqual(result.basis.counts,{personal:18,recent:7,similar:5,popular:4,explore:2});
  assert.equal(new Set(result.items.map(i=>i.source)).size,2);
  assert.equal(new Set(ids(result)).size,36);
});
