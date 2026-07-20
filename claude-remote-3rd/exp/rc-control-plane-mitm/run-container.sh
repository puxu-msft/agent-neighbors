#!/usr/bin/env bash
# run-container.sh — 容器化「控制面 MITM 真回合」。比 host 全局 hosts + 常驻 socat 更优雅:
#   - api.anthropic.com 重定向是**容器本地**(--add-host),不碰 host /etc/hosts、不影响同伴;
#   - recorder 在**容器内直接绑 443**(容器内 root + 独立 netns),不需要 socat;
#   - 真 model channel 经 host-gateway(host.docker.internal:4141)到 host 的 caddy(caddy 绑 *:4141);
#   - 整栈自包含、可复现、退出即净。docker / podman 均可(自适配)。
#
# ⚠️ 需一个**原生 Linux 容器运行时**。本机 docker/podman 都是 Docker Desktop 的 shim(WSL 集成未开),
#     二选一即可用:
#       sudo apt-get install -y podman         # 原生 rootless(推荐)
#       # 或在 Docker Desktop 设置里为本 distro 打开 WSL integration
#
# 跑:  ANTHROPIC_AUTH_TOKEN=<真 token> ./run-container.sh ["<prompt>"]
set -euo pipefail
REPO="${REPO:-/home/xp/src/neighbors/claude-remote-3rd}"
CLAUDE_BIN="$(readlink -f "$(command -v claude)")"
PROMPT="${1:-Reply with exactly the token: REAL-TURN-OK}"

# 选一个**真能用**的运行时(shim 的 info 会失败)。
RT=""
for c in podman docker; do
  if command -v "$c" >/dev/null 2>&1 && timeout 10 "$c" info >/dev/null 2>&1; then RT="$c"; break; fi
done
[ -n "$RT" ] || { echo "无可用容器运行时。装原生 podman:sudo apt-get install -y podman  或开 Docker Desktop WSL integration"; exit 2; }
echo "[container] runtime = $RT"

IMAGE="${IMAGE:-docker.io/oven/bun:debian}"
exec "$RT" run --rm -i \
  --add-host api.anthropic.com:127.0.0.1 \
  --add-host claude-staging.fedstart.com:127.0.0.1 \
  --add-host host.docker.internal:host-gateway \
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
