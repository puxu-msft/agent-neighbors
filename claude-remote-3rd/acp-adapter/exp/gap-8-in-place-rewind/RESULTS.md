# POC — gap-8 in-place rewind (`resumeSessionAt` truncation)

> 文档约定：英文一段 + 中文一段交叉双语(用户母语中文)。代码标识符保持英文。

## Question / 问题

The shipped gap-8 core is fork-to-new (`forkSession({upToMessageId})`). In-place rewind —
truncating the conversation in the SAME session — was gated on an open question (adversarial-review
R3): the Agent SDK's `Options.resumeSessionAt` doc only says *"only resume messages up to and
including this UUID"*, which could be a read-window rather than a real truncation. Does resuming with
`resumeSessionAt` actually DISCARD the turns after that point, so the next prompt branches from there?

已交付的 gap-8 核心是 fork-to-new(`forkSession({upToMessageId})`)。in-place rewind —— 在**同一**会话里截断对话 —— 此前卡在一个未决问题(对抗复审 R3):Agent SDK 的 `Options.resumeSessionAt` 文档只说「resume 到某 uuid 为止」,这可能只是个读取窗口、未必真截断。用 `resumeSessionAt` resume 时,它到底会不会**丢弃**该点之后的轮次、让下一个 prompt 从那里分叉?

## Method / 方法

Drive the RAW SDK `query()` directly (not our ACP layer) for a 3-turn memory probe, isolated config +
intercom namespace:

直接驱动**原始** SDK `query()`(不经我们的 ACP 层)做一个 3 轮记忆探针,隔离 config + intercom namespace:

- **T1**: "Remember BANANA" → capture session id + T1's assistant `uuid`.
- **T2**: "Remember ELEPHANT" → `resume(T1)`.
- **T3**: "List the words" → `resume(T1)` + `resumeSessionAt = T1's assistant uuid`.
- If `resumeSessionAt` truncates, T3 sees only T1 → knows BANANA, NOT ELEPHANT. If not, T3 knows both.

Re-runnable: `bun exp/gap-8-in-place-rewind/poc.ts` (from `claude-remote-3rd/acp-adapter/`; needs a logged-in `claude`).

可复跑:`bun exp/gap-8-in-place-rewind/poc.ts`(在 `claude-remote-3rd/acp-adapter/` 下;需登录的 `claude`)。

## Result / 结果

**`resumeSessionAt` TRUNCATES.** T3 (resumed at T1's assistant uuid) answered **`BANANA`** — it knows
the T1 word but NOT the T2 word (ELEPHANT). The turns after the resume point were genuinely discarded.

**`resumeSessionAt` 会截断。** T3(在 T1 的 assistant uuid 处 resume)回答 **`BANANA`** —— 它知道 T1 的词、但**不知道** T2 的词(ELEPHANT)。resume 点之后的轮次被真实丢弃了。

```
T1 session=4f35c5d1-… assistantUuid=da59d4e7-…   text="OK"
T2 assistantUuid=c7cea59a-…                       text="OK"
T3 (resume T1 + resumeSessionAt=da59d4e7-…)        text="BANANA"
=> knows BANANA (T1): true ; knows ELEPHANT (T2): false  =>  TRUNCATES
```

## Conclusion / 结论

In-place rewind via `resumeSessionAt` is **FEASIBLE** — it is a true conversation truncation, not a
read-window. The earlier "unverified semantics" risk (R3) is resolved empirically.

经 `resumeSessionAt` 的 in-place rewind **可行** —— 它是真正的对话截断,而非读取窗口。此前「语义未验证」的风险(R3)已由实验坐实。

**Next (to ship it):** wire `session/resume` (or `session/fork` with a same-session flag) to read
`_meta.claudeCode.rewind.{messageId}`, resolve it via the per-session map to the assistant uuid, arm a
one-shot `session.resumeAt`, and have the next `prompt()` pass `options.resumeSessionAt`. The session
manager already has the resolution + arming substrate (the `resumeAt` field was removed from the
fork-core commit precisely so it lands with this wiring + its own test). The keying matches: the map
stores the assistant `msg_…` → SDK uuid, and `resumeSessionAt` consumes the assistant uuid (confirmed
here).

**下一步(若要交付):** 把 `session/resume`(或带同会话标志的 `session/fork`)接成读 `_meta.claudeCode.rewind.{messageId}`,经 per-session 映射解析成 assistant uuid,武装一个一次性 `session.resumeAt`,让下一个 `prompt()` 传 `options.resumeSessionAt`。会话管理器已有解析与武装的底子(`resumeAt` 字段当初从 fork-core 提交里移除,正是为了和这套接线 + 它自己的测试一起落地)。键也对得上:映射存的是 assistant `msg_…` → SDK uuid,而 `resumeSessionAt` 消费的正是 assistant uuid(本次已确认)。
