#!/usr/bin/env bash
# run-container.sh — 容器化部署「控制面 MITM 真回合」。相比 host 全局 hosts + 持久 socat,更优雅:
#   - api.anthropic.com 重定向是**容器本地**(--add-host),不碰 host /etc/hosts、不影响同伴;
#   - recorder 在**容器内直接绑 443**(容器内 root + 独立 netns),不需要 socat;
#   - 真 model channel 经 host.docker.internal:4141 到 host 的 caddy;
#   - 整栈自包含、可复现、进程退出即净。
#
# ⚠️ 状态:已设计,**待一次 PoC 验证**(本机 Docker Desktop 的 WSL 集成当前未开;需在 Docker Desktop
#     设置里为本 distro 打开 WSL integration + 启动 Docker Desktop)。claude 2.1.214 是 glibc 动态链接的
#     Bun SEA,用 debian(glibc)基镜像应可跑;若缺 libstdc++/libgcc/ca-certificates,PoC 会暴露,按需在
#     镜像里补(见末尾 Dockerfile 备选)。
#
# 跑:  ANTHROPIC_AUTH_TOKEN=<真 token> ./run-container.sh ["<prompt>"]
set -euo pipefail
REPO="${REPO:-/home/xp/src/neighbors/claude-remote-3rd}"
CLAUDE_BIN="$(readlink -f "$(command -v claude)")"
IMAGE="${IMAGE:-oven/bun:debian}"
PROMPT="${1:-Reply with exactly the token: REAL-TURN-OK}"

command -v docker >/dev/null || { echo "docker 不可用:请在 Docker Desktop 设置里为本 WSL distro 打开 WSL integration"; exit 2; }

exec docker run --rm -i \
  --add-host api.anthropic.com:127.0.0.1 \
  --add-host claude-staging.fedstart.com:127.0.0.1 \
  -v "$REPO":/work:ro \
  -v "$CLAUDE_BIN":/usr/local/bin/claude:ro \
  -e ANTHROPIC_AUTH_TOKEN="${ANTHROPIC_AUTH_TOKEN:-}" \
  -e RT_CADDY="http://host.docker.internal:4141" \
  -e RT_WORK=/tmp/rt \
  -e REC_PORT=443 \
  -e RT_MODEL="${ANTHROPIC_MODEL:-opus[1m]}" \
  -w /work/exp/rc-control-plane-mitm \
  "$IMAGE" \
  bash -lc 'mkdir -p /tmp/rt && bun realturn.mjs "'"$PROMPT"'"'

# ── 备选:烘进镜像(生产)。上面用 mount + stock 镜像便于 PoC;稳定后可固化为:
#   FROM oven/bun:debian
#   RUN apt-get update && apt-get install -y ca-certificates libstdc++6 && rm -rf /var/lib/apt/lists/*
#   COPY claude /usr/local/bin/claude
#   COPY rc-bridge /work/rc-bridge   ; COPY ccr-ingress /work/ccr-ingress   ; COPY exp /work/exp
#   ENV RT_CADDY=http://host.docker.internal:4141 REC_PORT=443 RT_WORK=/tmp/rt
#   WORKDIR /work/exp/rc-control-plane-mitm
#   ENTRYPOINT ["bun","realturn.mjs"]
# 再 docker run --add-host api.anthropic.com:127.0.0.1 -e ANTHROPIC_AUTH_TOKEN=... <image>
