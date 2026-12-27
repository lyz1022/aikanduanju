// 以 web/icons 内的原图为唯一来源。修改图标后运行 node scripts/sync-ui-icons.mjs --write。
import {readFileSync, writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';

const read = path => readFileSync(new URL('../web/'+path, import.meta.url),'utf8');
export function syncIcons(html) {
  const sprite = read('icons/ui.svg').trim()
    .replace('<svg ', '<svg id="ak-icons" width="0" height="0" aria-hidden="true" focusable="false" style="position:absolute;overflow:hidden;pointer-events:none" ')
    .replaceAll('<symbol id="','<symbol id="ak-i-');
  const logo = read('icons/aikan.svg').trim()
    .replace('<svg ', '<svg class="brand-mark" width="34" height="34" aria-hidden="true" focusable="false" ');
  assert.ok(sprite.includes('id="ak-icons"') && logo.includes('class="brand-mark"'));
  for (const [name,data] of [['inline icons','\n'+sprite+'\n'],['brand icon',logo]]) {
    const start = '<!-- BEGIN '+name+' -->', end = '<!-- END '+name+' -->';
    assert.equal(html.split(start).length,2);
    assert.equal(html.split(end).length,2);
    assert.ok(html.indexOf(start)<html.indexOf(end));
    html = html.slice(0,html.indexOf(start)+start.length)+data+html.slice(html.indexOf(end));
  }
  return html;
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const html = read('index.html'), result = syncIcons(html);
  if (process.argv[2]==='--write') writeFileSync(new URL('../web/index.html',import.meta.url),result);
  else assert.ok(result===html,'页面图标需要同步，请执行 node scripts/sync-ui-icons.mjs --write');
}
