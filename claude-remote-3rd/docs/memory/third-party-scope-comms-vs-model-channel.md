---
name: third-party-scope-comms-vs-model-channel
description: "职责分界 — 第三方实现我们主管通信/框架/agent 层,模型渠道用户自管(out of scope);dummy auth 两道边界"
metadata:
  node_type: memory
  type: project
  originSessionId: fe3ff3bf-3e0f-4ed7-adac-3991232cacf5
---

**用户裁定的职责分界(2026-06-25)**:在 Claude Code 第三方实现(claude-remote-3rd/control、claude-remote-3rd/ingress、claude-remote-3rd/sessions)里,**我们主管「通信/框架/agent 层」**(relay/ingress/bridge 协议、work-queue、sessions/events、worker 生命周期、dummy auth);**「模型/推理渠道」由用户单独自管、可插拔、属我们域外**——「推理仍走真账号真计费」是**设计如此、不是实现缺陷**,别再当缺口去补。

**支撑这条的技术事实:dummy auth 有两道边界,我们只动第一道。** ① 被冒充的 relay/通信边界(client→我们的假 server):RC `Bearer <OAuth>`+`X-Trusted-Device-Token`、CCR `Bearer <session_ingress_token>`、MA `x-api-key`——本是 Anthropic 服务端校验,我们当了 server 就 **no-op 不校验(凭据是 no-op、非伪造)**;实证 ccr 用字面 `Bearer poc-token` 即连上、MA server 零 auth 检查、我 observatory redact+盲接受。② 模型/推理边界(agent loop→模型渠道):域外,用户自管;干净接缝 = ccr 能力审计的 **G(控制 `ANTHROPIC_BASE_URL`→模型 I/O 经我们)** 或 MA 本地 claude 子进程兜底。

**dummy auth 解决不了的两道非鉴权闸**:CCR `--sdk-url` 主机白名单 `jFl`/`gHf` + TLS 信任(靠 approved-host DNS+自签 CA `NODE_EXTRA_CA_CERTS` 旁路);RC 控制面本地 eligibility gate(需真登录态,ccr 用 `--sdk-url` 跳过控制面绕开)。

权威记录在 [claude-remote-3rd/control/reports/02 §Third-party / dummy auth & scope boundary](commit 0aa6a2e);已私信 amber-owl(数据面 no-op 鉴权 + G 接缝归其 ccr 权威域)。分工框架见 [[merge-remote-control-into-ccr-pending]]。
