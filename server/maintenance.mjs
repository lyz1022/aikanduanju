// 正常服务只负责核验管理员和交接。恢复服务从不接收命令、磁盘路径或登录凭据。
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomBytes,timingSafeEqual} from 'node:crypto';
import {fail} from './errors.mjs';
import {freezeName,maintenanceName} from './restore-lock.mjs';

const pointId=/^point-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const bytesLimit=2*1024*1024;
const hash=value=>createHash('sha256').update(value).digest('hex');
function same(hashHex,value){
  return typeof value==='string' && /^[a-f0-9]{64}$/.test(hashHex) &&
    timingSafeEqual(Buffer.from(hashHex,'hex'),Buffer.from(hash(value),'hex'));
}
function need(value,message='维护凭据或恢复范围不符，请重新准备'){
  if(!value)throw fail('PROTECTED',message);
}
const exists=file=>!!fs.lstatSync(file,{throwIfNoEntry:false});
function syncRoot(root){
  const fd=fs.openSync(root,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);
  try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
}
const validChoices=list=>Array.isArray(list)&&list.every(c=>
  typeof c?.id==='string'&&/^dl-[a-z0-9]+-[a-f0-9]{6}$/.test(c.id)&&
  typeof c.label==='string'&&c.label.length<=150);

const validPointDigest=value=>value===undefined||typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
export function readMaintenance(dataDir,version){
  const file=path.join(dataDir,maintenanceName);
  if(!exists(file))return null;
  function read(){
    need(fs.lstatSync(dataDir).isDirectory());
    const st=fs.lstatSync(file,{bigint:true});
    need(st.isFile()&&st.nlink===1n&&st.size>0&&st.size<=bytesLimit&&(st.mode&0o077n)===0n);
    const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
    try{
      const after=fs.fstatSync(fd,{bigint:true});
      need(st.dev===after.dev&&st.ino===after.ino&&after.nlink===1n&&st.size===after.size);
      return {bytes:fs.readFileSync(fd),st};
    }finally{fs.closeSync(fd);}
  }
  const {bytes,st}=read();
  let control;
  try{control=JSON.parse(bytes);}catch{throw fail('PROTECTED','恢复交接记录异常，已阻止启动');}
  need(control?.version===version&&pointId.test(control.point)&&validChoices(control.choices)&&validPointDigest(control.pointDigest)&&
    /^[a-f0-9]{64}$/.test(control.digest),'恢复版本或交接记录不符，已阻止启动');
  return {
    control:{point:control.point,choices:control.choices,...(control.pointDigest&&{pointDigest:control.pointDigest})},
    authenticate:code=>same(control.digest,code),
    leave(){
      const next=read();
      need(next.st.dev===st.dev&&next.st.ino===st.ino&&next.bytes.equals(bytes)&&
        !exists(path.join(dataDir,freezeName)),'恢复回执尚未放行或交接记录有变，请保留现场');
      fs.unlinkSync(file);
      syncRoot(dataDir);
    }
  };
}

// 只有交接的最后一步落盘。二次核实会话、片库归属和空闲状态后，同一事件循环内独占写入并关闭入口。
export function createMaintenance({dataDir,version,idle,restart,now=Date.now}){
  let prepared,closing=false;
  const file=path.join(dataDir,maintenanceName);
  function available(){
    if(closing||!idle()||exists(file)||exists(path.join(dataDir,freezeName)))
      throw fail('BUSY','仍有播放、下载、备份或资料操作，请在空闲时重试');
  }
  function prepare({point,choices,pointDigest,session,permit}){
    available();
    need(pointId.test(point)&&validChoices(choices)&&validPointDigest(pointDigest)&&session);
    const code=randomBytes(24).toString('base64url'),expires=now()+5*60*1000;
    prepared={point,choices,pointDigest,digest:hash(code),session:hash(session),expires,permit};
    return {code,expires};
  }
  function enter({id,code,session,confirm}){
    const item=prepared;
    need(item&&confirm===true&&item.point===id&&now()<item.expires&&
      same(item.digest,code)&&same(item.session,session));
    need(item.permit(),'片库归属已变化，请重新准备');
    available();
    const {point,digest,choices,pointDigest}=item;
    const bytes=Buffer.from(JSON.stringify({point,digest,choices,version,pointDigest}));
    need(bytes.length<=bytesLimit&&fs.lstatSync(dataDir).isDirectory());
    // 这不是备份中的业务数据。交接中断保留原文件，损坏时禁止正常服务启动。
    const fd=fs.openSync(file,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);
    try{fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    syncRoot(dataDir);
    need(readMaintenance(dataDir,version)?.authenticate(code));
    prepared=null;
    closing=true;
    return {restarting:true};
  }
  return {prepare,enter,available,restart,get closing(){return closing;}};
}
