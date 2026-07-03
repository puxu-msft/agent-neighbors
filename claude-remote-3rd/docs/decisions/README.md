# Decisions / 决策记录

Dedicated home for the **explicit design decisions** behind `claude-remote-3rd`. Decisions are recorded as ADRs; the **stability vs. churn** of each is a first-class audit signal and a roadmap input (a decision that keeps being revised marks an unstable design area; one that holds is trusted foundation).

`claude-remote-3rd` 背后**显式设计决策**的专属之家。决策以 ADR 记录；每条的**稳定 vs 反复**是一等审核信号与路线图输入（反复被修订的决策标记不稳定设计区；站得住的是可信地基）。

## Records / 记录

- [`2026-06-27-restructure-and-maturation.md`](2026-06-27-restructure-and-maturation.md) — the restructure (`ingress`/`control`/`sessions` → `ccr-ingress`/`rc-bridge`/`managed-agents-api`) and maturation to a preliminary-mature, durable third-party remote stack. 15 ADRs + a stability dashboard. / 重构（`ingress`/`control`/`sessions` → `ccr-ingress`/`rc-bridge`/`managed-agents-api`）与成熟化为初步成熟、持久的第三方远端栈。15 条 ADR + 稳定性仪表盘。
- [`2026-06-29-production-hardening.md`](2026-06-29-production-hardening.md) — production hardening (observability / perimeter / persistence performance), Role-4-preserving. ADR-017…020; supersedes the "not production" non-goal of ADR-013 (its durability bar unchanged). / 生产硬化（可观测 / 周界 / 持久化性能），保留 Role-4。ADR-017…020；取代 ADR-013「非生产」非目标（其durability门槛不变）。
- [`2026-06-30-form-c-mcp-scope.md`](2026-06-30-form-c-mcp-scope.md) — Form C (the ACP adapter drives `managed-agents-api` as a backend; the permission/custom-tool control plane is built into the local MA backend) + the MCP scope ceiling. ADR-021…022; ADR-022 declines raw `mcpServers` passthrough in favour of curated capability wrappers. / Form C（ACP adapter 以 `managed-agents-api` 为后端;权限/自定义工具控制平面补建进本地 MA 后端）+ MCP 范围上限。ADR-021…022；ADR-022 拒绝裸 `mcpServers` 透传、改用精选能力包装。
- [`2026-06-30-ma-sqlite-persistence.md`](2026-06-30-ma-sqlite-persistence.md) — `managed-agents-api` persistence on embedded SQLite (Phase 1 of the prod-readiness spec): durable across restart, ULID ids, boot reconciliation of orphaned sessions. ADR-023; supersedes ADR-020's jsonl+catalog *mechanism* (ADR-013's synchronous-durability *bar* preserved). / `managed-agents-api` 持久化改嵌入式 SQLite（prod-readiness spec 第一阶段）：扛得住重启、ULID id、孤儿 session 的 boot 对账。ADR-023；取代 ADR-020 的 jsonl+catalog *机制*（保留 ADR-013 同步 durability *门槛*）。
- [`2026-07-03-rc-bridge-redis-work-queue.md`](2026-07-03-rc-bridge-redis-work-queue.md) — `rc-bridge`'s lease-reclaim work queue becomes a pluggable port with an **opt-in Redis backend** (List+ZSET+Lua) beside the in-memory default, for multi-process queue sharing. ADR-024; not a contradiction of ADR-023 (memory stays default; Redis is opt-in, nothing durability-critical). / `rc-bridge` 的租约回收工作队列做成可插拔端口，在内存默认外增 **opt-in Redis 后端**（List+ZSET+Lua），供多进程共享队列。ADR-024；不与 ADR-023 矛盾（内存仍默认；Redis opt-in、无 durability-关键数据）。
- [`2026-07-03-managed-agents-api-redis-sse.md`](2026-07-03-managed-agents-api-redis-sse.md) — `managed-agents-api` real-time SSE moves to per-session **Redis Streams** (cross-replica fanout + cross-replica subscribe via a relay + `Last-Event-ID` reconnect), while **SQLite stays the durable archive**. ADR-025; opt-in via `MA_REDIS_URL`, independent of ADR-024's `RC_REDIS_URL`; session ownership (POST/terminate/idle) stays owner-local (session-lifecycle #3). / `managed-agents-api` 实时 SSE 迁到 per-session **Redis Stream**（跨副本扇出 + 经 relay 跨副本订阅 + `Last-Event-ID` 重连），而 **SQLite 仍是耐久归档**。ADR-025；经 `MA_REDIS_URL` opt-in、与 ADR-024 的 `RC_REDIS_URL` 独立；会话归属（POST/terminate/idle）仍 owner-本地（session-lifecycle #3）。

## Discipline / 纪律

When a future change touches a recorded decision, **append a changelog entry and bump its revision count in the dashboard** — never silently rewrite a decision in place. New initiatives get a new dated record file listed above.

未来改动触及某记录决策时，**追加变更日志并在仪表盘累加修订计数**——绝不就地无声重写。新议题新建一份带日期的记录文件、登记在上。
