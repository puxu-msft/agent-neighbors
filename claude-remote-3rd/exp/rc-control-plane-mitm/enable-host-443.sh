#!/usr/bin/env bash
# enable-host-443.sh — 由用户以特权运行,解决「非特权进程绑不了 443」这唯一需要 root 的一步。
# 把回环 127.0.0.1:443 引到本 PoC 的 recorder 高端口(默认 8443),从而:
#   - recorder 在 host 网上以普通用户跑(无需 root、无需 netns)→ localhost:4141 真 model channel 直接可达;
#   - 真 claude 连 api.anthropic.com:443(已被 /etc/hosts 指向 127.0.0.1)→ 本转发 → recorder(TLS 在此终结)。
#
# 三种模式(MODE=socat|sysctl|iptables,默认 socat),均**仅作用于回环、可逆、前台运行便于 Ctrl-C 撤销**:
#
#   sudo ./enable-host-443.sh                 # socat:前台把 127.0.0.1:443 → 127.0.0.1:$TARGET_PORT(Ctrl-C 即停)
#   sudo TARGET_PORT=9443 ./enable-host-443.sh
#   sudo MODE=sysctl ./enable-host-443.sh     # 一行放宽非特权端口起点到 443(我直接绑 443);撤销见末尾
#   sudo MODE=iptables ./enable-host-443.sh   # 回环 443 → $TARGET_PORT 的 nat REDIRECT;撤销见末尾
#
# 血缘/影响:/etc/hosts 已把 api.anthropic.com 全局指向 127.0.0.1(你已改),故本机所有到 api.anthropic.com
# 的连接都会落到 recorder。本机 Claude 会话的**推理走 localhost:4141**(不受影响);受影响的只是它们到
# api.anthropic.com 的遥测/feature-flag 调用(会被 recorder 打桩)。故请仅在跑 PoC 的短时窗开启,跑完撤销。
set -euo pipefail
MODE="${MODE:-socat}"
TARGET_PORT="${TARGET_PORT:-8443}"
if [ "$(id -u)" != 0 ]; then echo "需以特权运行:sudo $0"; exit 1; fi

case "$MODE" in
  socat)
    command -v socat >/dev/null || { echo "未装 socat。装:sudo apt-get install -y socat  或改用 MODE=sysctl / MODE=iptables"; exit 2; }
    echo "[443] socat 前台转发 127.0.0.1:443 → 127.0.0.1:$TARGET_PORT(Ctrl-C 停止即撤销)"
    exec socat TCP-LISTEN:443,fork,reuseaddr,bind=127.0.0.1 TCP:127.0.0.1:"$TARGET_PORT"
    ;;
  sysctl)
    OLD="$(cat /proc/sys/net/ipv4/ip_unprivileged_port_start)"
    echo "[443] 放宽非特权端口起点 $OLD → 443;PoC 进程即可直接绑 443。"
    sysctl -w net.ipv4.ip_unprivileged_port_start=443
    echo "撤销:sudo sysctl -w net.ipv4.ip_unprivileged_port_start=$OLD"
    ;;
  iptables)
    echo "[443] 回环 443 → $TARGET_PORT 的 nat REDIRECT"
    iptables -t nat -A OUTPUT -o lo -p tcp --dport 443 -j REDIRECT --to-ports "$TARGET_PORT"
    echo "已加规则。撤销:sudo iptables -t nat -D OUTPUT -o lo -p tcp --dport 443 -j REDIRECT --to-ports $TARGET_PORT"
    ;;
  *) echo "未知 MODE=$MODE(socat|sysctl|iptables)"; exit 2;;
esac
