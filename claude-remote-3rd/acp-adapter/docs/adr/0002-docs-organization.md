# ADR 0002 — Documentation organization & conventions / 文档组织与约定

Status: accepted · Date: 2026-07-09 · Supersedes the ad-hoc flat `docs/` layout.

状态：已接受 · 日期：2026-07-09 · 取代先前临时的扁平 `docs/` 布局。

## Context / 背景

`docs/` had grown flat: each feature's spec / plan / kickoff / review sat next to the cross-cutting living docs; `plan.md` was doing triple duty (implementation plan + roadmap + backlog); and generic names (`spec.md`, `plan.md`, `design.md`) collided with feature-level namesakes. There was no stated rule for telling a current living doc from a historical per-round snapshot, nor for which language a doc should be in.

`docs/` 长成了扁平一片：每个特性的 spec / plan / kickoff / review 与跨特性活文档混在一起；`plan.md` 身兼三职（实现计划 + 路线图 + backlog）；通用名（`spec.md`、`plan.md`、`design.md`）又与特性级同名文件撞名。既没有区分「当前活文档」与「历史每轮快照」的规则，也没有约定文档该用哪种语言。

## Decision / 决策

The user chose a **hybrid** organization (feature clusters + top-level living docs), recorded here so it is not re-litigated. The operational how-to lives in [`../README.md`](../README.md); this ADR records the *why*.

用户选择了**混合**式组织（特性聚类 + 顶层活文档），记录于此以免反复重议。操作层面的 how-to 在 [`../README.md`](../README.md)；本 ADR 记录*为什么*。

1. **Feature clusters + cross-cutting living docs at root.** Each feature's docs live in `docs/<feature>/`; product-wide living docs (ROADMAP, CHANGELOG, deferred-backlog, the reference docs) stay at `docs/` root. `adr/` and `guide/` are unchanged. / **特性聚类 + 跨特性活文档留根。** 每个特性的文档在 `docs/<feature>/`；产品级活文档（ROADMAP、CHANGELOG、deferred-backlog、参考文档）留在 `docs/` 根。`adr/` 与 `guide/` 不动。
2. **Product-altitude masters are `overview-{spec,design,plan}.md`.** The `overview-` prefix disambiguates them from feature-level `spec.md`/`design.md`/`plan.md`. / **产品高度总纲用 `overview-{spec,design,plan}.md`。** `overview-` 前缀与特性级 `spec.md`/`design.md`/`plan.md` 消歧。
3. **Separate the axes.** ROADMAP = milestone status; CHANGELOG = dated delivery history; `overview-plan.md` = the per-stage "how"; deferred-backlog = optional follow-ups; `overview-spec.md` = what/why. No single doc carries more than one axis. / **分离各轴。** ROADMAP = 里程碑状态；CHANGELOG = 带日期交付史；`overview-plan.md` = per-stage「怎么做」；deferred-backlog = 可选跟进项；`overview-spec.md` = what/why。任何一份文档不身兼多轴。
4. **`guide/` is the primary, user-facing documentation.** acp-adapter treats the categorized [`guide/`](../guide/README.md) as its best doc surface (user-facing first); the current "what/where" architecture view lives there as [`guide/architecture.md`](../guide/architecture.md) rather than in a separate top-level `ARCH.md`. The `overview-*` / feature docs are the engineering-facing companions. / **`guide/` 是首要的、面向用户的文档。** acp-adapter 以分类的 [`guide/`](../guide/README.md) 为最佳文档面（面向用户优先）；当前「是什么/在哪」的架构视图就放在 [`guide/architecture.md`](../guide/architecture.md)，而非另建顶层 `ARCH.md`。`overview-*` 与特性文档是面向工程的伴随件。
5. **Three doc roles, told by name + location.** *Living authority* = un-dated stable name (`design.md`/`as-built.md`/`spec.md`/`plan.md`), updated in place. *Per-round snapshot* = dated / round-numbered name (`*-review-<date>.md`, `review-adversarial-<n>.md`, `*-draft.md`), frozen. *Archived* = `<feature>/archive[-<date>]/`. An un-dated name means it is the current truth. / **三种文档角色，靠命名 + 位置区分。** *活文档权威* = 无日期稳定名（`design.md`/`as-built.md`/`spec.md`/`plan.md`），就地更新。*每轮快照* = 带日期/轮次名（`*-review-<date>.md`、`review-adversarial-<n>.md`、`*-draft.md`），冻结。*封存* = `<feature>/archive[-<date>]/`。无日期名即当前现状。
6. **Living docs are kept bilingual (EN + CN);** frozen snapshots may stay in whatever language they were written. / **活文档保持中英双语；** 冻结快照可保持撰写时的语言。
7. **ADRs use a unique numeric ID (`000N-<topic>.md`), not a date-ordered name;** snapshots (not ADRs) are the things that carry dates. / **ADR 用唯一数字 ID（`000N-<topic>.md`），不按日期排列；** 带日期的是快照（不是 ADR）。

