# Decision record — codex-broker thread naming (thread/name/set alias round-trip)
# 决策记录 —— codex-broker thread 命名（thread/name/set 别名回写）

**Date:** 2026-07-04 · **Status:** Accepted · **Relates to:** [`2026-07-04-codex-broker-pooling.md`](2026-07-04-codex-broker-pooling.md) ADR-028 (the thread registry + relationship modes this names). · **Convention:** bilingual, English paragraph first.

This record captures naming each app-server thread with its bound parent's alias, so `codex resume` and other app-server clients see who owns a rollout instead of an anonymous thread. The broker already persisted `alias` in its own SQLite registry but never told the app-server; this closes that one-way gap.

本记录沉淀用绑定父的别名给每个 app-server thread 命名，使 `codex resume` 及其他 app-server 客户端看到 rollout 归属、而非匿名 thread。broker 早已在自己的 SQLite 注册表存了 `alias`、却从未告知 app-server；本记录补上这条单向缺口。

---

### ADR-030 — name the thread with the bound parent's alias, in the relationship layer, best-effort
### ADR-030 —— 在 relationship 层用绑定父的别名命名 thread、best-effort

**Statement.** `session.setName(name)` issues `thread/name/set {threadId, name}` (response `{}`), fire-and-forget: a failure is logged and swallowed, never breaking the thread. The name is the **bound parent's alias**, and naming lives in the **relationship layer**, not the broker — because the broker's stored alias (`_startSubagent`'s `reg.alias`) is the broker's OWN bus id (`"codex"`), not the parent. **subagent** binds its parent lazily on the first inbound message, so it cannot name at `openThread`; it fires once, right after the bind, guarded by a one-shot `_namedThread` flag. **peer** knows `msg.from` at `openThread`, so it fires right after adopting the thread. `thread/name/updated` is added as a known NOTIFY constant but flows through as a neutral RAW event (no consumer needs a dedicated event yet).

**主张。** `session.setName(name)` 发 `thread/name/set {threadId, name}`（响应 `{}`），fire-and-forget：失败只 log 并吞掉、绝不破坏 thread。名字是**绑定父的别名**，命名住在 **relationship 层**、非 broker——因为 broker 存的 alias（`_startSubagent` 的 `reg.alias`）是 broker 自己的 bus id（`"codex"`）、非父。**subagent** 惰性在首条 inbound 绑定父，故不能在 `openThread` 命名；它在绑定后发一次，用一次性 `_namedThread` flag 守卫。**peer** 在 `openThread` 已知 `msg.from`，故 adopt thread 后即发。`thread/name/updated` 加为已知 NOTIFY 常量、但作为中立 RAW 事件流过（暂无消费者需专用事件）。

**Consequences.** Best-effort by construction — the `!name` guard neutralizes a missing alias (IntercomBus's `poll` always populates `from`, so this is defensive), and a rejecting `thread/name/set` leaves the turn/start and message-ack path untouched (Tier-12 verifies this). On **reconnect** (ADR-032), the resumed thread is re-named rather than skipped: a name is not guaranteed to survive `thread/resume`, and `setName` is idempotent, so re-naming is cheap insurance against silent name loss — the subagent reconnect re-seed sets `_namedThread=true` so the next inbound does NOT redundantly re-name, and **peer boot-/reconnect-resumed threads are re-named in `PeerRelationship`'s adopt loop** (the `openThread` path names new parents; the adopt loop covers the resume path), so the "who owns this rollout" guarantee holds for both modes. Tier-12 `name-set-contract` ($0): subagent one-shot + name===parentAlias (not broker alias), peer name===msg.from, resumed-peer re-named, best-effort survives a rejecting name/set.

**后果.** 构造上 best-effort——`!name` guard 中和缺失别名（IntercomBus 的 `poll` 恒填 `from`、此为防御），拒绝的 `thread/name/set` 不影响 turn/start 与消息 ack 路径（Tier-12 证实）。**reconnect**（ADR-032）时，resume 的 thread 重新命名而非 skip：名字不保证跨 `thread/resume` 存活、且 `setName` 幂等，故重命名是防静默丢名的廉价保险——subagent reconnect 回种设 `_namedThread=true` 使下条 inbound 不冗余重命名，且 **peer 的 boot/reconnect resume thread 在 `PeerRelationship` 的 adopt 循环里重命名**（`openThread` 路径命名新父、adopt 循环覆盖 resume 路径），故「rollout 归属」保证在两种模式都成立。Tier-12 `name-set-contract`（$0）：subagent 一次性 + name===parentAlias（非 broker 别名）、peer name===msg.from、resumed-peer 重命名、best-effort 扛住拒绝的 name/set。
