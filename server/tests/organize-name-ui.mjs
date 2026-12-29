// node server/tests/organize-name-ui.mjs [--webkit]。静态页面来自本机，所有接口均为合成响应。
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
const {chromium,webkit}=createRequire(import.meta.url)('playwright-core');
const engine=process.argv.includes('--webkit')?webkit:chromium;
const base='http://127.0.0.1:18968',web=fileURLToPath(new URL('../../web/',import.meta.url));
const source='hongguo',name='有五个姐姐的我',title=name+'第三季',id='810003',nextId='820003';
const episode={number:1,id:'e1',name:'第1集'};
const group=(groupId,seriesName,season,sourceId=source)=>({
  source:sourceId,id:'dl-'+groupId+'-'+season,seriesId:groupId+'-'+season,
  library:{seriesName,groupId,season}
});
const task={...group('current-series',name,3),seriesId:id,title,status:'done'};
const shelf={source,seriesId:id,taskId:task.id,title,seriesName:name,groupId:task.library.groupId,season:3,
  ready:1,total:1,bytes:12,updatedAt:1,tags:[],episodes:[{...episode,bytes:12,status:'ready',file:'/api/video'}]};
const detail={source,id:nextId,title,builtin:true,finished:false,totalEpisodes:1,episodes:[episode],
  lines:[{name:'合成线路',flag:'sample',episodes:[episode]}],library:{seriesName:'《有五個姐姐的我》第三季',season:3}};
const other=Array.from({length:180},(_,i)=>group('series-'+i,'样本记录'+i,1));
const detached=group('detached',name,3);
detached.library.detached=true;
const groups=[...other,detached,group('same-used',name,3,'hema'),group('close','有五个姐姐的她',1),
  group('extended',name+'外传',1),group('exact',name,2),group('exact',name,1)];
const expected=['current','split','join:exact','join:same-used','join:extended','join:close',
  ...other.map(t=>'join:'+t.library.groupId)];
