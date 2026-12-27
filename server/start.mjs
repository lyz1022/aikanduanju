// 定制版只加载当前安装的应用。即使数据卷中留有旧 OTA 的待应用包、
// 回滚标记或 runtime，也不执行、不修改这些文件。独立源更新由 SourceManager 负责。
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {readFileSync} from 'node:fs';
import {readMaintenance} from './maintenance.mjs';
try {
  const root=fileURLToPath(new URL('../',import.meta.url));
  const dataDir=process.env.DATA_DIR||path.join(root,'data');
  const version=process.env.APP_VERSION&&process.env.APP_VERSION!=='dev'?process.env.APP_VERSION:
    JSON.parse(readFileSync(new URL('./package.json',import.meta.url),'utf8')).version;
  const maintenance=readMaintenance(dataDir,version);
  if(maintenance){
    // 不进入 index.mjs，不打开正常账号和后台调度。成功放行后由 Docker 重启原入口。
    const {startMaintenance}=await import('./maintenance-server.mjs');
    await startMaintenance({settings:{version,dataDir,backupDir:process.env.AIKAN_BACKUP_DIR},
      webDir:path.join(root,'web'),host:process.env.HOST||'0.0.0.0',port:Number(process.env.PORT||8787),
      ...maintenance});
  }else await import("./index.mjs");
} catch (error) {
  console.error(JSON.stringify({
    event: "start_failed",
    message: String((error && error.message) || error),
    stack: String((error && error.stack) || "").slice(0, 2000),
  }));
  process.exit(1);
}
