# Docs — claude-acp / 文档说明与约定

The index + conventions for this `docs/` tree: where to start, how it's organized, and the naming that lets you tell **current living docs** from **historical per-round snapshots** at a glance. Read this before adding docs for a new feature or a new iteration of an existing one.

本 `docs/` 目录的索引 + 约定：从哪读起、如何组织、以及一眼区分**当前活文档**与**历史每轮快照**的命名。给某个新特性、或既有特性的新一轮迭代加文档前，先读本文。

## Start here / 从这里开始

**[`guide/`](guide/README.md) is this project's primary, user-facing documentation** — the best doc surface; start there to *use* the adapter. The rest is engineering-facing.

**[`guide/`](guide/README.md) 是本项目首要的、面向用户的文档**——最佳文档面；想*使用*适配器就从它读起。其余是面向工程的。

| Want to… / 想要… | Go to / 去 |
|---|---|
| Use the adapter (deploy, config, features) | [`guide/`](guide/README.md) — incl. [`guide/architecture.md`](guide/architecture.md) |
| See what shipped / what's next | [`ROADMAP.md`](ROADMAP.md) · [`CHANGELOG.md`](CHANGELOG.md) · [`deferred-backlog.md`](deferred-backlog.md) |
| Understand the whole product | [`overview-spec.md`](overview-spec.md) (what/why) · [`overview-design.md`](overview-design.md) (forms) · [`overview-plan.md`](overview-plan.md) (how) |
| The `_meta` contract | [`meta-schema-reference.md`](meta-schema-reference.md) · [`enrichment-encoding.md`](enrichment-encoding.md) |
| A feature's full story | `docs/<feature>/` (e.g. [`ws-http-server/`](ws-http-server/design.md), [`governance/`](governance/design.md)) |
| Why a decision was made | [`adr/`](adr/0001-fork-mapping-core.md) |

## Layout / 目录结构

Two tiers. The full tree is in the [`README`](../README.md) *Layout* section.

两层。完整目录树见 [`README`](../README.md) 的 *Layout* 一节。

- **Cross-cutting living docs at `docs/` root** — the product-wide authorities: `overview-spec.md` (the overall spec, what/why), `overview-plan.md` (the multi-stage plan, how across all stages), `overview-design.md` (the A/B/C delivery-forms design), plus [`ROADMAP.md`](ROADMAP.md) (milestone status), [`CHANGELOG.md`](CHANGELOG.md) (dated history), [`deferred-backlog.md`](deferred-backlog.md) (follow-ups), and the reference docs (`enrichment-encoding.md`, `meta-schema-reference.md`, `official-adapter-analysis.md`, `managed-agents-and-acp.md`, `implementation-prompts.md`). `adr/` = decision records; `guide/` = the categorized user guide.
- **Per-feature clusters `docs/<feature>/`** — each feature's own `design.md` / `spec.md` / `plan.md` / `kickoff.md` / `as-built.md` / review snapshots, grouped so a feature's whole story is one directory.

- **跨特性活文档在 `docs/` 根**——产品级权威：`overview-spec.md`（总规格，what/why）、`overview-plan.md`（多阶段总计划，how）、`overview-design.md`（A/B/C 交付形态设计），外加 [`ROADMAP.md`](ROADMAP.md)（里程碑状态）、[`CHANGELOG.md`](CHANGELOG.md)（带日期历史）、[`deferred-backlog.md`](deferred-backlog.md)（跟进项），以及参考文档（`enrichment-encoding.md`、`meta-schema-reference.md`、`official-adapter-analysis.md`、`managed-agents-and-acp.md`、`implementation-prompts.md`）。`adr/` = 决策记录；`guide/` = 分类用户指南。
- **各特性子目录 `docs/<feature>/`**——每个特性自己的 `design.md` / `spec.md` / `plan.md` / `kickoff.md` / `as-built.md` / 复审快照，聚在一起，一个特性的全部故事就在一个目录里。

> **Why `overview-*` at root vs `<feature>/*`?** The root `overview-{spec,plan,design}.md` are the *product-altitude* masters spanning every feature; a feature's `spec.md`/`plan.md`/`design.md` are its *feature-altitude* elaboration. Same base word, different tier — the `overview-` prefix and the path disambiguate.
>
> **为何根用 `overview-*`、特性用 `<feature>/*`？** 根的 `overview-{spec,plan,design}.md` 是横跨所有特性的*产品高度*总纲；特性里的 `spec.md`/`plan.md`/`design.md` 是它的*特性高度*细化。同一基词、不同层级——`overview-` 前缀与路径消歧。

## Three doc roles (the key to multi-iteration) / 三种文档角色（多轮迭代的关键）

A feature built over several rounds accumulates plans, kickoffs, and reviews. Keep them navigable by classifying every doc into one of three roles — **by name and location, not by memory**:

一个跨多轮建成的特性会攒下一堆 plan、kickoff、review。把每份文档归入三种角色之一来保持可导航——**靠命名与位置，而非靠记忆**：

