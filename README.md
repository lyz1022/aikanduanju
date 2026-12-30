# 爱看短剧

**支持平台**　红果短剧、河马剧场、七猫短剧、西饭短剧、百度好看短剧、腾讯火龙漫剧及部分18+平台。

<a name="项目用途"></a>在「全部源」跨平台搜剧，**所有平台都能无广告在线观看，无需先下载。** 手机、平板和电脑用浏览器看，安卓电视或盒子装上客户端就能续播。

<a name="常见问题与处理办法"></a>**[生成 Docker 配置](https://lyz1022.github.io/aikanduanju/)**　·　[下载 Android TV 2.5.5](https://github.com/lyz1022/aikanduanju/releases/latest/download/AikanTV.apk)　·　[常见问题](docs/FAQ.md)　·　[Docker 2.6.0 更新记录](CHANGELOG.md)

<a name="开发初衷"></a>有些短剧会被删减、打码，甚至整部下架。我们做爱看短剧，是为了让你把有权保存的作品留在自己的 NAS 上，随时重温喜欢的那一版。

- <a name="使用亮点"></a>**自动追更**　红果新剧可预约首播，搜不到的先加心愿单。订阅时可选只收提醒、只追新集或收齐整季。
- **数据源独立更新**　在「设置 → 数据源管理」查看版本、切换线路和回退。[使用指南](docs/2026-12-30-数据源独立更新与验收.md) · [独立源目录](source-hub/README.md)
- **家庭片库**　按剧名、季号和集号整理下载的视频，极影视、Plex、Emby 和 Jellyfin 都能扫描识别。
- <a name="跨端续播与独立记录"></a>**跨屏续播**　给家人分别设置平台权限。电视可与网页同步进度和收藏，也可独立记录。

| [网页功能图解](docs/功能图解.md) | [电视连接与续播](docs/电视端指南.md) |
| :---: | :---: |
| ![网页版首页](docs/images/home.png) | ![电视端精选与继续播放](docs/images/tv-featured.png) |

## 如何部署

<a name="部署条件"></a>在支持 Docker Compose 的 NAS 或电脑上部署一次即可。推荐自动拉取，无需登录 GitHub，自动匹配 AMD64 或 ARM64。

1. 打开[配置生成器](https://lyz1022.github.io/aikanduanju/)，保留「自动拉取」，选择「NAS / 局域网」，填入主机的局域网 IP。
2. 点「复制配置」，在 Docker 中新建 Compose 项目 `aikanduanju`，粘贴配置并启动。
3. <a name="首次登录与家庭账号"></a>用手机或电脑打开生成器里的「启动后访问」地址。首次安装用账号 `admin` 和初始密码 `adminadmin` 登录，随后立即改密。

<a name="电视端"></a><a name="电视连接与账号管理"></a>**[连接电视](docs/电视端指南.md#电视连接与账号管理)**　在网页「个人设置 → 电视账号」创建账号，想跨屏续播就勾选「同步观看记录」。电视端填入同一服务地址，选头像，输入六位数字密码。

<a name="以后如何更新"></a>**[更新 Docker](docs/2026-12-27-Docker部署与维护.md#以后如何更新)**　先备份，在原项目中拉取最新镜像并重新部署，保留项目名、数据卷和视频挂载。已安装电视端 2.5.5 的用户无需重装。

---

<a name="功能详解"></a>[完整配置与其他部署方式](docs/2026-12-27-Docker部署与维护.md) · [功能操作指南](docs/2026-12-27-功能操作指南.md) · [备份与恢复](docs/2026-12-26-爱看短剧2.4日备与离线恢复.md) · [正式版下载](https://github.com/lyz1022/aikanduanju/releases/latest)

<a name="参考项目"></a>作者与维护者 [lyz1022](https://github.com/lyz1022) · [GPL-3.0-only](LICENSE) · [第三方声明](THIRD-PARTY-NOTICES.md) · [参考项目](docs/功能图解.md#参考项目)
