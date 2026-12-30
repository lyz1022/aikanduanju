// 黄桃短剧（原黄豆 · 18+）。仅在源工作进程内执行，后续可在此替换 spider 的方法。
if (typeof spider.via !== "function" || typeof spider.officialRoutes !== "function") {
  throw new Error("此版本缺少黄桃短剧（原黄豆 · 18+）需要的内置接口");
}
