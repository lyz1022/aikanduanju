import test from 'node:test';
import assert from 'node:assert/strict';
import T from '../../web/title-search.js';

const hit=(q,title,fields={})=>T.match(T.compile(q),{title,...fields});
const season2='九恶妃每日一问，陛下驾崩了吗？第二季';
const parts=(q,title)=>hit(q,title).ranges.map(([a,b])=>title.slice(a,b));

test('短词必须完整出现，备注、简介、零散共字不能进入结果',()=>{
  for(const title of ['回到九九','九皇叔的神医毒妃','恶犬','九品权臣','恶妃归来']) {
    assert.equal(hit('九恶妃',title,{desc:'九恶妃',remarks:'九恶妃',tags:['九恶','妃']}),null);
  }
  assert.equal(hit('合欢宗','重生在魔门合欢殿当弟子'),null);
  assert.equal(hit('总裁夫人','夫人她逃了'),null);
  assert.equal(hit('合欢宗','合欢宗第一男修').kind,'main');
  assert.equal(hit('侠','大侠').kind,'main');
  assert.equal(hit('？！','什么'),null);
});

test('限定季数时支持不同书写和实际季号，不假定未知季次',()=>{
  for(const q of ['九恶妃第二季','九惡妃第２季','九恶妃 第2季','九恶妃S02','九恶妃 Season 2','《九恶妃》（第二季）']){
    const query=T.compile(q);
    assert.equal(query.variants[0],'九恶妃');
    assert.equal(query.season,2);
    assert.deepEqual(parts(q,season2),['九恶妃','第二季']);
    assert.equal(hit(q,'九恶妃'),null);
    assert.equal(hit(q,'九恶妃',{season:2}).kind,'main');
    assert.equal(hit(q,'九恶妃第三季'),null);
    assert.equal(hit(q,season2,{season:1}),null);
  }
  assert.equal(hit('九恶妃第12季','九恶妃第十二季（全集）').season,12);
  assert.equal(hit('九恶妃第2季','九恶妃第20季'),null);
  assert.equal(hit('九恶妃2','九恶妃第二季'),null);
  assert.equal(hit('第八号当铺','第八號當鋪').season,0);
});

test('保留年份与原题数字，支持全半角、拼写大小写及原始 UTF-16 偏移',()=>{
  assert.equal(hit('202','回到2024年'),null);
  assert.equal(hit('重生之我回到了2023年','重生之我回到了2024年'),null);
  assert.equal(hit('杀手2','杀手21'),null);
  assert.equal(hit('杀手','杀手2').season,0);
  assert.deepEqual(parts('ai系统','🎬《ＡＩ·系統》〔高清〕'),['ＡＩ·系統']);
  assert.deepEqual(parts('我的系统不对劲','我的系統不對勁，女帝心動我開掛'),['我的系統不對勁']);
});

test('多关键词同在剧名中，关联简称必须覆盖完整输入',()=>{
  assert.deepEqual(parts('九恶妃驾崩',season2),['九恶妃','驾崩']);
  assert.deepEqual(parts('临死 师尊','临死之前我吻了师尊'),['临死','师尊']);
  assert.equal(hit('临死 师尊','师尊归来'),null);
  for (const query of ['系统女帝','系统 女帝','女帝 系统']) {
    assert.deepEqual(parts(query,'我的系统不对劲，女帝心动我开挂'),['系统','女帝']);
    assert.equal(hit(query,'婚内约法三十章',{tags:['系统命令','女帝心动']}),null);
    assert.equal(hit(query,'女帝心动',{tags:['系统']}),null);
  }
});

test('长名近似及完整题材只进入次要分组',()=>{
  assert.equal(hit('临死之前我吻了师尊','临死前，我吻了师尊').kind,'similar');
  assert.equal(hit('临死之前我吻了师尊','临死之前我遇见师尊'),null);
  assert.equal(hit('重生','其他标题',{tags:['都市','重生']}).kind,'topic');
  assert.equal(hit('重生','其他标题',{tags:['重生在一次意外之后']}),null);
  assert.equal(hit('重生','其他标题',{tags:'都市重生'}),null);
});

test('先按匹配级别，再按本地、订阅、来源与季度稳定排序',()=>{
  const item=(id,title,extra={})=>({id,title,match:hit('九恶妃',title,extra),...extra});
  const items=[
    item(7,'热门',{tags:['九恶妃'],downloaded:true}),
    item(5,season2),
    item(6,'续集九恶妃'),
    item(1,'九恶妃'),
    item(4,'九恶妃每日一问，陛下驾崩了吗？'),
    item(3,season2,{subscribed:true}),
    item(2,season2,{downloaded:true})
  ];
  assert.deepEqual(items.sort(T.compare).map(x=>x.id),[1,2,3,4,5,6,7]);
});

test('近似题名只高亮原样命中的字，季号后额外标记不高亮',()=>{
  assert.deepEqual(parts('临死之前我吻了师尊','临死之前我吻了师尊第二季'),['临死之前我吻了师尊']);
  assert.deepEqual(parts('临死之前我吻了师尊','临死之前我问了师尊'),['临死之前我','了师尊']);
  assert.deepEqual(parts('九恶妃S02','九恶妃第二季（全集）'),['九恶妃第二季']);
  assert.equal(hit('重返一九九八年建新家','重返一九九九年建新家'),null);
});

test('完整标签与组合标签仅进入相关题材，标签片段和简介不匹配',()=>{
  for (const tags of [['系统女帝'],['系统','女帝']]) {
    assert.equal(hit('系统女帝','风起',{tags}).kind,'topic');
  }
  assert.equal(hit('系统 女帝','风起',{tags:['系统','女帝归来']}),null);
  assert.equal(hit('系统 女帝','风起',{tags:['系统','女帝以天下为己任']}),null);
});
