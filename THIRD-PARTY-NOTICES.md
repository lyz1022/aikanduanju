# 第三方组件与来源声明

爱看短剧 Docker 版在 [kid941005/hongguo-web v0.19.2](https://github.com/kid941005/hongguo-web/tree/76b8ad490e10f403fb8ab2ec6fa9d97508bfa2e2) 基础上开发，沿用 [GPL-3.0-only](LICENSE)。感谢原作者和各组件贡献者。各第三方组件保留各自的许可和署名。

2026 年 12 月 20 日至 30 日的主要改动涉及网页与播放器、来源适配、分季档案、下载和订阅、家庭账号与权限、站内消息、备份恢复和 Docker 部署。详见 [版本记录](CHANGELOG.md)。

## 服务端

- [hongguo.cjs 与适配补丁](server/vendor/) 派生自 [woshishiq1/drpys](https://github.com/woshishiq1/drpys/tree/22261adfa31435e3b3ef5a730b8a2a75bcaf1715) 的 `spider/js/红果果[短].js`。保留 [来源及修改说明](server/vendor/NOTICE.md)、[GPL 许可](server/vendor/LICENSE.drpys) 和[上游模板的 MIT 许可](server/vendor/LICENSE.template-tv)。
- [签名模块说明](server/sign/NOTICE.md)记录了 fqapp、N3urda/hongguoTV、drpys 和 jackotom/hongguo-drama 的来源与适配，按上游声明保留 GPL-3.0-only。
- [SDK 模块](server/sdk-playback/NOTICE.md)沿用 [jackotom/hongguo-drama 8.1](https://github.com/jackotom/hongguo-drama/tree/b20413b/scripts/sdk-playback/) 的子集与原有 [SOURCE.md](server/sdk-playback/SOURCE.md)。其中提到的上游发行物与平台是来源记录。此仓库分发 Docker 构建所需的源码。
- [上游声明](https://github.com/kid941005/hongguo-web/blob/76b8ad490e10f403fb8ab2ec6fa9d97508bfa2e2/THIRD-PARTY-NOTICES.md)将所附 `phone_account/vendor/TTEncrypt.py` 标为 MIT。此文件与上游基线一致，未附原始版权行，原作者署名尚待核实。
- 感谢糖葫芦（THLRedGuo / CatPaw）的 JS 源格式和适配代码贡献者。各脚本保留原有作者信息。历史来源的文本样本仅用于回归测试。
- 构建所需的 Node.js 和 Python 依赖分别见 [pnpm 锁文件](server/pnpm-lock.yaml)与 [Python 依赖清单](server/requirements.txt)。基础镜像、FFmpeg、Chromium 等软件由 [Dockerfile](Dockerfile) 在构建期间安装，各自的许可随相应软件包提供。

## 网页

- [hls.js 1.5.20](https://github.com/video-dev/hls.js/tree/v1.5.20) 使用 npm 发行物中的 `dist/hls.light.min.js`。保留 [Dailymotion 和 Brightcove 的版权声明](web/vendor/hls.LICENSE.txt)及 [Apache License 2.0](web/vendor/Apache-2.0.txt)。
- [Lucide](https://lucide.dev/) 图标的署名及许可见 [LUCIDE-LICENSE.txt](web/icons/LUCIDE-LICENSE.txt)，包括所沿用的 Feather 图标声明。

上述许可适用于相应的软件和组件。使用外部内容时请另行确认授权范围。

## Android TV 客户端

爱看短剧电视端采用 GPL-3.0-only。客户端源码与构建说明见 [tv-android](tv-android/README.md)。安装包内附 GPL 正文与第三方声明。AndroidX Media3、OkHttp、Okio 等组件的声明见[客户端组件声明](tv-android/src/main/assets/NOTICE.txt)。拼音首字母数据的生成方式和来源见[数据文件开头](tv-android/src/main/assets/pinyin-initials.txt)。

## 宣传与演示

截图和演示中的公开剧名、简介及海报来自界面所示的平台，相关作品的权利归各自权利人。仅用于展示软件的搜索、订阅和播放界面。独立演示账号的记录和播放器测试卡不代表实际剧集内容。项目不附带短剧正片。演示使用合成普通话配音。

Jellyfin 界面截图来自本机独立测试环境，用于说明分季和分集扫描结果。Jellyfin 名称、标志及界面归相应权利人。本项目未分发 Jellyfin 程序。
