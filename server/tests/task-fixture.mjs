// 仅供 A05/A06 测试。合成的长季和历史任务不出进程，服务只监听回环地址。
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createDownloads} from '../downloads.mjs';
import {createServer} from '../http.mjs';

export const episode=(index,status='done')=>({
  epId:'unique-'+index,index,number:index+1,name:'第 '+(index+1)+' 集',status,
  file:(index+1)+'.mp4',bytes:status==='done'?3:0,
  ...(status==='failed'&&{error:'下载失败 https://stream.invalid/?token=private /Users/private/file.mp4'}),
});

export function task(n,episodes,extra={}){
  return {id:'dl-test-'+String(n).padStart(6,'0'),title:'同名剧',source:'hongguo',seriesId:'stable',
    library:{groupId:'verified',season:7,seriesName:'同名剧'},subscription:true,
    status:episodes.some(e=>e.status==='done')?'done':'failed',episodes,merged:{status:'none'},
    createdAt:1000*n,updatedAt:1000*n+100,...extra};
}

export async function fixture(t,tasks,queue=[],hooks={}){
  const dataDir=await fs.mkdtemp(path.join(tmpdir(),'task-events-'));
  let downloads,server;
  t.after(async()=>{
    if(server?.listening)await new Promise(r=>server.close(r));
    await downloads?.shutdown();
    await fs.rm(dataDir,{recursive:true,force:true,maxRetries:3});
  });
  const root=path.join(dataDir,'downloads'),dir=path.join(root,'Season 07'),state=path.join(root,'tasks.json');
  await fs.mkdir(dir,{recursive:true});
  for(const row of tasks){
    row.dir=row.dir?path.join(root,row.dir):dir;
    await fs.mkdir(row.dir,{recursive:true});
    if(row.library)Object.assign(row.library,{root,seriesDir:root});
  }
  await fs.writeFile(state,JSON.stringify({version:1,tasks,queue}));
  const options={dataDir,catalog:{},provider:{},log(){},deferQueueStart:true,...hooks};
  downloads=createDownloads(options);
  await downloads.ready;
  assert.equal(downloads.migrationStatus().frozen,false);
  server=createServer({downloads,provider:options.provider,catalog:options.catalog,sources:{},token:'test',webDir:process.cwd()});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  const http=async (query,status=200)=>{
    const res=await fetch(base+'/api/downloads'+query,{headers:{authorization:'Bearer test'}});
    const body=await res.json();
    assert.equal(res.status,status,body.message||query);
    return body;
  };
  const summary=(params='')=>http('?view=tasks&aggregate=1&adult=0'+params);
  const timeline=(id,status=200,adult=0)=>http('/'+id+'/timeline?adult='+adult,status);
  return {downloads,options,http,summary,timeline,state,dir,base};
}
