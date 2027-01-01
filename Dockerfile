# syntax=docker/dockerfile:1
# trixie 而不是 bookworm：Debian 13 自带 ffmpeg 7.1.x，才有 H.266/VVC 解码器（红果 360P–720P 档），
# bookworm 的 ffmpeg 5.1 没有 VVC 解码，转码那几档会直接失败。
# 供应链：基础镜像固定到具体 Node 版本与多架构 index 摘要（2026-12-18 从官方镜像核对），
# 不再随 `22-trixie-slim` 标签漂移；升级 Node 时同步更新版本、摘要并跑容器烟测。
FROM node:22.22.2-trixie-slim@sha256:55931e785da6feb47a9ed9ee54093b7710f3cbab9962708e5c4c9b5318c66451

# 应用版本仅用于显示。
ARG APP_VERSION=2.6.11
LABEL org.opencontainers.image.title="爱看短剧" \
      org.opencontainers.image.source="https://github.com/lyz1022/aikanduanju" \
      org.opencontainers.image.version="${APP_VERSION}" \
      org.opencontainers.image.licenses="GPL-3.0-only"

# Linux x86-64 的 VAAPI 驱动分别供 Intel (iHD) 和 AMD (radeonsi) 使用。
# Intel QSV 另需 oneVPL GPU 实现。硬件能力由宿主机渲染节点和实际试转决定。
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg python3 python3-pip chromium-headless-shell \
 && if [ "$(dpkg --print-architecture)" = "amd64" ]; then \
      apt-get install -y --no-install-recommends intel-media-va-driver libmfx-gen1.2 mesa-va-drivers \
      && test -s /usr/lib/x86_64-linux-gnu/dri/iHD_drv_video.so \
      && test -s /usr/lib/x86_64-linux-gnu/dri/radeonsi_drv_video.so; \
    fi \
 && rm -rf /var/lib/apt/lists/*
# 官方 SDK v5 取址（1080P/720P）用 Python + Unicorn 模拟 ARM64 摘要核；requests 负责注册/换 token。
# Unicorn/pycryptodome 都有官方 manylinux 轮子（amd64/arm64），构建阶段装好即可，运行期只读。

# 给并行 DNS 查询预留容量，避免两个超时域名拖住其他来源。
ENV UV_THREADPOOL_SIZE=16
ENV NODE_ENV=production \
    PORT=8787 \
    HOST=0.0.0.0 \
    DATA_DIR=/app/data \
    SOURCES_DIR=/app/sources/builtin \
    FFMPEG_PATH=/usr/bin/ffmpeg \
    HONGGUO_PYTHON=/usr/bin/python3 \
    SDK_CACHE_DIR=/app/data/sdk-cache \
    PYTHONDONTWRITEBYTECODE=1 \
    APP_VERSION=${APP_VERSION}

# 离线导入和源码构建采用同一套初始设置，Compose 可覆盖。
ENV ALLOW_PRIVATE_FETCH="0" \
    ALLOW_PRIVATE_MEDIA="0" \
    DISABLED_SOURCES="duanju-one,heitao,jinguoduanju,xingya,yeguo,huangdou" \
    SOURCE_AUTO_UPDATE="1" \
    TRANSCODE_ENCODER="auto" \
    TRANSCODE_HEVC_HWACCEL="auto" \
    TRANSCODE_THREADS="2" \
    TZ="Asia/Shanghai"

WORKDIR /app

# 用 pnpm + lockfile 安装生产依赖，确保构建可复现（不要退回 npm install，会漂移传递依赖）
COPY server/package.json server/pnpm-lock.yaml server/requirements.txt ./server/
RUN corepack enable && cd server && pnpm install --prod --frozen-lockfile

# 直接与传递依赖全部锁版本+sha256（requirements.txt），只接受二进制轮子并强制校验哈希。
# 必须在 COPY 锁文件之后执行（之前放在 ENV 前导致找不到 server/requirements.txt）。
RUN python3 -m pip install --no-cache-dir --break-system-packages --disable-pip-version-check \
      --require-hashes --only-binary=:all: --no-deps -r server/requirements.txt \
    && python3 -c "import unicorn, Crypto, requests; print('sdk-python-deps-ok')"

# 许可、声明和运行代码
COPY LICENSE THIRD-PARTY-NOTICES.md ./
COPY --exclude=tests --exclude=selftest.mjs --exclude=node_modules server/ ./server/
COPY sources ./sources
COPY web ./web

RUN mkdir -p /app/data/sources && chown -R node:node /app
USER node

EXPOSE 8787
VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/health').then(function(r){process.exit(r.ok?0:1)}).catch(function(){process.exit(1)})"

CMD ["node", "server/start.mjs"]
