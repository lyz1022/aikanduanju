// 在仓库根目录运行 node server/tests/compose-generator-ui.mjs [--webkit]。
// 只读取本地页面，用 docker compose config 验证下载内容，不拉取或启动容器。
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {chromium, webkit} from 'playwright-core';

const engine = process.argv.includes('--webkit') ? webkit : chromium;
const browser = await engine.launch(engine === chromium ? {channel:'chrome'} : {});
let page;
const errors = [];

const url = new URL('../../docs/index.html', import.meta.url);
const fill = (id,value) => page.fill('#'+id,value);
const select = (id,value) => page.selectOption('#'+id,value);

async function download() {
  const [file] = await Promise.all([page.waitForEvent('download'),page.click('#download')]);
  assert.equal(file.suggestedFilename(), 'compose.yaml');
  const yaml = await readFile(await file.path(),'utf8');
  assert.equal(yaml,await page.textContent('#code'));
  return yaml;
}

try {
  for (const [route, fixed] of [['registry','compose.yaml'],['build','compose-online.yaml'],['manual'],['terminal']]) {
    // 各种安装方式单独开页，避免连续下载触发浏览器的多文件下载限制。
    page = await browser.newPage({acceptDownloads:true});
    page.on('pageerror', err => errors.push(err));
    await page.goto(url.href);
    if (route !== 'registry') {
      if (await page.isHidden('#other-routes')) await page.click('#route-toggle');
      await page.click('[data-route="'+route+'"]');
    }
    if (fixed) assert.equal(await download(),await readFile(new URL(fixed,url),'utf8'));
    await page.click('#lan');
    assert.ok(await page.isDisabled('#download'));
    await fill('host','10.0.0.88');
    await page.click('#advanced summary');
    await fill('cores','1.5');
    for (const [gpu,driver] of [['cpu',null],['auto',null],['intel','iHD'],['amd','radeonsi']]) {
      await select('gpu',gpu);
      assert.equal(await page.isVisible('#device'),gpu !== 'cpu');
      if (gpu !== 'cpu') {
        await fill('gid','');
        assert.equal(await page.isDisabled('#download'), Boolean(driver));
        await fill('gid','bad');
        assert.ok(await page.isDisabled('#download'));
        await fill('gid','107');
      }
      for (const mode of gpu === 'cpu' ? [null] : ['auto','off']) {
        if (mode) await select('decode',mode);
        const input = await download();
        const {services:{aikanduanju:svc}} = JSON.parse(execFileSync('docker',
          ['compose','-p','aikantest','-f','-','config','--format','json'],{input,encoding:'utf8'}));
        assert.equal(Number(svc.cpus),1.5);
        assert.equal(svc.ports[0].host_ip,'10.0.0.88');
        assert.ok(!svc.privileged);
        if (gpu !== 'cpu') {
          assert.equal(svc.environment.LIBVA_DRIVER_NAME,driver ?? undefined);
          assert.equal(svc.environment.TRANSCODE_ENCODER,driver ? 'vaapi' : 'auto');
          assert.equal(svc.environment.TRANSCODE_HEVC_HWACCEL,driver && mode === 'auto' ? 'vaapi' : mode);
          assert.deepEqual(svc.group_add,['107']);
          assert.equal(svc.devices.length,1);
          assert.equal(svc.devices[0].source,'/dev/dri/renderD128');
          assert.equal(svc.devices[0].target,'/dev/dri/renderD128');
        } else {
          assert.equal(svc.environment.LIBVA_DRIVER_NAME,undefined);
          assert.equal(svc.devices,undefined);
          assert.equal(svc.group_add,undefined);
        }
      }
    }
    if (route === 'registry') {
      await fill('tag','2.6.2');
      assert.ok(await page.isDisabled('#download'));
      await fill('tag','2.6.4');
      assert.ok(await page.isEnabled('#download'));
    }
    await page.click('#restore');
    assert.equal(await page.inputValue('#gpu'),'auto');
    const defaults=await page.textContent('#code');
    assert.match(defaults,/TRANSCODE_ENCODER: "auto"/);
    assert.match(defaults,/TRANSCODE_HEVC_HWACCEL: "auto"/);
    assert.doesNotMatch(defaults,/^ +(?:group_add|devices|LIBVA_DRIVER_NAME):/m);
    if (route === 'terminal') {
      await page.click('#view-command');
      const script=await page.textContent('#code');
      assert.ok(script.includes("stat -c '%g' /dev/dri/renderD128"));
      assert.doesNotMatch(script,/@(?:GPU|YAML|ADDRESS)@/);
      execFileSync('sh',['-n'],{input:script});
    }
    if (route !== 'terminal') await page.close();
    console.log(engine.name(),route,'CPU + auto + Intel/AMD HEVC on/off passed');
  }
  await page.goto(url.href+'?mode=nas');
  assert.ok(await page.isChecked('#lan'));
  await fill('host','10.0.0.88');
  await page.click('#advanced summary');
  await select('gpu','amd');
  await fill('gid','107');
  for (const width of [360,390,768,1366]) {
    await page.setViewportSize({width,height:850});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth), 'overflow at '+width);
  }
  assert.deepEqual(errors,[]);
} finally {
  await browser.close();
}
