// 运维在独立备份挂载创建 review-版本 目录时才生效。只有将它重命名为
// accepted-版本 后才启动轮询。未启用此流程的普通安装不依赖备份盘。
import fs from 'node:fs';
import path from 'node:path';

const checks=new Set(['accounts','auth/me','tv/accounts','backups','metrics','subscriptions','sources','downloads',
  'downloads/settings','downloads/archive-migration/status','poster-cache','offline','offline/calendar','inbox']);
export function releaseHold(backupDir,version){
  const base=backupDir&&/^\d+\.\d+\.\d+$/.test(version)?path.resolve(backupDir):null;
  const flag=name=>base&&fs.lstatSync(path.join(base,name+'-'+version),{throwIfNoEntry:false});
  let held=!!flag('review'),timer,run;
  function stop(){clearInterval(timer);run=null;}
  function check(){
    if(!run)return;
    if(held){
      try{
        if(flag('review')||!flag('accepted')?.isDirectory())return;
      }catch{return;}
    }
    const start=run;
    stop();held=false;start();
  }
  return {
    get held(){return held;},
    allows(method,p){
      if(!held||!p.startsWith('/api/'))return true;
      // 保留管理员手动日备入口。由原路由核实身份，普通账号无权发起。
      if(method==='POST')return p==='/api/auth/login'||p==='/api/auth/logout'||p==='/api/backups/run';
      return method==='GET'&&checks.has(p.slice(5));
    },
    start(callback){
      run=callback;
      if(held){timer=setInterval(check,2000);timer.unref();}
      else check();
    },check,stop
  };
}
