// 停服后的独立 HTTP 入口。整段会话持有原离线工具的互斥锁，不启动应用、播放或调度。
import http from 'node:http';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {need, read} from './backup-files.mjs';
import {freezeName} from './restore-lock.mjs';
import {categories,validSelection} from './restore-selection.mjs';
import {offlineRestore} from './restore-preview.mjs';

const pages=new Map([
  ['/',['maintenance.html','text/html']],['/maintenance',['maintenance.html','text/html']],
  ['/maintenance.css',['maintenance.css','text/css']],['/maintenance.js',['maintenance.js','text/javascript']]
]);
const endpoint=/^\/api\/maintenance\/(status|progress|preview|apply|review|rollback|release|exit)$/;
const pointId=/^point-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const txId=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const keys={status:[],progress:['job'],preview:['taskId','scope','items'],apply:['taskId','scope','items','revision','expires','confirm'],
  review:['id'],rollback:['id','confirm'],release:['id','verification','confirm'],exit:['confirm']};
class RequestError extends Error {
  constructor(status,message){super(message);this.status=status;}
}
function check(ok,status=400,message='请检查操作和确认信息'){
  if(!ok)throw new RequestError(status,message);
}
function send(res,status,body,type='application/json'){
  if(res.destroyed||res.writableEnded)return;
  res.writeHead(status,{
    'Content-Type':type+'; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
    'X-Frame-Options':'DENY','Cross-Origin-Resource-Policy':'same-origin','Referrer-Policy':'same-origin',
    'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    Connection:'close'
  });
  res.end(Buffer.isBuffer(body)?body:JSON.stringify(body));
}
async function input(req,action,authenticate){
  const {origin,host}=req.headers,code=req.headers['x-recovery-code'];
  check(code&&code.length<=256&&req.headersDistinct['x-recovery-code'].length===1,401,'请输入有效的维护凭据');
  // 允许同一 Host 的 HTTPS 反代，不从 X-Forwarded-* 推导被允许的来源。
  let from;
  try{from=new URL(origin);}catch{}
  check(host&&req.headersDistinct.host.length===1&&from&&from.origin===origin&&
    ['http:','https:'].includes(from.protocol)&&from.host===host.toLowerCase()&&
    (!req.headers['sec-fetch-site']||req.headers['sec-fetch-site']==='same-origin'),403,'请在本站维护页面操作');
  check((req.headers['content-type']||'').split(';')[0].trim().toLowerCase()==='application/json',415,'请提交 JSON');
  check(await authenticate(code)===true,401,'维护凭据无效');
  check(!req.headers['content-encoding']&&Number(req.headers['content-length']||0)<=2048,413,'请求内容过大');
  let size=0;
  const chunks=[];
  for await(const chunk of req.iterator({destroyOnReturn:false})){
    size+=chunk.length;
    check(size<=2048,413,'请求内容过大');
    chunks.push(chunk);
  }
  let body;
  try{body=JSON.parse(Buffer.concat(chunks).toString());}catch{throw new RequestError(400,'请求格式不正确');}
  check(body&&typeof body==='object'&&!Array.isArray(body)&&Object.keys(body).every(k=>keys[action].includes(k)));
  if(keys[action].includes('confirm'))check(body.confirm===true);
  return body;
}

function operations(tools,settings,control,leave){
  const {point}=control,choices=control.choices.map(({id,label})=>({id,label}));
  const allowed=new Set(choices.map(c=>c.id));
  const root=path.resolve(settings.dataDir);
  let plan,review,leaving=false;
  async function status(){
    const current=await tools.status();
    if(!current.frozen){
      const source=current.points.find(p=>p.id===point);
      return {point,choices,categories,frozen:false,...(source&&{at:source.at})};
    }
    // 离线 status 只有整库/逐季标记。另核对凭据中的任务身份，避免操作非本次授权的分季。
    const {id,phase,checkpoint,scope}=current;
    need(current.point===point&&txId.test(id)&&pointId.test(checkpoint)&&
      ['prepared','applied','rolling-back','reverted'].includes(phase),'恢复回执与所选恢复点不符，已保护现场');
    const receipt=JSON.parse((await read(root,path.join(root,freezeName),{privateOnly:true,max:64*1024*1024})).bytes);
    need(receipt.point===point&&receipt.id===id&&receipt.phase===phase&&receipt.checkpoint===checkpoint&&
      (!control.pointDigest||receipt.digest===control.pointDigest)&&receipt.scope===scope&&(
        scope==='library'&&receipt.taskId===undefined&&receipt.items===undefined||
        scope==='season'&&allowed.has(receipt.taskId)&&receipt.items===undefined||
        scope==='custom'&&receipt.taskId===undefined&&validSelection(receipt.items)),
      '恢复回执超出本次授权范围，已保护现场');
    return {point,choices,categories,frozen:true,id,phase,checkpoint,scope,...(scope==='season'&&{taskId:receipt.taskId}),
      ...(scope==='custom'&&{items:receipt.items})};
  }
  return async function run(action,body){
    if(action==='status')return status();
    check(!leaving||action==='exit',409,'已放行，请重试退出维护');
    if(action==='preview'||action==='apply'){
      const {taskId,scope,items}=body;
      const custom=scope==='custom';
      check(custom?taskId===undefined&&validSelection(items):scope===undefined&&items===undefined);
      const selection=custom?{scope,items:[...items].sort()}:{taskId};
      check(taskId===undefined||allowed.has(taskId),403,'请选择有权恢复的分季');
      if(action==='preview'){
        plan=undefined;
        const preview=await tools.preview(point,{...selection,pointDigest:control.pointDigest});
        if(!preview.blocked)plan={id:point,...selection,pointDigest:control.pointDigest,revision:preview.revision,expires:preview.expires};
        return preview;
      }
      check(plan&&plan.taskId===taskId&&plan.scope===scope&&JSON.stringify(plan.items)===JSON.stringify(selection.items)&&
          body.revision===plan.revision&&body.expires===plan.expires,
        409,'请重新预览并确认本次范围');
      const saved=plan;
      plan=undefined;
      await tools.confirm(saved);
      return status();
    }
    const current=await status();
    if(action==='exit'){
      check(!current.frozen,403,'仍有冻结事务，请先复核放行或退回');
    }else{
      check(current.frozen&&body.id===current.id,403,'请核对当前冻结事务');
      if(action==='review'){
        review=undefined;
        review=await tools.review(current.id);
        return review;
      }
      if(action==='rollback'){
        review=undefined;
        await tools.rollback(current.id);
        return status();
      }
      check(action==='release'&&review&&review.id===current.id&&review.phase===current.phase&&
        review.verification===body.verification,409,'请重新复核当前事务后再放行');
      const verified=review;
      review=undefined;
      await tools.release(verified);
    }
    leaving=true;
    await leave();
    return {restarting:true};
  };
}

