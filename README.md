# 爱看短剧｜极空间、群晖 NAS 在线看剧与自动追剧

<a name="爱看短剧"></a>**跨平台搜短剧，无广告在线观看。订阅一次，新集自动下载到 NAS，回家打开电视接着看。**

**支持平台**　红果短剧、河马剧场、七猫短剧、西饭短剧、百度好看短剧、腾讯火龙漫剧及部分18+平台。

[**29 秒总览**](https://lyz1022.github.io/aikanduanju/demo/) · [**19 秒追更**](https://lyz1022.github.io/aikanduanju/demo/#follow) · [**NAS 部署**](https://lyz1022.github.io/aikanduanju/?mode=nas)

[下载电视端 2.5.7](https://github.com/lyz1022/aikanduanju/releases/latest/download/AikanTV.apk)（需连接 [Docker 服务](docs/电视端指南.md#电视连接与账号管理)）

[![爱看短剧，手机与电视打开《与君朝朝赴明月》。点击观看有声操作演示](docs/demo/cover.jpg)](https://lyz1022.github.io/aikanduanju/demo/)

[常见问题](docs/FAQ.md) · [功能图解](docs/功能图解.md) · [更新记录 · 画质比较与电视浮窗](CHANGELOG.md)

<a name="开发初衷"></a>有些短剧后来被删减、打码，甚至整部下架。我们做爱看短剧，希望你能把有权保存的作品留在自己的 NAS，随时重温喜欢的那一版。

## 从搜到一部剧，到自动追完

<a name="项目用途"></a>**先看再存。** 在「全部源」搜一次剧名，就能看到多个平台的结果。所有支持的平台都可直接选集播放，手机、平板和电脑用浏览器就能看，无需先下载。

<a name="使用亮点"></a>**关掉网页，NAS 继续追。** 在详情页点「订阅」，选画质和检查频率，预览后确认。只要 Docker 服务运行，就会按计划检查。假设订阅时已播到第 12 集，可以这样选。

| 你的打算 | 订阅选项 | 更新到第 13 集时 |
| --- | --- | --- |
| 之前的看过了，只想存新集 | 仅追新集 | 自动下载第 13 集 |
| 想完整收藏这一季 | 全季收藏 | 下载第 13 集，也补齐前 12 集中可下载的缺集 |
| 只想知道什么时候更新 | 只提醒 | 收到站内消息，不下载 |

下载后按剧名、季号和集号整理，同一份视频可以交给**极影视、Plex、Emby、Jellyfin** 扫描。[看 Jellyfin 如何识别第 13 集](docs/媒体库扫描.md) · [红果新剧提前预约](docs/2026-12-27-功能操作指南.md#新剧还没上线如何从第一集开始追)

## 如何部署

<a name="部署条件"></a>推荐双核起步，CPU 配额可调。默认自动识别 Intel 或 AMD 显卡，没有可用显卡时使用 CPU。[如何开启显卡直通](docs/2026-12-27-Docker部署与维护.md#硬件解码的开启与关闭)

1. 打开 [NAS 配置生成器](https://lyz1022.github.io/aikanduanju/?mode=nas)，保留「自动拉取」，填写 NAS 的局域网 IP。只在电脑上使用可选[仅本机](https://lyz1022.github.io/aikanduanju/)。
2. 点「复制配置」，在极空间 Docker 或群晖 Container Manager 新建项目 `aikanduanju`，粘贴并启动。镜像自动匹配 AMD64 或 ARM64，无需登录 GitHub。
3. <a name="首次登录与家庭账号"></a>打开生成器显示的「启动后访问」地址。首次安装用账号 `admin` 和初始密码 `adminadmin` 登录，随后立即改密。

<a name="电视端"></a><a name="跨端续播与独立记录"></a><a name="电视连接与账号管理"></a>**手机看到哪，电视接着看。** 电视端需连接已运行的 Docker 服务。在网页「个人设置 → 电视账号」创建账号，分配平台权限，需要续播就勾选「同步观看记录」。[安卓电视或盒子](docs/电视端指南.md)填同一服务地址，选头像并输入六位数字密码。家人也可以独立记录。

<a name="以后如何更新"></a><a name="功能详解"></a><a name="常见问题与处理办法"></a>[Docker 2.6.4 升级与其他部署方式](docs/2026-12-27-Docker部署与维护.md#以后如何更新) · [Android TV 2.5.7](docs/电视端指南.md) · [操作指南](docs/2026-12-27-功能操作指南.md) · [备份恢复](docs/2026-12-26-爱看短剧2.4日备与离线恢复.md) · [数据源更新](docs/2026-12-30-数据源独立更新与验收.md)

---

用得顺手，欢迎点仓库顶部的 **Star**，以后更容易找回来。遇到问题或有想法，欢迎[提交反馈](https://github.com/lyz1022/aikanduanju/issues/new/choose)。

<a name="参考项目"></a>作者与维护者 [lyz1022](https://github.com/lyz1022) · [目录与开发说明](docs/2026-12-27-开发与测试.md) · [GPL-3.0-only](LICENSE) · [第三方声明](THIRD-PARTY-NOTICES.md) · [参考项目](docs/功能图解.md#参考项目)
