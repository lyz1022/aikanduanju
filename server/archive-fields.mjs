import { acceptedFields } from './field-values.mjs';
// 只确认分季档案中的说明资料。海报、分集目录、文件名各自使用原有的核验流程。
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { fail } from "./errors.mjs";
import { checkPath } from "./library.mjs";
import { archiveTask, archiveOwner, seasonPlotChange } from "./season-archive.mjs";
import { replaceRegistered } from "./archive-replace.mjs";

const fields = { desc:"简介", tags:"题材", actors:"演员", directors:"导演", score:"评分", year:"年份" };
const expired = () => fail("BAD_INPUT", "资料确认已失效，请重新补齐本季档案");
const changed = () => fail("BUSY", "本季资料已变化，请重新核对后确认");

// 和分季 JSON 使用相同的文本边界，不将上游临时链接或凭据放入确认单。
function text(value, limit) {
  return typeof value === "string"
    ? value.replace(/https?:\/\/\S+|(?:bearer\s+|(?:token|api_key|authorization)\s*[:=]\s*)\S+/gi, "").trim().slice(0,limit)
    : "";
}

function valueOf(field, value) {
  if (field === "desc") return text(value,12000);
  if (field === "year") {
    const year = typeof value === "number" ? String(value) : text(value,16);
    return /^[1-9]\d{3}$/.test(year) ? year : "";
  }
  if (field === "score") {
    const score = typeof value === "string" || typeof value === "number" ? Number(value) : 0;
    return score > 0 && score <= 10 ? score : 0;
  }
  if (!Array.isArray(value)) return [];
  return value.map(v => text(v?.name ?? v,120)).filter(Boolean).slice(0,100);
}

const present = v => Array.isArray(v) ? v.length > 0 : !!v;
function populated(field,v) {
  if (Array.isArray(v)) return v.some(item => populated(field,item?.name ?? item));
  if (typeof v === "string") return !!v.trim() && (field !== "score" || Number(v) !== 0);
  return !!v;
}

function merge(task, detail) {
  const changes = [];
  if (!detail) return { detail, changes };
  if ((detail.source != null && detail.source !== task.source) ||
      (detail.id != null && String(detail.id) !== task.seriesId))
    throw fail("BAD_INPUT", "来源返回的剧目不匹配");
  const local = task.libraryData || {}, result = { ...detail };
  for (const [field,label] of Object.entries(fields)) {
    if(task.editor?.season?.[field]?.locked){result[field]=local[field];continue;}
    const before = valueOf(field,local[field]), after = valueOf(field,detail[field]);
    if (populated(field,local[field])) {
      result[field] = local[field];
      if (present(before) && present(after) && !isDeepStrictEqual(before,after)) changes.push({field,label,before,after});
    } else if (present(after)) result[field] = after;
    else delete result[field];
  }
  if (local.fanart) result.fanart = local.fanart;
  return { detail:result, changes };
}

function snapshot(owners) {
  const task = archiveTask(owners);
  if (!task?.library || task.source === "archive" || owners.some(t => t.recovered || !t.id ||
      t.source !== task.source || t.seriesId !== task.seriesId || t.dir !== task.dir ||
      (t.library && t.library.season !== task.library.season))) throw changed();
  // 一季可有多次补集任务，绑定合并后的资料及每个任务的登记，不能只看最后一个任务。
  const version = createHash("sha256").update(JSON.stringify([
    task.source, task.seriesId, task.dir, task.library.season, task.library.seriesDir, task.library.groupId,
    task.libraryData, task.editor, owners.map(t => [t.id, !!t.mergeOnly, t.archiveRecord?.path, t.archiveRecord?.digest])
  ])).digest("hex");
  return {task,version};
}

