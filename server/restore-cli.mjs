// 用法见 docs/2026-12-26-爱看短剧2.4日备与离线恢复.md。不能根据命令行传入任意部署目录。
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {offlineRestore} from './restore-preview.mjs';
import {need} from './backup-files.mjs';

const app=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const pkg=JSON.parse(fs.readFileSync(new URL('./package.json',import.meta.url)));
const version=process.env.APP_VERSION&&process.env.APP_VERSION!=='dev'?process.env.APP_VERSION:pkg.version;
const args=process.argv.slice(2);
const action=args.shift();
const settings={version,dataDir:process.env.DATA_DIR||path.join(app,'data'),backupDir:process.env.AIKAN_BACKUP_DIR};
try{
  const {values:v}=parseArgs({args,options:Object.fromEntries(
    ['point','task','revision','expires','target','transaction','verification'].map(k=>[k,{type:'string'}]))});
  need(settings.backupDir&&['status','rehearse','preview','apply','review','release','rollback'].includes(action),
    '请先配置独立备份挂载，再选择 status、rehearse、preview、apply、review、release 或 rollback');
  const result=await offlineRestore(settings,async tools=>{
    if(action==='status')return tools.status();
    if(action==='preview')return tools.preview(v.point,{taskId:v.task});
    if(action==='rehearse')return tools.rehearse(v.point,v.target);
    if(action==='apply')return tools.confirm({id:v.point,taskId:v.task,revision:v.revision,expires:Number(v.expires)});
    if(action==='review')return tools.review(v.transaction);
    if(action==='release')return tools.release({id:v.transaction,verification:v.verification});
    return tools.rollback(v.transaction);
  });
  console.log(JSON.stringify(result,null,2));
}catch(error){
  // 不输出源目录、详情、账号、令牌、堆栈或脚本中的值。
  console.error(JSON.stringify({ok:false,reason:['PROTECTED','BAD_INPUT','BUSY'].includes(error.code)?
    error.message:'恢复核对未完成，请检查参数、目录和可用空间，保留现有文件'}));
  process.exitCode=1;
}
