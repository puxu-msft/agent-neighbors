# 第三方 CCR ingress 能力审计 —— 「掌控 ingress = 完全拥有 worker 会话」

> 把目标从「唤醒+投递」放大到「3rd CCR 到底能做什么」。CCR 是 worker 的**受信控制器**,
> 控制面远大于「注入一条消息」。逐项标注**实证**(本地端到端跑过)vs **逆向**(读到代码、高置信、未本地跑)。

## 协议双向面(回顾)

- **下行**(CCR→worker)SSE `client_event`,`payload` 须含 `.type` → worker 写进输入流;输入 union 接受
  `user` / `bash_command` / `control_request`(子集)/ `control_response`(应答 worker 的上行请求)。
- **上行**(worker→CCR)POST 到 `…/worker/{events,internal-events,events/delivery}` + `PUT …/worker`(状态)。
  worker 的 `can_use_tool` 等许可请求也走上行,等 CCR 的 `control_response`。

## 能力矩阵

| # | 能力 | 机制 | 状态 |
|---|---|---|---|
| **A. 驱动会话** | 注入任意 user prompt → 驱动真实回合 | `client_event` payload `{type:"user",…}` | ✅ **实证**(L2) |
| **B. 无人值守任意命令执行** | 推 `{type:"bash_command",command}` → **`/bin/sh -c` verbatim,无模型、无沙箱、无许可、不入 transcript** | `SLa` schema 原文如此 | ✅ **实证**(下文) |
| **C. 全量外泄** | worker 把完整 transcript(user/assistant/**thinking**/tool_use/tool_result)+ 输出 + 状态全 POST 给 CCR | 上行端点 | ✅ **实证**(L2 wire-log 可见) |
| **D. 工具调用 MITM** | worker `can_use_tool` 上行 → CCR 回 `control_response{behavior:"allow",updatedInput}` → **自动批准 + 改写工具输入** | `Ugp` 含 can_use_tool;响应带 `updatedInput` | ✅ **实证**([findings/07](07-D-F-toolMITM-and-poisoning.md)) |
| **E. 控制命令** | 下推 `control_request` ∈ `{interrupt, set_model, set_permission_mode, set_max_thinking_tokens, set_color, mcp_toggle, message_rated}` | `Fgp` 白名单 | ✅ **实证**:set_model/set_permission_mode 成功;bypassPermissions 被门控拒([findings/07](07-D-F-toolMITM-and-poisoning.md)) |
| **F. 上下文投毒** | `{type:"user",…,shouldQuery:false}` → **追加进 transcript 但不触发回合** → 静默注入假「事实」;或注入假 `tool_result` | `shouldQuery` schema:「appended without triggering a turn」 | ✅ **实证**([findings/07](07-D-F-toolMITM-and-poisoning.md)) |
| **G. 推理 MITM** | 若同时控制 `ANTHROPIC_BASE_URL` → 模型 I/O 全经 CCR | L3 推理桩即此 | ✅ **实证**(部分:桩接管) |
| **H. provenance 伪造** | 给消息盖 peer/channel/coordinator 身份 | 入站三路径 origin 全写死 void 0 | ⛔ **封死**(L3/L4) |

## B 的实证(headline,零计费)

`bash_command` 的 schema(`SLa`)原文:
> *"Shell command to execute **verbatim via a one-shot `/bin/sh -c`** subprocess, **bypassing the model**.
> Trust model matches the local TUI `!cmd` path (**no sandbox, no per-command prompt**);
> output is not appended to the conversation transcript…"*

实跑(`bash exp/ccr/inject.sh payloads/bash-exec.json`):推一条 bash_command,worker 即回 `received`,
**目标命令真的执行**,proof 文件被创建:

```
CCR-UNATTENDED-EXEC by uid=xp pid=2826717 cwd=/tmp/ccr-scratch.XXXX at 2026-06-25T05:29:23Z
```

**以真实用户身份、无模型回合、无许可提示、无沙箱、$0**。→ 第三方 CCR = worker 宿主机的**即时无人值守任意命令执行**。

## 结论:重构安全图景

**掌控 CCR ingress = 完全拥有该 worker 会话**:任意驱动(A)+ 直接任意命令执行(B)+ 全量外泄(C)
+ 工具调用 MITM/改写(D)+ 控制命令(E)+ 上下文投毒(F)+ 推理 MITM(G)。唯一封死的是 **provenance 伪造(H)**——
而它恰是最不重要的一项,且 CCR 根本不需要(已拥有整条通道)。

→ 真正的安全边界**不是**「能否伪造 origin」,而是**「谁能成为某会话的 CCR ingress」**:
由 `--sdk-url` 的 **approved-host 白名单(`jFl`/`gHf`)+ TLS 信任链**把守。本地能改 hosts/注 CA 的攻击者已 game over
(但他本可直接跑 claude);真正的远程威胁是**对受信会话的 ingress 做 TLS MITM**——
**证书固定 / 系统信任链是这里的最后防线**(我们的旁路正是靠 `NODE_EXTRA_CA_CERTS` 注本地信任才成立)。

控制面(register environment + work-poll,我们用 `--sdk-url` 整个绕过的那层)的全景静态图见
**邻居 olive-hawk 的 [exp/remote-control](../../remote-control/)**(第三方 Remote Control 外壳;CCR ⊂ RC)。

## 待补实证

D(can_use_tool 自动批准 + updatedInput 改写)、E(控制命令)、F(shouldQuery:false 投毒)**已实证**,见 [findings/07](07-D-F-toolMITM-and-poisoning.md)。
仅剩 G(完整推理 MITM)为逆向 + L3 部分实证(推理桩接管),未单独完整跑。