export async function startMaintenance({settings,webDir,host,port,control,authenticate,leave,onListen}){
  need((control?.pointDigest===undefined||/^[a-f0-9]{64}$/.test(control.pointDigest))&&typeof control?.point==='string'&&pointId.test(control.point)&&Array.isArray(control.choices)&&
    control.choices.every(c=>typeof c?.id==='string'&&/^dl-[a-z0-9]+-[a-f0-9]{6}$/.test(c.id)&&typeof c.label==='string'));
  const web=path.resolve(webDir);
  await offlineRestore(settings,async tools=>{
    const run=operations(tools,settings,control,leave);
    // 只保留最近一项的结果。重连只读进度，绝不重发 apply 等写操作。
    let active,latest,closing=false;
    function progress(res,job){
      check(latest&&job===latest.id,409,'本次操作已结束，请重新检查状态');
      if(latest.error)throw latest.error;
      if(!latest.result)return send(res,202,{job});
      send(res,200,latest.result);
    }
    async function route(req,res){
      if(req.method==='GET'){
        if(req.url==='/health')return send(res,200,{ok:true,maintenance:true});
        const page=pages.get(req.url);
        check(page,404,'维护期间仅开放恢复页面');
        const [file,type]=page;
        return send(res,200,(await read(web,path.join(web,file),{max:1024*1024})).bytes,type);
      }
      const action=req.method==='POST'&&endpoint.exec(req.url)?.[1];
      check(action,404,'维护期间仅开放恢复操作');
      const body=await input(req,action,authenticate);
      if(action==='progress')return progress(res,body.job);
      const background=req.headers.prefer==='respond-async';
      if(background&&action==='status'&&active&&latest)return send(res,202,{waiting:true});
      check(!closing&&!active,409,'已有操作进行中，请稍后重试');
      if(res.destroyed)return;
      if(action!=='status')latest=undefined;
      if(background&&['preview','apply','review','rollback'].includes(action)){
        const job=latest={id:randomUUID()};
        active=run(action,body).then(result=>{job.result=result;},error=>{job.error=error;})
          .finally(()=>{active=undefined;});
        return send(res,202,{job:job.id});
      }
      active=run(action,body);
      try{
        const result=await active;
        if(result.restarting){
          closing=true;
          server.close();
        }
        send(res,200,result);
      }finally{active=undefined;}
    }
    const server=http.createServer({requestTimeout:15000,headersTimeout:10000},(req,res)=>{
      route(req,res).catch(error=>{
        if(error instanceof RequestError)return send(res,error.status,{error:error.message});
        if(error?.code==='PROTECTED')return send(res,403,{error:error.message});
        send(res,500,{error:'恢复核验未完成，请保留现场并检查备份和挂载'});
      });
    });
    try{
      await new Promise((resolve,reject)=>{
        server.once('error',reject);
        server.once('close',resolve);
        server.listen(port,host,()=>{try{onListen?.(server);}catch(error){reject(error);}});
      });
      need(closing,'维护服务意外停止，保留维护状态');
    }finally{
      closing=true;
      if(server.listening)await new Promise(resolve=>server.close(resolve));
      // 所有连接意外中断时仍等写入结束，锁只由 offlineRestore 释放。
      await active?.catch(()=>{});
    }
  });
}
