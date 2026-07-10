# Kickoff — codex-active-messaging 实施

复制以下提示词开启实施会话(或作为 subagent-driven 的总控指令)。

---

你要实施 codex-subagent 的「codex→Claude 主动发声」特性。**先读这三份,以它们为准**:

1. **计划(逐 task 执行)**:`claude-remote-3rd/docs/plans/2026-07-11-codex-active-messaging-plan.md` —— 7 个 TDD task,每 task 有 bite-sized step(写失败测试→跑红→实现→跑绿→sync-core→提交)。
2. **规格(what & why)**:`claude-remote-3rd/docs/spec/2026-07-10-codex-active-messaging.md`(Accepted)—— 术语与 AC 编号权威。
3. **可靠性铁律(不可违反)**:`docs/decisions/0001-channel-push-reliability.md`(ADR-0001)。

## 必须始终遵守的铁律

- **channel push 是可靠主通道(ADR-0001)**。**绝不**基于「push 会丢」加兜底/双投去重/「poll 唯一权威」护栏。buffer+poll 服务**非 push 消费者**(delegate/子代理/断连),不是「怕丢兜底」。若你发现自己在写「怕丢」逻辑——停,那违背 ADR-0001。
- **源在 `claude-remote-3rd/codex-broker/src/`**;`plugins/codex-subagent/` 是 drift-guarded vendored 拷贝。**每个改 src 的 task,提交前从仓库根跑** `bun plugins/codex-subagent/scripts/sync-core.mjs && bun plugins/codex-subagent/test-selfcheck.mjs`(脚本靠 import.meta.url 定位、任意 cwd 可跑),并把 src + vendored 两份都 `git add`。
- **pathspec 提交**(共享工作树,多会话并行):一律 `git add/commit -- <明确路径>`,**绝不 `git add -A`**。提交前 `git diff --cached --name-status` 确认只含自己的文件。
- **测试 = `scenarios/*.mjs` 契约脚本**(非 `*.test.mjs`),从 `claude-remote-3rd/codex-broker/` 目录跑 `bun scenarios/<name>.mjs`。独立 oracle = 真 McpServer + 捕获帧 fake transport(模板见 `scenarios/push-nudge-contract.mjs`)。
- **测试文件累积拼装**:同一 scenario 文件跨 task 追加断言块时,**顶层 import/helper 只写一次**,后续块假定已存在——勿重复顶层 `import`/`const`(否则 `Identifier already declared`)。
- **零新第三方依赖**(近零依赖面)。

## 执行顺序与依赖

- **P1(Task 1-3)** = push 核心:manager `_pushBody` seam(T1)→ handle 携正文 push 每条 agentMessage + PUSH_BODY + 截断(T2)→ pushedFullSeqs 防双投(T3)。
- **P2(Task 4)** = push_filter(all/tagged/gated-only)+ sentinel,依赖 P1 的 `_filterAllows`(T2 已随手落地)。
- **P3(Task 5-6)** = request_user_input 零牺牲问答解锁,**独立于 P1/P2,可先行**。Task 6 是 billed 真机(`CODEX_BROKER_E2E_BILL=1`,需 `codex login`)——用户已长期预批准真后端 billed E2E,直接跑。
- **Task 7** = 收尾文档回写(把旧「push 非可靠通道」叙事对齐 ADR-0001、annotate 被推翻的旧 spec/plan/ADR、更新 README/SKILL/CHANGELOG/ROADMAP)。

## 关键实现陷阱(计划已标,勿踩)

- **resume() 是解构签名** `async resume({ thread_id, label, ..., push, push_body, push_filter } = {})` —— **函数体内没有 `opts` 变量**,用裸名 `push_body ?? this.pushBody`,不是 `opts.push_body`(照抄会 ReferenceError)。
- **`this.seq` 在 `_push(event)` 后**恰等于刚写那条的 seq(`_push` 先 `++this.seq` 再入 buffer),`_emitBody(this.seq, text)` 取值正确。
- **`_emitBody` 只在 `_filterAllows` 通过后调**,且只在 `pushBody && !truncated` 才 `pushedFullSeqs.add(seq)` —— 截断者留给 poll 补全量,filter 未命中者 poll 正常投递。
- **default `push_filter="tagged"`**(安静有向,非 all),handle 与 manager 默认一致。
- **sentinel 判定用 `trimStart().startsWith(CLAUDE_SENTINEL)`**(trim+exact-prefix,别用松散正则)。

## 收尾(全部 task 完成后)

- **合并态复审**:派独立 subagent 对整套改动做合并态审查(集成缝、测试接缝、doc-vs-code 对账),尤其 push 下沉后的默认行为(tagged 默认)是否符合 spec。
- **真机验收**:Task 6 的 billed 探针必须真绿(问答与干活并存),这是 AC-msg-b 的 gate。
- **sync live docs**:确认 Task 7 的活文档回写完成(ARCHITECTURE §push 不再有「非可靠通道」旧叙事)。
- **距离化汇报**:向用户报完成时,给出各 task 的提交哈希 + billed 探针结果,别只说「done」。

开工前先 `list`(intercom)看同伴在改什么,`status` 设自己的任务区域(codex-broker/src/mcp + plugins/codex-subagent vendored + scenarios)。
