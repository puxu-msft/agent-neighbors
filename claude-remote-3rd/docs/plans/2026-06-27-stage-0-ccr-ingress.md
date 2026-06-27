# Stage 0 — `ingress` → `ccr-ingress` (rename + Bun unify) Implementation Plan
# 阶段 0 —— `ingress` → `ccr-ingress`（改名 + 统一 Bun）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **给执行 agent:** 必用子技能:用 superpowers:subagent-driven-development(推荐)或 superpowers:executing-plans 逐任务实施。步骤用 `- [ ]` 复选框跟踪。

**Goal / 目标:** Rename the `ingress/` member to `ccr-ingress/` and unify it on Bun, with the byte-guard self-check staying green and every consumer (`control`) rewired — no behavior change.

把 `ingress/` 成员改名为 `ccr-ingress/` 并统一到 Bun,字节守门自检保持绿、所有消费方(`control`)重新接线——零行为变更。

**Architecture / 架构:** Pure structural move. `ingress`'s internal imports are all relative (`../protocol` etc.) so they survive the directory rename untouched; only the *cross-module* references from `control` (3 files) and the package name + docs change. The data-plane absorption (ADR-016) is **deferred to Stage 2** — deleting `control/src/data-plane.mjs` now would break `control/src/server.mjs`, which still imports it until `control` migrates.

纯结构移动。`ingress` 的内部 import 全是相对路径(`../protocol` 等),目录改名后原样存活;只有来自 `control` 的*跨模块*引用(3 个文件)+ 包名 + 文档要改。数据面并入(ADR-016)**推迟到 Stage 2**——现在删 `control/src/data-plane.mjs` 会弄坏仍 import 它的 `control/src/server.mjs`(直到 `control` 迁移)。

**Tech Stack / 技术栈:** Bun, git mv, ESM relative imports.

**Spec / 规格:** [`docs/specs/2026-06-27-restructure-and-maturation.md`](../specs/2026-06-27-restructure-and-maturation.md) §3.1, §4. **Decisions:** ADR-002 (parallel pillar), ADR-007 (name + wording), ADR-011 (Bun), ADR-016 (data-plane, deferred here).

---

### Task 0.1: Move `ingress/` → `ccr-ingress/`

**Files:**
- Move: `ingress/**` → `ccr-ingress/**`

- [x] **Step 1: Verify the baseline self-check is green BEFORE moving**

Run: `cd ingress && bun test-selfcheck.mjs`
Expected: PASS (3-tier byte guard green). Record the output; it is the oracle for "no behavior change".

- [x] **Step 2: Rename the directory with git mv (preserves history)**

Run: `git mv ingress ccr-ingress`

- [x] **Step 3: Verify internal imports survived (they are all relative)**

Run: `cd ccr-ingress && bun test-selfcheck.mjs`
Expected: PASS — identical output to Step 1. If it fails, an import used an absolute/cross path; fix it to relative before continuing.

- [x] **Step 4: Commit**

```bash
git add -- ccr-ingress ingress
git commit -m "refactor: rename ingress member to ccr-ingress (ADR-007)"
```

### Task 0.2: Rename the package and Bun-ify its scripts

**Files:**
- Modify: `ccr-ingress/package.json`

- [x] **Step 1: Update name + scripts**

In `ccr-ingress/package.json`: set `"name": "ccr-ingress"` (was `ccr-third-party-ingress`); ensure every script uses `bun` (the `ingress`/`drive` scripts already do — confirm no `node ` invocation remains).

- [x] **Step 2: Verify scripts run under Bun**

Run: `cd ccr-ingress && bun test-selfcheck.mjs`
Expected: PASS.

- [x] **Step 3: Commit**

```bash
git add -- ccr-ingress/package.json
git commit -m "chore: rename ccr-ingress package, confirm Bun scripts (ADR-011)"
```

### Task 0.3: Rewire `control`'s cross-module references to `ccr-ingress`

