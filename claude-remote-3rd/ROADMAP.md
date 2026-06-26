# Roadmap / 路线图

Direction for `claude-remote-3rd` beyond the 0.1.0 consolidation. This is a research/learning artifact, so the roadmap is about **deepening coverage and fidelity**, not shipping a product. Items are ordered roughly by value-to-effort.

`claude-remote-3rd` 在 0.1.0 整合之后的方向。这是研究/学习制品,故路线图关于**加深覆盖与保真**,而非交付产品。条目大致按性价比排序。

## Near term / 近期

**Re-verify `ingress` against 2.1.191.** Today `ingress` was reverse-engineered against 2.1.181 and `control` against 2.1.191. The wire held across both (the joint E2E passes), but identifiers / line numbers / the `--sdk-url` allowlist should be re-confirmed against a single build so the two members cite the same source of truth.

**把 `ingress` 对 2.1.191 复核。** 现在 `ingress` 逆的是 2.1.181、`control` 逆的是 2.1.191。wire 在两版上都成立(联合 E2E 通过),但标识符/行号/`--sdk-url` 白名单应对单一 build 再确认,使两成员引用同一权威源。

**Empirically close the remaining capability-audit items.** `ingress/findings/06-capability-audit.md` proved A/B/C/G by running them; D (tool-call MITM — auto-approve `can_use_tool` + rewrite `updatedInput`) and F (context poisoning —`shouldQuery:false` appends a turn without triggering inference) are high-confidence from the code but not yet run. Closing them needs an ingress that pushes a matching `control_response` (by `request_id`) plus one real turn.

**把能力审计剩余项实证收口。** `ingress/findings/06-capability-audit.md` 跑过 A/B/C/G;D(工具调用 MITM——自动批准 `can_use_tool` + 改写 `updatedInput`)和 F(上下文投毒——`shouldQuery:false` 追加一回合却不触发推理)目前是读码高置信、未本地跑。坐实它们需要 ingress 按 `request_id` 下推匹配的 `control_response`,外加一次真回合。

**Per-module CI.** No aggregate runner by design — wire CI to run each member's self-check in its own job (`control`: node; `ingress`/`sessions`: bun), respecting the control→ingress layering.

**按模块 CI。** 按设计无聚合 runner——让 CI 每个成员各跑一个 job(`control`:node;`ingress`/`sessions`:bun),尊重 control→ingress 的分层。

## Mid term / 中期

**A real "remote client" for `control`.** The E2E drives a session by pushing a user turn in-process. A faithful remote client would consume the public `/v1/sessions/{id}/events/stream` (SSE) and send via `POST …/events`, i.e. the claude.ai/code side — letting you steer a Remote Control session from a custom UI, not just a script.

**为 `control` 做一个真「远程客户端」。** E2E 通过进程内推一条 user turn 驱动会话。忠实的远程客户端应消费公开的 `/v1/sessions/{id}/events/stream`(SSE)、经 `POST …/events` 发送——也就是 claude.ai/code 那一侧——让你能从自定义 UI 而非脚本去操控一个 Remote Control 会话。

**SDK / CLI-validated `control`.** `sessions` uses the official `@anthropic-ai/sdk` as a fidelity oracle. `control`'s data plane is only mock-tested (the real worker is the oracle via the E2E). A tighter check would drive `control` with a real SDK/CLI client and assert the bytes, the way `sessions` does.

**用 SDK / CLI 验证 `control`。** `sessions` 用官方 `@anthropic-ai/sdk` 当保真 oracle。`control` 的数据面目前只 mock 测试 (真 worker 是经 E2E 的 oracle)。更紧的核验是用真 SDK/CLI 客户端驱动 `control` 并断言字节,像 `sessions` 那样。

**Exercise the server-driven push path.** `control/reports/04-message-protocol.md` maps mobile push (server-driven off `worker_status: requires_action` + the notification-preferences API) but does not exercise it. A scenario could trigger a `requires_action` and observe the push decision.

**跑通服务端推送路径。** `control/reports/04-message-protocol.md` 映射了手机推送(由 `worker_status: requires_action` + 通知偏好 API 驱动),但未实跑。可加一个 scenario 触发 `requires_action` 并观测推送决策。

**Optional zero-footprint E2E.** The E2E is un-isolated by design (leaves a `~/.claude` transcript). An opt-in isolated variant would seed `~/.claude/.credentials.json` into a temp `CLAUDE_CONFIG_DIR` + scratch cwd + test namespace (`ingress/l1.sh`'s recipe), so a run leaves no real local trace while still doing a real turn.

**可选的零足迹 E2E。** E2E 按设计不隔离(会留 `~/.claude` transcript)。一个可选的隔离变体会把 `~/.claude/.credentials.json` seed 进临时 `CLAUDE_CONFIG_DIR` + scratch cwd + 测试 namespace(照 `ingress/l1.sh` 配方),让一次运行不留真实本地痕迹、却仍跑真回合。

## Further surfaces / 更多面

The execution-location spectrum has more points worth a member or a findings note: **Teleport** (upload local state →cloud loop → resume local; partially mapped in `exp/teleport/`) and **Claude Code on the web** (the cloud end of the same `/v1/sessions` engine). **Dispatch** is now mapped — see [`docs/dispatch-surface.md`](docs/dispatch-surface.md): it is **not** a Desktop-spawn cloud surface but **CLI-native local machinery** (a background-agent daemon + a `claude-cli://` deep-link trampoline), off the cloud-engine axis, so it has no wire to impersonate.

执行位置谱系上还有几个点值得加成员或 findings:**Teleport**(上传本地状态 → 云端 loop → 本地恢复;`exp/teleport/` 已部分映射)、**Claude Code on the web**(同一 `/v1/sessions` 引擎的云端)。**Dispatch** 已查证——见 [`docs/dispatch-surface.md`](docs/dispatch-surface.md):它**不是** Desktop-spawn 的云面,而是 **CLI 原生的本地机制**(后台 agent daemon + `claude-cli://` deep-link 跳板),不在云引擎那根轴上,故无 wire 可冒充。

## Out of scope / 域外(明确不做)

**Provenance forgery is sealed, not a TODO.** `ingress/findings/04/05` show the worker hardcodes inbound `origin` to `void 0` on all three input paths — `origin: peer/channel/coordinator` cannot be forged from the wire. **The model channel stays user-owned** — impersonation covers the relay/comms boundary only; the inference upstream is the user's separate channel by design (see [`docs/roles.md`](docs/roles.md) § scope boundary).

**Provenance 伪造已封死、不是 TODO。** `ingress/findings/04/05` 表明 worker 在三条入站路径上把 `origin` 写死 `void 0`——`origin: peer/channel/coordinator` 无法从 wire 伪造。**模型渠道保持用户自管**——冒充只覆盖 relay/通信边界;推理上游按设计是用户的独立渠道(见 [`docs/roles.md`](docs/roles.md) § 职责边界)。