export function createArchiveFields({root,locked,write,clock=Date.now}) {
  const plans = new Map();

  function review(uid, owners, changes) {
    if (!changes?.length) return;
    const {task,version} = snapshot(owners);
    // 自动补缺已完成。原有字段如在此期间发生变化，不应为旧差异签发确认单。
    const proposed = Object.fromEntries(changes.map(c => [c.field,c.after]));
    const checked = merge(task,proposed).changes;
    if (!isDeepStrictEqual(checked,changes)) throw changed();
    return remember(uid,task,version,checked);
  }
  async function reviewPlot(uid,owners,description){
    const {task,version}=snapshot(owners);
    if(task.editor?.season?.desc?.locked)return;
    const item=await seasonPlotChange(root,owners,description);
    if(item)return remember(uid,task,version,[item.change],item.file.hash);
  }
  function remember(uid,task,version,checked,nfoHash){
    const now = clock(), expiresAt = now + 120000, token = randomUUID();
    for (const [key,plan] of plans) if (plan.expiresAt <= now) plans.delete(key);
    while (plans.size >= 64) plans.delete(plans.keys().next().value);
    plans.set(token,{uid,source:task.source,id:task.seriesId,version,expiresAt,changes:checked,nfoHash});
    return {token,expiresAt,changes:structuredClone(checked)};
  }

  async function apply(uid, source, id, token, selected, preflight, authority) {
    const plan = plans.get(token);
    if (!plan || plan.uid !== uid || plan.source !== source || plan.id !== id) throw expired();
    plans.delete(token); // 在首个 await 前消费，防止并发重复确认。
    if (clock() >= plan.expiresAt) throw expired();
    if(selected!==undefined){
      if(!Array.isArray(selected)||!selected.length||new Set(selected).size!==selected.length||
         !selected.every(f=>plan.changes.some(c=>c.field===f)))throw expired();
      plan.changes=plan.changes.filter(c=>selected.includes(c.field));
    }
    await preflight?.();
    plan.authority=authority;
    return locked(source,id,ctx=>persist(ctx,plan),{skipClean:true});
  }

  // 已经有值的字段不进入写入计划。来源在服务端查询，调用方只能指定已核验的季档案摘要。
  async function fill(id,expected,publication){
    if(typeof expected!=="string" || !/^[0-9a-f]{64}$/.test(expected))throw changed();
    const data=await publication(id);
    if(!data || data.source!=="hongguo" || data.id!==id)throw fail("UPSTREAM","无法核对红果详情");
    return locked("hongguo",id,async ctx=>{
      const {task,version}=snapshot(ctx.tasks);
      const records=ctx.tasks.filter(t=>t.archiveRecord);
      if(records.length!==1 || records[0].archiveRecord.digest!==expected || task.title!==data.title ||
         task.source!=="hongguo" || task.seriesId!==id)throw changed();
      const changes=[];
      for(const field of ["year","score"]){
        const after=valueOf(field,data[field]);
        if(task.editor?.season?.[field]?.locked||!present(after) || ctx.tasks.some(t=>populated(field,t.libraryData?.[field])))continue;
        changes.push({field,before:field==="year"?"":0,after});
      }
      if(!changes.length)return {ok:true,updated:0,filled:[]};
      const result=await persist(ctx,{version,changes,expiresAt:clock()+120000,fillOnly:true});
      return {...result,filled:changes.map(c=>c.field)};
    },{skipClean:true});
  }

  async function persist({tasks:owners,save},plan){
    const {task,version} = snapshot(owners);
    if (version !== plan.version) throw changed();
    await checkPath(root,task.dir);
    await checkPath(root,task.library.seriesDir);
    if (clock() >= plan.expiresAt) throw expired();
    plan.authority?.();
    if(plan.nfoHash){
      const item=await seasonPlotChange(root,owners,plan.changes[0].after);
      if(!item||item.file.hash!==plan.nfoHash||!isDeepStrictEqual(item.change,plan.changes[0]))throw changed();
      await replaceRegistered(root,[{...item.file,authority:plan.authority}],save,plan.authority);
      return {ok:true,updated:1,message:"已同步分季 NFO 简介"};
    }
    const target = archiveOwner(owners);
    const existed = Object.hasOwn(target,"libraryData"), original = target.libraryData;
    const oldEditor=target.editor, editor=acceptedFields(oldEditor,plan.changes,clock());
    let next, committed = false;
    function restore() {
      if (!committed) return;
      committed = false;
      if (target.libraryData !== next) return;
      if (existed) target.libraryData = original;
      else delete target.libraryData;
      if(oldEditor)target.editor=oldEditor;
    }
    // 只在写入方已经准备好提交索引时才切换内存，避免其他任务保存时带入未提交的资料。
    function commit() {
      if (next || target.libraryData !== original || snapshot(owners).version !== plan.version) throw changed();
      plan.authority?.();
      next = { ...original };
      for (const c of plan.changes) next[c.field] = c.after;
      target.libraryData = next;
      if(editor)target.editor=editor;
      committed = true;
      return restore;
    }
    try {
      // 写入方负责受管 JSON 和索引的提交/恢复；索引保存失败时同步还原内存。
      await write({owners,editor,changes:structuredClone(plan.changes),commit,fillOnly:plan.fillOnly===true,save:(rollback,critical) => save(() => {
        restore();
        rollback?.();
      },critical)});
      if (!committed) throw changed();
    } catch (error) { if(!error.indexUncertain)restore(); throw error; }
    const updated = plan.changes.length;
    return {ok:true, updated, message:"已更新本季 " + updated + " 项资料"};
  }

  return {merge,review,reviewPlot,apply,fill};
}
