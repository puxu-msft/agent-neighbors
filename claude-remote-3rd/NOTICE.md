# NOTICE / 声明

`claude-remote-3rd` is **independent reverse-engineering of Anthropic's `claude` (Claude Code) binary, for interoperability research and education**. It is not affiliated with, endorsed by, or supported by Anthropic. It exists to document how Claude Code's session/bridge/ingress architecture works and to demonstrate third-party servers that speak the same wire protocol.

`claude-remote-3rd` 是**对 Anthropic `claude`(Claude Code)二进制的独立逆向,用于互操作研究与教学**。它与 Anthropic 无隶属、未获其背书或支持。其目的是记录 Claude Code 的 session/bridge/ingress 架构如何运作,并演示讲同一套 wire 协议的第三方 server。

## What is committed vs. local-only / 提交了什么、什么仅本地

The committed content is **original analysis, scripts, and servers**, with only small quoted code excerpts for documentation. The following are **git-ignored / local-only** and must never be committed or redistributed: the raw extraction of the proprietary binary (`refs/claude-code-*/` — `app.js`, `app.pretty.js`, `strings-n6.txt`), TLS private keys and certificates (`ccr-ingress/certs/*.pem`), and runtime capture logs (`ccr-ingress/findings/wire-log.jsonl`).

提交的内容是**原创分析、脚本与 server**,仅含用于说明的小段引用代码。以下**被 git-ignore / 仅本地**,绝不提交或再分发:专有二进制的原始提取(`refs/claude-code-*/` —— `app.js`、`app.pretty.js`、`strings-n6.txt`)、TLS 私钥与证书 (`ccr-ingress/certs/*.pem`)、运行时抓取日志(`ccr-ingress/findings/wire-log.jsonl`)。

## Provenance & stability / 出处与稳定性

Findings were derived from a locally-installed `claude`: the `ccr-ingress` member was analyzed against **2.1.181**, the `rc-bridge` member against **2.1.191**. This is a semi-internal surface with **no public-API stability guarantee** —identifiers, line numbers, and rate constants change between releases. Re-verify against your own live build before relying on exact fields.

发现取自本地安装的 `claude`:`ccr-ingress` 成员逆的是 **2.1.181**,`rc-bridge` 成员逆的是 **2.1.191**。这是半内部面,**无公开 API 稳定性保证**——标识符、行号、单价常量随版本变。依赖具体字段前,请对照你自己的实时 build 复核。

## Operational safety / 运行安全

The end-to-end demo (`rc-bridge/scenarios/e2e-joint.mjs`) spawns a **real inference turn** that bills your own model channel (~$0.34/run) and, by design, leaves a normal `~/.claude` session transcript. It is gated behind `RC_E2E_BILL=1`. The TLS bypass relies on a one-time `/etc/hosts` entry for an approved FedStart host (chosen so it never touches `api.anthropic.com` or real usage). Use only on your own machine with your own binary and credentials.

端到端演示(`rc-bridge/scenarios/e2e-joint.mjs`)会跑一次**真推理回合**,计入你自管的模型渠道(~$0.34/次),且按设计会留一份正常的 `~/.claude` 会话 transcript。它由 `RC_E2E_BILL=1` 加闸。TLS 旁路依赖一次性的 `/etc/hosts` 条目(选了 FedStart approved host,刻意不碰 `api.anthropic.com` 或真实用量)。仅在你自己的机器、用你自己的二进制与凭据运行。