**Files:**
- Modify: `control/src/orchestrator.mjs:14`
- Modify: `control/test-selfcheck.mjs:17,51`
- Modify: `control/scenarios/e2e-joint.mjs:14-18,26,47`

- [x] **Step 1: Rewrite the runtime import in orchestrator**

In `control/src/orchestrator.mjs`, change `'../../ingress/src/spawn.mjs'` → `'../../ccr-ingress/src/spawn.mjs'`.

- [x] **Step 2: Rewrite the test-selfcheck import + log string**

In `control/test-selfcheck.mjs`: `'../ingress/src/spawn.mjs'` → `'../ccr-ingress/src/spawn.mjs'` (line 17), and the log text `../ingress/src/spawn.mjs` → `../ccr-ingress/src/spawn.mjs` (line 51).

- [x] **Step 3: Rewrite the 5 e2e-joint imports + cert dir + error string**

In `control/scenarios/e2e-joint.mjs`, replace all `../../ingress/` with `../../ccr-ingress/` (the 5 `import` lines 14-18, the `CERT_DIR` URL line 26, and the error-message path line 47).

- [x] **Step 4: Verify control still passes (it now consumes ccr-ingress)**

Run: `cd control && bun test-selfcheck.mjs && bun scenarios/spawn-contract.mjs`
Expected: both PASS — control consumes the renamed member transparently.

- [x] **Step 5: Grep for any stray `ingress/` reference in control**

Run: `grep -rnE "(\.\./)+ingress/" control/ || echo CLEAN`
Expected: `CLEAN` (no remaining old-path references).

- [x] **Step 6: Commit**

```bash
git add -- control/src/orchestrator.mjs control/test-selfcheck.mjs control/scenarios/e2e-joint.mjs
git commit -m "refactor: rewire control to consume ccr-ingress (renamed from ingress)"
```

### Task 0.4: Update per-member doc links that point at `ingress/`

**Files:**
- Modify: `control/README.md:4,6,14,16`
- Modify: `ccr-ingress/README.md` (any self-references), and `ingress/README.md`'s old `../control/` link if present

- [x] **Step 1: Rewrite control/README links**

In `control/README.md`, replace `../ingress/` → `../ccr-ingress/` (4 occurrences: lines 4,6,14,16).

- [x] **Step 2: Fix ccr-ingress/README self-name**

In `ccr-ingress/README.md`, replace any `ingress/`-as-this-member phrasing with `ccr-ingress/`; keep cross-link `../control/` for now (control renames in Stage 2).

- [x] **Step 3: Verify no broken relative links to the old name remain in these two files**

Run: `grep -rnE "\]\((\.\./)*ingress/" ccr-ingress/README.md control/README.md || echo CLEAN`
Expected: `CLEAN`.

- [x] **Step 4: Commit**

```bash
git add -- control/README.md ccr-ingress/README.md
git commit -m "docs: update member README links for ccr-ingress rename"
```

> **Note / 注:** The top-level README mermaid + links, `docs/roles.md`, `ROADMAP.md`, `CHANGELOG.md`, and the root `package.json` description still say `ingress`. They are rewritten in **Stage 5** (doc-surface migration), once all three members have their final names, to avoid touching the same top-level files repeatedly. This is intentional, not an omission.
>
> 顶层 README mermaid + 链接、`docs/roles.md`、`ROADMAP.md`、`CHANGELOG.md`、根 `package.json` 描述仍写 `ingress`。它们在 **Stage 5**(文档面迁移)统一重写——等三个成员都定名后再动,避免反复改同一批顶层文件。这是有意为之、非遗漏。

### Stage 0 exit criteria / 退出判据

- [x] `cd ccr-ingress && bun test-selfcheck.mjs` green (byte-identical to baseline).
- [x] `cd control && bun test-selfcheck.mjs && bun scenarios/spawn-contract.mjs` green.
- [x] `grep -rnE "(\.\./)+ingress/" control/ ccr-ingress/` returns nothing.
- [x] One data plane exists in code under `ccr-ingress/`; `control/src/data-plane.mjs` still present (its removal is Stage 2, ADR-016).
