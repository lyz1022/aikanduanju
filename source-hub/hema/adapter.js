// 河马剧场。仅在源工作进程内执行，后续可在此替换 spider 的方法。
if (typeof spider.category !== "function" || typeof spider.detail !== "function") {
  throw new Error("此版本缺少河马剧场需要的内置接口");
}
