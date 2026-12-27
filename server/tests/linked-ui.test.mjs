import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const script = readFileSync(new URL("../../web/app.js", import.meta.url), "utf8");
const page = readFileSync(new URL("../../web/index.html", import.meta.url), "utf8");
const start = script.indexOf("var linkedEditor =");
const editor = script.slice(start, script.indexOf("function updateDownloadBtn()", start));
const endpoint = "/api/downloads/linked-media";
const item = { number: 3, url: "https://media.example.org/03.mp4" };

function fixture() {
  const nodes = new Map();
  const $ = id => {
    if (!nodes.has(id)) {
      assert.ok(page.includes('id="' + id + '"'));
      const classes = new Set();
      nodes.set(id, { value: "", focus() {}, classList: {
        add: key => classes.add(key), remove: key => classes.delete(key),
        toggle: (key, show) => show ? classes.add(key) : classes.delete(key),
        contains: key => classes.has(key)
      } });
    }
    return nodes.get(id);
  };
  const calls = [], refresh = [];
  const ctx = {
    $, URL, calls, refresh, window: { confirm: () => false }, toast() {},
    state: { detail: { id: "42", title: "示例", canLinkMedia: true }, viewSource: "heitao" },
    openDetail: (id, source) => refresh.push([id, source]),
    api: async () => ({ episodes: [item] }),
    postJson: async (path, body) => {
      calls.push([path, JSON.parse(JSON.stringify(body))]);
      return { ok: true, count: body.episodes.length };
    }
  };
  vm.runInNewContext(editor, ctx);
  return ctx;
}

test("片单输入保留稀疏集号，校验行数、重复、敏感参数和本地地址", () => {
  const { parseLinkedEpisodes: parse } = fixture();
  const valid = "3 " + item.url;
  const list = parse("  " + valid + "\r\n\n  9\thttps://media.example.org/show.m3u8");
  assert.equal(list[0].number, 3);
  assert.equal(list[1].number, 9);
  assert.throws(() => parse(valid + "\n" + valid), /重复/);
  assert.throws(() => parse(""), /至少/);
  const lines = Array.from({ length: 501 }, (_, i) => (i + 1) + " " + item.url);
  assert.equal(parse(lines.slice(0, 500).join("\n")).length, 500);
  assert.equal(parse(lines.join("\n")).length, 501);
  for (const invalid of ["0 " + item.url, "1 http://example.org/v.mp4", "1 https://example.org/list.js",
    valid + "?", valid + "?auth=example", valid + "#x", "3 https://test@example.org/v.mp4",
    "3 https://example.org:8080/v.mp4", "3 https://example.org:443/v.mp4",
    "3 https://127.0.0.1/a.mp4", "3 https://[::1]/a.mp4", "3 https://10.0.0.1/a.mp4", "3 https://nas.local/a.mp4"]) {
    assert.throws(() => parse(invalid), /第 1 行/);
  }
});

test("片单 GET 回填、POST 提交、刷新详情及防止重复提交", async () => {
  const ui = fixture();
  ui.api = async (url, args) => {
    assert.equal(url, endpoint);
    assert.equal(args.source, "heitao");
    assert.equal(args.id, "42");
    return { episodes: [item] };
  };
  await ui.openLinkedEditor();
  assert.equal(ui.$("linkedInput").value, "3 " + item.url);
  const saving = ui.saveLinkedEditor(false);
  ui.saveLinkedEditor(false);
  await saving;
  assert.deepEqual(ui.calls, [[endpoint, { source: "heitao", id: "42", episodes: [item] }]]);
  assert.deepEqual(ui.refresh, [["42", "heitao"]]);
  assert.equal(ui.$("linkedInput").value, "");
});

test("片单只有点击解绑并确认才发送空数组", async () => {
  const ui = fixture();
  await ui.openLinkedEditor();
  ui.$("linkedInput").value = "";
  ui.saveLinkedEditor(false);
  ui.saveLinkedEditor(true);
  assert.equal(ui.calls.length, 0);
  ui.window.confirm = msg => { assert.match(msg, /保留/); return true; };
  await ui.saveLinkedEditor(true);
  assert.deepEqual(ui.calls[0][1].episodes, []);
});

test("片单读取和保存失败可见，切换剧目或重开后丢弃旧响应", async () => {
  const ui = fixture();
  ui.api = async () => { throw new Error("读取异常"); };
  await ui.openLinkedEditor();
  assert.equal(ui.$("linkedMessage").textContent, "读取异常");
  assert.equal(ui.$("linkedSave").disabled, true);
  ui.closeLinkedEditor();
  const slow = Promise.withResolvers();
  ui.api = () => slow.promise;
  const old = ui.openLinkedEditor();
  ui.closeLinkedEditor();
  ui.api = async () => ({ episodes: [] });
  await ui.openLinkedEditor();
  slow.resolve({ episodes: [item] });
  await old;
  assert.equal(ui.$("linkedInput").value, "");
  ui.$("linkedInput").value = "3 " + item.url;
  ui.postJson = async () => { throw new Error("保存异常"); };
  await ui.saveLinkedEditor(false);
  assert.equal(ui.$("linkedMessage").textContent, "保存异常");
  assert.equal(ui.$("linkedSave").disabled, false);
  assert.equal(ui.$("linkedInput").value, "3 " + item.url);
  const late = Promise.withResolvers();
  ui.postJson = () => late.promise;
  const saving = ui.saveLinkedEditor(false);
  ui.state.detail = { ...ui.state.detail, id: "other" };
  late.resolve({ ok: true, count: 1 });
  await saving;
  assert.deepEqual(ui.refresh, []);
});
