// 预检只保存当前公开目录中已通过样本的指纹。指纹只参与排序，不能用于构造请求或跳过复验。
import {createHash} from "node:crypto";
import {fail} from "../errors.mjs";
import {probeMessage,probeReason} from "./probe-reasons.mjs";

const DAY = 86400_000, POOL = 8, LIMIT = 6;
const perTitle = new Set(["permission","preview","identity","episode","samples"]);
// 西饭同一剧号可带不同的入口后缀，不能把不同入口计成多部剧。
const fingerprint = (source,id) => createHash("sha256").update(
  JSON.stringify([source,source==="xifan" ? id.split("#",1)[0] : id])).digest("hex");
const count = (value,limit) => Number.isSafeInteger(value) && value>=0 && value<=limit ? value : 0;
const validAt = (value,now) => Number.isSafeInteger(value) && value>=0 && value<=now;

export function readProbe(row,now) {
  const p=row.probe;
  if (!p || !validAt(p.at,now) || !["passed","failed","insufficient"].includes(p.status) ||
      !["apply","install","configure","test"].includes(p.action)) return null;
  const report={at:p.at,status:p.status,action:p.action,reason:p.reason ? probeReason({probeReason:p.reason}) : "",
    samples:count(p.samples,LIMIT),reused:count(p.reused,LIMIT),skipped:count(p.skipped,LIMIT),
    poolSize:pool(row,now).length};
  return {...report,message:probeMessage(report)};
}

function pool(row,now) {
  const found = new Map();
  for (const item of Array.isArray(row.samplePool) ? row.samplePool.slice(0,POOL) : []) {
    if (typeof item?.key==="string" && /^[a-f0-9]{64}$/.test(item.key) && validAt(item.at,now) && now-item.at<7*DAY)
      found.set(item.key,{key:item.key,at:item.at});
  }
  return [...found.values()];
}

export const sampleError = reason => Object.assign(fail("UPSTREAM","样本未通过核验"),{probeReason:reason});

export class ProbeSamples {
  phase = "catalog";
  samples = 0;
  reused = 0;
  skipped = 0;
  failures = [];
  seen = new Set();

  constructor(source,row={},now=Date.now()) {
    this.source=source;
    this.pool=pool(row,now);
    this.turn=count(row.sampleTurn,0x7fffffff);
    this.now=now;
  }

  recognizes(id) {
    return this.pool.some(p=>p.key===fingerprint(this.source,id));
  }

  order(rows) {
    const prior=new Map(this.pool.map(({key},i)=>[key,i]));
    const known=[],fresh=[],ids=new Set();
    for (const row of rows) {
      if (typeof row?.id!=="string" || !row.id.trim() || row.id.length>2048) continue;
      const key=fingerprint(this.source,row.id);
      if (ids.has(key) || this.seen.has(key)) continue;
      ids.add(key);
      const candidate={row,key,index:prior.get(key)};
      (prior.has(key)?known:fresh).push(candidate);
    }
    // 历史项按最久未复核优先。每三轮或一天未验证时先抽一个新样本，列表不换也有机会轮换。
    known.sort((a,b)=>a.index-b.index);
    const start=this.turn % (fresh.length || 1);
    const other=fresh.slice(start).concat(fresh.slice(0,start));
    if (other.length && known.length && (this.turn%3===2 || this.now-this.pool.at(-1).at>=DAY)) known.unshift(other.shift());
    return known.concat(other);
  }

  async verify(rows, test, signal, supplement) {
    // 最多查六部不同剧，三个独立技术失败就停止。换样不绕过平台限流和安全拒绝。
    for (let page=0;page<2;page++) {
      const candidates=this.order(rows);
      for (const {row,key,index} of candidates) {
        signal?.throwIfAborted();
        this.seen.add(key);
        this.samples++;
        if (index!==undefined) this.reused++;
        this.phase="detail";
        try {
          const result=await test(row);
          signal?.throwIfAborted();
          this.pool=this.pool.filter(p=>p.key!==key).slice(1-POOL);
          this.pool.push({key,at:this.now});
          return result;
        } catch (error) {
          signal?.throwIfAborted();
          const reason=probeReason(error,this.phase);
          if (["limited","protected"].includes(reason)) throw error;
          if (perTitle.has(reason)) {
            this.pool=this.pool.filter(p=>p.key!==key);
            this.skipped++;
          }
          this.failures.push({reason,phase:this.phase});
          if (this.samples>=LIMIT || this.samples-this.skipped>=3 || supplement && !page && this.samples===3) break;
        }
      }
      if (!supplement || page || this.samples>=LIMIT || this.samples-this.skipped>=3) break;
      signal?.throwIfAborted();
      this.phase="catalog";
      rows=[...await supplement(),...rows];
    }
    const issues=this.failures.filter(f=>!perTitle.has(f.reason));
    // 同一部剧须逐项成功，不能拿甲的首片与乙的海报拼成一次通过。
    const last=issues.find(f=>f.phase==="poster") || issues.at(-1) || this.failures.at(-1);
    const error=sampleError(last?.reason || "samples");
    error.insufficient=!issues.length;
    if (last?.phase==="poster") error.code="POSTER_PROBE";
    throw error;
  }

  snapshot(action,at,error,search) {
    const status=error ? (error.insufficient ? "insufficient" : "failed") : "passed";
    const reason=error ? probeReason(error,this.phase) : search==="unverified" ? "search" : "";
    return {samplePool:this.pool,sampleTurn:(this.turn+1)%0x80000000,
      probe:{at,action,status,reason,samples:this.samples,reused:this.reused,skipped:this.skipped}};
  }
}