| Role / 角色 | Name & location / 命名与位置 | Updated? / 如何更新 | Examples / 例 |
|---|---|---|---|
| **Living authority** / 活文档（当前权威） | stable, **un-dated** name at the feature root — `design.md` · `spec.md` · `as-built.md` · `plan.md` | **updated in place** each round to reflect current truth | `steering-setmodel/as-built.md`, `ws-http-server/design.md` |
| **Per-round snapshot** / 每轮快照（历史） | **dated / phased / round-numbered** name — `*-review-<date>.md` · `review-adversarial-<n>.md` · `phase-<x>-*.md` · `*-draft.md` | **frozen** — never edited after that round | `steering-setmodel/spec-review-2026-07-07.md`, `long-lived-query/review-consensus-3.md` |
| **Superseded / archived** / 被取代（封存） | moved to `<feature>/archive/` (or `<feature>/archive-<date>/` for a dated snapshot) with a top banner | archived, not deleted | (per the repo's archive convention) |

**Rule of thumb / 一眼辨认铁律:** an **un-dated stable name** (`design.md`, `as-built.md`, `spec.md`, `plan.md`) is the **living** doc — read it for current truth. Anything with a **date**, a `-r<n>`/`-adversarial-<n>`/`-consensus-<n>`, a `-draft`, a `phase-<x>-` prefix, or living under `archive/` is a **historical** snapshot — read it only to trace how you got here.

**一眼辨认铁律:** **无日期的稳定名**（`design.md`、`as-built.md`、`spec.md`、`plan.md`）是**活文档**——读它知现状。带**日期**、带 `-r<n>`/`-adversarial-<n>`/`-consensus-<n>`、带 `-draft`、带 `phase-<x>-` 前缀、或在 `archive/` 里的，都是**历史快照**——只为追溯来路。

**Language / 语言:** **living docs are kept bilingual** — an English paragraph immediately followed by its Chinese translation, English first (code blocks / tables / commands stay untranslated). Frozen per-round snapshots may stay in whatever language they were written; the un-dated living authority is the one held to the bilingual bar. See the project convention in the [root CLAUDE.md](../../../CLAUDE.md).

**语言:** **活文档保持中英双语**——一段英文，紧跟其中文译段，英文在先（代码块/表格/命令不译）。冻结的每轮快照可保持其撰写时的语言；受双语标准约束的是无日期的活文档权威。项目约定见[仓库根 CLAUDE.md](../../../CLAUDE.md)。

## The ledger header / 台账头

Each multi-round feature's **living doc** carries a short header — a status line plus (optionally) a table linking each round's artifacts and one line on what it delivered. Several features already do this (the `AS-BUILT` / `STATUS: SHIPPED` banners on `form-b-shim/design.md`, `governance/plan.md`, `ws-http-server/design.md`). The header is the single place that says **which doc is current** and **what each round did** — so opening the feature directory answers "what's the truth now, and where's the history?" without reading everything.

每个多轮特性的**活文档**顶部放一个短头——一行状态，外加（可选）一张表，链接各轮产物并一句话说明其交付内容。若干特性已经这么做了（`form-b-shim/design.md`、`governance/plan.md`、`ws-http-server/design.md` 顶部的 `AS-BUILT` / `STATUS: SHIPPED` banner）。这个头是**唯一**声明「哪份是当前的、每轮做了什么」的地方——于是打开特性目录就能回答「现在的现状是什么、历史在哪」，不必通读全部。

## When you finish a round / 每完成一轮时

Aligned with the repo's *completion-updates-docs* + *archive-not-delete* discipline (see [root CLAUDE.md](../../../CLAUDE.md)):

与仓库的 *completion-updates-docs* + *archive-not-delete* 纪律一致（见 [仓库根 CLAUDE.md](../../../CLAUDE.md)）：

1. **Update the living docs in place** — fold this round's outcome into `design.md`/`as-built.md`/`spec.md` (don't spawn a `design-v2.md`); refresh the ledger header. / **就地更新活文档**——把本轮结果并入 `design.md`/`as-built.md`/`spec.md`（别新开 `design-v2.md`）；刷新台账头。
2. **Freeze this round's process artifacts** — leave `kickoff` / `plan` / `review` snapshots as-written with their dated/round names; never retro-edit them. / **冻结本轮过程产物**——`kickoff` / `plan` / `review` 快照保持原样、带日期/轮次名，绝不回改。
3. **Archive whatever a full rewrite supersedes** — move the old living doc into `<feature>/archive/` (or `archive-<date>/`) with a banner pointing forward, rather than deleting it. / **整份重写取代的旧活文档**——移进 `<feature>/archive/`（或 `archive-<date>/`）加 banner 指向新版，而非删除。

For the workflow that produces these artifacts (spec → plan → kickoff → impl → review), see [`overview-plan.md`](overview-plan.md) and the repo's `spec-plan-exec-workflow` skill.

产出这些产物的工作流（spec → plan → kickoff → impl → review）见 [`overview-plan.md`](overview-plan.md) 与仓库的 `spec-plan-exec-workflow` skill。
