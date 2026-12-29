// 页面搜索共用的纯函数。独立于后台换源、订阅和归档使用的剧名判定。
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TitleSearch = factory();
})(globalThis, function () {
  'use strict';

  // 常见剧名用字。只进行明确的单字映射，不改写显示标题。
  const traditional = new Map((
    '愛爱 惡恶 師师 問问 駕驾 嗎吗 這这 個个 來来 過过 還还 從从 開开 關关 掛挂 時时 間间 無无 盡尽 臨临 ' +
    '歸归 親亲 靈灵 門门 龍龙 鳳凤 離离 婦妇 總总 嬌娇 獨独 寵宠 長长 軍军 戰战 風风 國国 臺台 後后 爺爷 ' +
    '爭争 奪夺 陸陆 劇剧 夢梦 記记 見见 誰谁 勝胜 統统 對对 涼凉 動动 變变 襲袭 體体 與与 為为 萬万 雙双 ' +
    '數数 東东 歲岁 寶宝 兒儿 護护 媽妈 團团 傳传 聖圣 繼继 將将 歡欢 傾倾 異异 裡里 裏里 轉转 於于 緣缘 ' +
    '醫医 俠侠 劍剑 強强 煉炼 獄狱 亂乱 飛飞 讓让 贏赢 贅赘 權权 處处 絕绝 壓压 運运 會会 錯错 學学 紅红 ' +
    '顏颜 謀谋 雲云 歷历 實实 質质 廢废 驚惊 殺杀 顧顾 寧宁 頭头 趙赵 錢钱 孫孙 吳吴 劉刘 張张 陳陈 楊杨 ' +
    '黃黄 蘇苏 蕭萧 葉叶 謝谢 漢汉 終终 鐘钟 說说 裝装 懷怀 窮穷 財财 產产 選选 獲获 當当 隱隐 滿满 級级 ' +
    '敵敌 連连 結结 續续 馬马 難难 鄉乡 麼么 復复 願愿 斷断 覺觉 華华 機机 雖虽 負负 極极 業业 錄录 溫温 ' +
    '尋寻 養养 們们 識识 樂乐 陰阴 陽阳 嬰婴 帶带 禦御 榮荣 賤贱 應应 賀贺 報报 證证 蘭兰 兩两 號号 鋪铺 達达 錦锦 ' +
    '屍尸 鋒锋 壞坏 縣县 館馆 話话 謎谜 進进 農农 線线 殘残 淚泪 勁劲 獸兽 畫画 傷伤 給给 誤误 髮发 補补 ' +
    '輕轻 類类 藝艺 帥帅 眾众 邊边 發发 鐵铁 電电 盜盗 億亿 懸悬 輪轮 組组 優优 奧奥 獵猎 獻献 聽听 價价 ' +
    '閃闪 脫脱 視视 啞哑 餘余 匯汇 孿孪 鄭郑 許许 獎奖 嶽岳 簡简 冊册 寫写 憶忆 麗丽'
  ).split(' ').map(pair => [...pair]));
  const fold = text => String(text ?? '').normalize('NFKC').toLowerCase()
    .replace(/[\u4e00-\u9fff]/g, c => traditional.get(c) || c);
  const normalize = text => fold(text).replace(/[^\p{L}\p{N}]/gu,'');
  const topics = new Set(('系统 女帝 总裁 夫人 逆袭 重生 穿越 都市 玄幻 修仙 古装 武侠 复仇 神医 赘婿 ' +
    '战神 豪门 闪婚 甜宠 萌宝 王妃 霸总 反派 魔尊 师尊 无敌 末世 农村 校园 爱情 悬疑').split(' '));
  const digit = '零一二三四五六七八九';

  function seasonNumber(value) {
    const s = value.replace('两','二');
    if (/^\d{1,3}$/.test(s)) return Number(s);
    if (/^[一二三四五六七八九]$/.test(s)) return digit.indexOf(s);
    if (!/^[一二三四五六七八九]?十[一二三四五六七八九]?$/.test(s)) return 0;
    const [a,b] = s.split('十');
    return (a ? digit.indexOf(a) : 1) * 10 + (b ? digit.indexOf(b) : 0);
  }

  // 季号限于明确后缀。剧名中的年份、续集数字、第八号等保留原义。
  function splitTitle(text) {
    const full = fold(text).trim().replace(/(?:[(【\[]\s*(?:已?完结|全集|完整版|高清版|全\d+集)\s*[)】\]])+$/u,'');
    const suffix = /(?:第\s*([\d零一二两三四五六七八九十]{1,3})\s*季|(?:season|s)\s*(\d{1,3}))[\s)】\]》]*$/u.exec(full);
    if (suffix && !(suffix[2] && /[a-z]$/.test(full.slice(0,suffix.index)))) {
      const body = full.slice(0,suffix.index), season = seasonNumber(suffix[1] || suffix[2]);
      if (season && normalize(body)) return {body,season,suffix:normalize(suffix[0])};
    }
    return {body:full,season:0};
  }

  function compile(input) {
    const raw = String(input ?? '').trim();
    const {body,season} = splitTitle(raw);
    const key = normalize(body);
    const terms = [...new Set(body.split(/\s+/).map(normalize).filter(Boolean))];
    if (terms.length === 1 && key.length===4 && topics.has(key.slice(0,2)) && topics.has(key.slice(2))) {
      terms.splice(0,1,key.slice(0,2),key.slice(2));
    }
    const variants = [];
    if (season) variants.push(key);
    if (terms.length>1) variants.push(...terms.filter(t=>t.length>=2).sort((a,b)=>b.length-a.length));
    variants.push(key);
    // 短剧简称不在上游索引时，可补查前缀，候选仍必须逐一验证。
    if (terms.length===1 && /^[\u4e00-\u9fff]{5,}$/.test(key)) variants.push(key.slice(0,3));
    return {key,terms,season,variants:[...new Set(variants.filter(v=>v && v!==raw))]};
  }

  // 不能用「202」匹配「2024」，也不能用「第2」匹配「第20」。
  function find(text,part) {
    for (let i=text.indexOf(part);i>=0;i=text.indexOf(part,i+1)) {
      if (/^\d/.test(part) && /\d/.test(text[i-1])) continue;
      if (/\d$/.test(part) && /\d/.test(text[i+part.length])) continue;
      return i;
    }
    return -1;
  }

  // UTF-16 偏移指向原始标题，渲染层始终用文本节点构造高亮。
  function ranges(title,pieces) {
    const spans=[];
    let offset=0;
    for (const c of title) {
      const size=normalize(c).length;
      for(let j=0;j<size;j++) spans.push([offset,offset+c.length]);
      offset+=c.length;
    }
    const hits=[];
    for(const [start,end] of pieces.sort((a,b)=>a[0]-b[0])) {
      if (!spans[start] || !spans[end-1]) continue;
      const left=spans[start][0], right=spans[end-1][1], last=hits[hits.length-1];
      if(last && left<=last[1]) last[1]=Math.max(right,last[1]);
      else hits.push([left,right]);
    }
    return hits;
  }

  // 只比较整部剧名。长标题编辑距离不超过 15%，最多两处，数字不能变。
  function similarPieces(a,b) {
    const limit=Math.min(2,Math.floor(Math.max(a.length,b.length)*0.15));
    if (!limit || a.length>80 || Math.abs(a.length-b.length)>limit) return null;
    const numbers=text=>text.match(/[0-9零一二三四五六七八九十百千万亿]+/g)?.join('|');
    if (numbers(a)!==numbers(b)) return null;
    const rows=[Array.from({length:b.length+1},(_,i)=>i)];
    for(let i=1;i<=a.length;i++) {
      const row=[i], prev=rows[i-1];
      for(let j=1;j<=b.length;j++) row.push(Math.min(row[j-1]+1,prev[j]+1,prev[j-1]+(a[i-1]!==b[j-1])));
      if(Math.min(...row)>limit) return null;
      rows.push(row);
    }
    if(rows[a.length][b.length]>limit) return null;
    // 仅高亮编辑路径中原样保留的文字，不把错别字标成命中。
    const pieces=[];
    let i=a.length,j=b.length;
    while(i && j) {
      if(a[i-1]===b[j-1]) {
        pieces.push([j-1,j]);
        i--; j--;
      } else if(rows[i-1][j-1]+1===rows[i][j]) {
        i--; j--;
      } else if(rows[i-1][j]+1===rows[i][j]) i--;
      else j--;
    }
    return pieces;
  }

  function match(q,item) {
    if (!item || !q?.key) return null;
    const title=String(item.title || '');
    const parsed=splitTitle(title), name=normalize(parsed.body);
    if (!name) return null;
    const meta=Number(item.season);
    const season=Number.isInteger(meta) && meta>0 && meta<=999 ? meta : parsed.season;
    if (q.season && q.season!==season) return null;
    function hit(score,pieces,kind='main') {
      if (q.season && parsed.season===q.season)
        pieces.push([name.length,name.length+parsed.suffix.length]);
      return {kind,score,season,ranges:ranges(title,pieces)};
    }
    const {key,terms}=q;
    const pos=find(name,key);
    if (pos>=0) {
      const score=name===key ? (q.season || !parsed.season ? 1000 : 980) : pos===0 ? 940 : 900;
      return hit(score,[[pos,pos+key.length]]);
    }
    if (terms.length>1) {
      const positions=terms.map(t=>find(name,t));
      if(positions.every(x=>x>=0)) return hit(820,terms.map((t,i)=>[positions[i],positions[i]+t.length]));
    } else {
      // 简称只允许两段有序、连续、互不重叠的完整片段。短词不拆字。
      if (key.length>=5 && key.length<=80 && /^[\u4e00-\u9fff]+$/.test(key)) {
        for(let i=key.length-2;i>=2;i--){
          const a=name.indexOf(key.slice(0,i));
          if(a<0)continue;
          const b=name.indexOf(key.slice(i),a+i);
          if(b>=0) return hit(800,[[a,a+i],[b,b+key.length-i]]);
        }
      }
      const pieces=similarPieces(key,name);
      if(pieces) return hit(600,pieces,'similar');
    }
    const tags=Array.isArray(item.tags) ? item.tags : [];
    const labels=new Set(tags.filter(t=>typeof t==='string' && t.length<=10).map(normalize));
    if(labels.has(key) || (terms.length && terms.every(t=>labels.has(t)))) return hit(300,[],'topic');
    return null;
  }
  // 每列独立比较，禁止仅在某两个标题相近时改变比较字段。
  const rank={main:0,similar:1,topic:2};
  function compare(a,b) {
    const x=a.match || {},y=b.match || {};
    return (rank[x.kind] ?? 3)-(rank[y.kind] ?? 3) ||
      (y.score || 0)-(x.score || 0) ||
      Number(!!b.downloaded)-Number(!!a.downloaded) ||
      Number(!!b.subscribed)-Number(!!a.subscribed) ||
      (a.sourceOrder || 0)-(b.sourceOrder || 0) ||
      (a.seriesOrder || 0)-(b.seriesOrder || 0) ||
      (x.season || 0)-(y.season || 0);
  }

  function highlight(node,title,ranges) {
    const text=String(title ?? '');
    node.textContent='';
    let end=0;
    for (const pair of ranges || []) {
      if (!Array.isArray(pair)) continue;
      const [left,right]=pair;
      if (!Number.isInteger(left) || !Number.isInteger(right) || left<end || right<=left || right>text.length) continue;
      const mark=node.ownerDocument.createElement('mark');
      mark.textContent=text.slice(left,right);
      node.append(text.slice(end,left),mark);
      end=right;
    }
    node.append(text.slice(end));
    return node;
  }
  // 仅对当前账号可选的系列排序。忽略季号，不参与订阅、换源、归属和自动选择。
  function organizeGroups(groups,title,season) {
    const name=text=>compile(text).key.replace(/(?<![零一二三四五六七八九十百千万\d])([一二三四五六七八九])(?=个)/g,
      n=>String(digit.indexOf(n)));
    const key=name(title);
    if(!key)return groups;
    const query=compile(key);
    function score(candidate) {
      if(!candidate)return 0;
      if(candidate===key)return 1000;
      if(Math.min(candidate.length,key.length)<4)return 0;
      const hit=match(query,{title:candidate})||match(compile(candidate),{title:key});
      return hit?.score||0;
    }
    return groups.map(group=>{
      const rank=score(name(group.name));
      return {group,rank,occupied:rank&&group.seasons.has(season)?1:0};
    }).sort((a,b)=>b.rank-a.rank||a.occupied-b.occupied).map(item=>item.group);
  }
  return {compile,match,normalize,compare,highlight,organizeGroups};
});