## Alternatives not adopted / 未采纳的备选

- **By-artifact-type only** (`docs/{spec,plan,design,reviews}/`, per the user-level default model): rejected as the primary axis because it fragments each feature's tightly-coupled story across type dirs; the strong per-feature clustering here reads better grouped. (Type-dir organization remains a documented fallback for projects without strong clustering.) / **纯按产物类型**（`docs/{spec,plan,design,reviews}/`，用户级默认模型）：不作主轴，因为它把每个特性紧耦合的故事拆散到各类型目录；本项目特性聚类强、聚在一起更易读。（按类型仍是无强聚类项目的备选。）
- **Keeping generic `spec.md`/`plan.md`/`design.md` at root** (path already disambiguates): rejected in favor of the explicit `overview-` prefix so a bare mention or editor tab is unambiguous. / **在根保留通用名**（路径已消歧）：改用显式 `overview-` 前缀，使裸提及或编辑器标签也无歧义。
- **Full alignment to the user-level default model** (e.g. `plan-kickoff.md`, `spec-review.md`, `archive-<date>/` for every snapshot): only selectively adopted — the user-level org section is advisory ("follow the project's established rules and the user's choices"), so the existing per-round-descriptive names (`review-adversarial-1.md` etc.) are kept. / **全面对齐用户级默认模型**（如 `plan-kickoff.md`、`spec-review.md`、每个快照都进 `archive-<date>/`）：只择优采纳——用户级组织那节是 advisory（「以项目既定规则与用户选择为准」），故保留现有的按轮次描述性命名（`review-adversarial-1.md` 等）。

## Consequences / 后果

- Moving/renaming docs breaks inbound links repo-wide; each such change requires a link migration + a link-resolution check (done for the reorg and the `overview-*` rename). / 移动/改名会波及全仓入站链接；每次都需链接迁移 + 解析校验（重构与 `overview-*` 改名均已做）。
- Cross-file term consistency is now a stated bar (e.g. `parity` → 对齐 not 奇偶; `altitude` → 高度 uniformly). / 跨文件术语一致性成为明文要求（如 `parity` → 对齐 而非 奇偶；`altitude` 统一 高度）。
- Text formatting follows the project's text-formatting convention (see [root CLAUDE.md](../../../../CLAUDE.md) and the user-level rules): half-width `/` and technical tokens in Chinese prose, full-width `，。：；？！（）`, and no hard-wrapping. / 文字格式遵循项目的文字格式化约定（见 [仓库根 CLAUDE.md](../../../../CLAUDE.md) 与用户级规则）：中文散文里半角 `/` 与技术 token、全角 `，。：；？！（）`、绝不硬折行。
- New doc-organization decisions are recorded as further ADRs (this file sets the precedent that even a documentation decision gets an ADR). / 新的文档组织决策以后续 ADR 记录（本文确立先例：连文档类决策也建 ADR）。
