# Dockerfile — 生产烘焙镜像(run-container.sh 用 mount + stock 镜像便于 PoC;稳定后用这个固化)。
# 把 claude 二进制、rc-bridge/ccr-ingress/exp 源、bun 运行时打进镜像。api.anthropic.com 重定向在
# `docker/podman run` 时经 --add-host 给,不写死在镜像里。
#
# 构建:  cp "$(readlink -f "$(command -v claude)")" ./claude-bin && \
#         docker build -t rc-mitm -f Dockerfile ../../   # build context = claude-remote-3rd 根
# 运行:  docker run --rm -i --add-host api.anthropic.com:127.0.0.1 \
#           --add-host host.docker.internal:host-gateway -e ANTHROPIC_AUTH_TOKEN=<真token> rc-mitm
FROM docker.io/oven/bun:debian

# claude 2.1.214 是 glibc 动态链接的 Bun SEA;debian 基镜像有 glibc,补 ca-certificates + 运行库以防万一。
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates libstdc++6 libgcc-s1 \
    && rm -rf /var/lib/apt/lists/*

# 源(build context = claude-remote-3rd 根)。
COPY rc-bridge   /work/rc-bridge
COPY ccr-ingress /work/ccr-ingress
COPY exp/rc-control-plane-mitm /work/exp/rc-control-plane-mitm
# claude 二进制(构建前 cp 到 context 根为 ./claude-bin)。
COPY claude-bin /usr/local/bin/claude
RUN chmod +x /usr/local/bin/claude

ENV RT_CADDY=http://host.docker.internal:4141 \
    REC_PORT=443 \
    RT_WORK=/tmp/rt \
    ANTHROPIC_MODEL=opus[1m]
WORKDIR /work/exp/rc-control-plane-mitm
# 默认跑一次性真回合 demo;换 server.mjs 即常驻服务(容器内绑 443)。
ENTRYPOINT ["bash","-lc","mkdir -p /tmp/rt && exec bun realturn.mjs"]
