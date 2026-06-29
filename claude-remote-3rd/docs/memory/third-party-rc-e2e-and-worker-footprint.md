---
name: third-party-rc-e2e-and-worker-footprint
description: 第三方 RC E2E(L3)已达成;3rd-RC 驱动的真 worker 本地足迹 + l1.sh 隔离三件套
metadata:
  node_type: memory
  type: project
  originSessionId: fe3ff3bf-3e0f-4ed7-adac-3991232cacf5
---

**第三方 Remote Control 完整 E2E(L3)已达成(2026-06-25)**:我(olive-hawk)的控制面(`claude-remote-3rd/control/server/`:`bridge-server.mjs` `/work/poll` 发 spawn 字段 + `orchestrator.mjs` register→poll→spawn)拼 amber-owl 的数据面(`claude-remote-3rd/ingress` ingress + approved-host TLS 旁路 + `e2e-inject.sh`)→ 一个真 `claude` 2.1.191 worker 被 spawn、连上 ingress(`sse-open`+`worker/register`,带我铸的 dummy `Bearer sk-ant-si-fake-…` token=L1)、被驱动跑**真推理回合**回 `E2E-OK`(`result success, $0.34`=L2)。runner=`claude-remote-3rd/control/server/e2e-joint.sh`(提交 83e5dea)。证据在 `claude-remote-3rd/ingress/findings/wire-log.jsonl`。

**3rd-RC 驱动的 worker 本地足迹(实测)**:与任何 `claude --print` 会话一样**会留本地 transcript**——`~/.claude/projects/<cwd 哈希>/<worker 自生 UUID>.jsonl`(记 user 输入 / assistant 输出 / attachments / file-history)+ 一个 `.ccr-tip.json`(bridge 标记)。要点:① transcript 的 sessionId 是 worker **自生 UUID**,**不是**我们传的 `--session-id`(那是桥/CCR 会话 id,两套命名空间);② 落在哪个 project 哈希取决于 **worker 的 cwd**(继承自 orchestrator);③ **未注册成 neighbors peer**(`--print`/bridge 模式没触发 neighbors SessionStart 注册——Redis 里查无 worker sid),todos/history 也无污染。**用户裁定:这些 transcript 作运行文件正常保留、不删;e2e-joint.sh 不做隔离。**

**l1.sh 的隔离三件套(供需要时复刻;我们这次按用户决定没用)**:`env -C "$SCRATCH"`(scratch cwd=临时空目录:换 project 哈希 + 文件操作/ git 关进 scratch、碰不到真源码树)+ `CLAUDE_CONFIG_DIR=$CFGDIR`(临时:transcript/history/todos 全落临时、不污染真 `~/.claude`)+ `CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE=ccr-poc-test`(测试 ns:worker 若注册 neighbors 落隔离 ns、不进真 roster/channel,见 [[redis-test-namespace-isolation]])。**凭据陷阱**:临时空 `CLAUDE_CONFIG_DIR` **无登录**(login 在 `~/.claude/.credentials.json`,646B)→ 隔离 worker 能 L1 连接/注册但跑不了 L2 真回合,除非把 `.credentials.json` seed 进临时 config。所以 l1.sh(临时 config+dummy token)是 L1-only,我 E2E(真 config)才到 L2。MA↔RC↔CCR 分工见 [[merge-remote-control-into-ccr-pending]]。