const choice={seriesName:name,groupId:'exact',season:3,split:false};
const browser=await engine.launch(engine===chromium?{channel:'chrome'}:{});
try{
  for(const width of [320,390,1280]){
    const p=await browser.newPage({viewport:{width,height:840},isMobile:width<600,hasTouch:width<600,serviceWorkers:'block'});
    p.setDefaultTimeout(6000);
    const writes=[],errors=[],dialogs=[];
    let online=false,accept=false;
    const received=Promise.withResolvers(),reply=Promise.withResolvers();
    p.on('pageerror',e=>errors.push(e.message));
    p.on('dialog',async d=>{
      dialogs.push([d.type(),d.message()]);
      if(accept)await d.accept();else await d.dismiss();
    });
    await p.route('**/*',async r=>{
      const req=r.request(),{origin,pathname,searchParams:q}=new URL(req.url());
      if(origin!==base){errors.push('外部请求 '+origin);return r.abort();}
      if(pathname.startsWith('/api/')||pathname==='/health'){
        const send=json=>r.fulfill({json});
        if(req.method()==='POST'&&(pathname==='/api/downloads'||pathname.startsWith('/api/downloads/')&&pathname.endsWith('/organize'))){
          writes.push({pathname,body:req.postDataJSON()});
          if(pathname==='/api/downloads')return send({reused:true,status:'done'});
          received.resolve();
          await reply.promise;
          return send({ok:true,retained:1,message:'部分原路径需人工核对，已保留文件'});
        }
        const compact=q.get('view')==='shelf'||pathname==='/api/offline/shelf';
        const items=compact?[{...shelf,episodes:[['e1',1,'第1集']],cleaned:[]}]:[shelf];
        const local={items,canManage:true,shelf:compact,settings:{},storage:{}};
        return send({
          '/health':{ok:true,managementEnabled:true,tokenRequired:false},
          '/api/sources':{active:source,sources:[{id:source,name:'红果',builtin:true},{id:'hema',name:'河马',builtin:true}]},
          '/api/offline':local,'/api/offline/shelf':local,
          '/api/subscriptions':{items:[],writable:true,scope:'site'},
          '/api/detail':detail,'/api/downloads/local':{source,id:nextId,items:[],active:false},
          '/api/downloads/settings':{library:{merge:false,keepEpisodes:true}},
          ['/api/downloads/'+task.id]:task,
          '/api/downloads':{tasks:q.get('view')==='groups'?(online?groups:[task,...groups]):[]}
        }[pathname]||{ok:true,items:[],classes:[]});
      }
      const file=web+(pathname==='/'?'index.html':pathname.slice(1));
      return existsSync(file)?r.fulfill({path:file}):r.abort();
    });
    const button=name=>p.getByRole('button',{name,exact:true});
    const modal=p.locator('#organizeModal'),target=p.locator('#organizeTarget'),ok=p.locator('#btnOrganizeOk');
    const cancel=p.locator('#btnOrganizeCancel'),season=p.locator('#organizeSeason'),label=p.locator('#organizeName');
    const showLocal=async()=>{
      await button('文件管理').click();
      await button('整理').click();
      await modal.waitFor();
    };
    const layout=async()=>{
      assert(await p.locator('#organizeForm').evaluate(form=>{
        const rect=form.getBoundingClientRect();
        return form.scrollWidth<=form.clientWidth+1&&rect.left>=-1&&rect.right<=innerWidth+1;
      }),'整理表单不应横向溢出');
    };
    const inspect=async()=>{
      await modal.waitFor();
      assert.equal(await target.inputValue(),'current');
      assert.equal(await season.inputValue(),'3');
      assert.equal(await label.inputValue(),online?detail.library.seriesName:name);
      const options=await target.locator('option').evaluateAll(rows=>rows.map(r=>[r.value,r.label]));
      // 校验全部候选的顺序、合并同系列多季及过滤已解绑和当前组。
      assert.deepEqual(options.map(([key])=>key),expected);
      assert.equal(options[0][1],online?'默认归档':'调整本季归档');
      assert.equal(options[1][1],online?'单独存放':'拆为独立系列');
      assert.match(options[2][1],/有五个姐姐的我.*红果/);
      assert.match(options[3][1],/有五个姐姐的我.*河马/);
      assert.equal(await ok.textContent(),online?'确认归属':'移动并归档');
      await layout();
      await p.setViewportSize({width:width<600?820:390,height:840});
      await layout();
      await p.setViewportSize({width,height:840});
      assert.equal(await target.inputValue(),'current');
      await target.selectOption('join:same-used');
      await ok.click();
      assert.match(await p.locator('#organizeMsg').innerText(),/季号已被占用/);
      await target.selectOption('join:exact');
      assert.equal(await label.inputValue(),name);
      assert(await label.evaluate(el=>el.readOnly));
      assert.match(await p.locator('#organizeHint').innerText(),/已有第 1、2 季/);
      assert.equal(await season.inputValue(),'3');
      assert.equal(writes.length,online?1:0);
      assert.equal(dialogs.length,online?2:0);
    };
    await p.goto(base+'/#offline');
    await p.locator('.of-grid article .of-name').first().click();
    await showLocal();
    await inspect();
    await cancel.click();
    await modal.waitFor({state:'hidden'});
    assert.deepEqual(writes,[]);
    await showLocal();
    assert.equal(await target.inputValue(),'current');
    await target.selectOption('join:exact');
    await ok.click();
    assert.deepEqual(dialogs,[['confirm','将《'+title+'》本季已下载的文件移至「'+name+' · 第 3 季」？']]);
    assert.deepEqual(writes,[]);
    assert.equal(await target.inputValue(),'join:exact');
    accept=true;
    const endpoint='/api/downloads/'+task.id+'/organize';
    await Promise.all([p.waitForRequest(req=>req.url()===base+endpoint),ok.click()]);
    await received.promise;
    assert(await ok.isDisabled()&&await cancel.isDisabled());
    assert.equal(dialogs.length,2);
    assert.deepEqual(writes,[{pathname:endpoint,body:choice}]);
    reply.resolve();
    await modal.waitFor({state:'hidden'});
    await p.getByText('部分原路径需人工核对，已保留文件',{exact:true}).waitFor();

    online=true;
    await p.goto(base+'/?source='+source+'&id='+nextId);
    await p.click('#dDownload');
    await p.click('#btnDlOrganize');
    await inspect();
    await cancel.click();
    await p.click('#btnDlOrganize');
    assert.equal(await target.inputValue(),'current');
    await target.selectOption('join:exact');
    await ok.click();
    await p.locator('#downloadModal').waitFor();
    assert.equal(await p.locator('#dlSeriesLabel').innerText(),name+' · 第 3 季');
    assert.match(await p.locator('#dlSeriesHint').innerText(),/已手动指定/);
    await p.click('#btnDlOrganize');
    assert.equal(await target.inputValue(),'join:exact');
    await target.selectOption('split');
    await cancel.click();
    assert.equal(writes.length,1,'确认归属仅更新下载计划');
    await p.click('#btnDlOk');
    await p.locator('#downloadModal').waitFor({state:'hidden'});
    assert.equal(writes.length,2);
    assert.equal(writes[1].pathname,'/api/downloads');
    assert.equal(writes[1].body.id,nextId);
    assert.equal(writes[1].body.source,source);
    assert.deepEqual(writes[1].body.library,choice);
    assert.equal(dialogs.length,2);
    assert.deepEqual(errors,[]);
    await p.close();
    console.log('PASS',engine.name(),width,'本地文件管理与下载前归属，184 个系列，同名可用季优先、近名紧跟、隐藏解绑项、宽度切换不提交、取消与确认、保留提示');
  }
}finally{await browser.close();}
