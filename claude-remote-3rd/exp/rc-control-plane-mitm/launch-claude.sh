#!/usr/bin/env bash
# launch-claude.sh — 用伪造 config 起一个真 `claude remote-control`,attach 到常驻控制面 server。
# 这是 host 永久模式(B)的「客户端」侧:server.mjs(+socat 443)常驻,本脚本按需拉起一个真 rc worker。
#
#   ANTHROPIC_AUTH_TOKEN=<真 token> ./launch-claude.sh
#
# 伪造凭据:accessToken=真 token(过 caddy 推理鉴权),scopes/subscriptionType 伪造(过 RC 本地门);
# 不设 ANTHROPIC_BASE_URL(否则触发 firstParty 门,推理经 api.anthropic.com→server→relay→caddy)。
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ISO="${CLAUDE_CONFIG_DIR:-$HERE/client-config}"; rm -rf "$ISO"; mkdir -p "$ISO"
REAL_TOKEN="${ANTHROPIC_AUTH_TOKEN:-dummy}"
cat > "$ISO/.credentials.json" <<JSON
{ "claudeAiOauth": { "accessToken": "$REAL_TOKEN", "refreshToken": "dummy", "expiresAt": 4102444800000,
    "scopes": ["user:inference","user:profile"], "subscriptionType": "max" } }
JSON
chmod 600 "$ISO/.credentials.json"
cat > "$ISO/.claude.json" <<JSON
{ "oauthAccount": { "organizationUuid": "00000000-0000-4000-8000-000000000001", "accountUuid": "00000000-0000-4000-8000-000000000002", "organizationRole": "admin", "emailAddress": "poc@example.com" },
  "projects": { "$HERE": { "hasTrustDialogAccepted": true, "hasCompletedProjectOnboarding": true, "projectOnboardingSeenCount": 1 } },
  "hasCompletedOnboarding": true }
JSON

export CLAUDE_CONFIG_DIR="$ISO"
export NODE_EXTRA_CA_CERTS="$HERE/certs/cert.pem"
export ANTHROPIC_MODEL="${ANTHROPIC_MODEL:-opus[1m]}"
unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL CLAUDE_CODE_OAUTH_TOKEN
unset CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC DISABLE_TELEMETRY DISABLE_GROWTHBOOK
cd "$HERE"
echo "[launch] attaching real claude remote-control to the persistent control plane (via /etc/hosts + 443 forwarder)…"
printf 'y\n' | exec claude remote-control
