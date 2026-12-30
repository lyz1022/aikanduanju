// 百度好看短剧。仅在源工作进程内执行，后续可在此替换 spider 的方法。
if (typeof spider.availability !== "function") {
  throw new Error("此版本缺少百度好看短剧需要的内置接口");
}
