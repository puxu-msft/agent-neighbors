# Kick-off template — how to write a kick-off prompt / Kick-off 模板 —— 如何写 kick-off 提示词

> **What a kick-off is / kick-off 是什么.** A kick-off prompt is **a new session's complete initial instructions** for executing a plan (CLAUDE.md: `spec → TDD Plan + Kick-off prompt → review → commit`, then `Pick a kick-off → implement → review → commit`). The new session **cannot see this conversation** — the kick-off + the files it points at are ALL it has. A kick-off is not a summary; it is a self-sufficient launch pad.

> kick-off 提示词是**新会话执行一个 plan 的完整初始指令**(CLAUDE.md:`spec → TDD Plan + Kick-off prompt → 复审 → 提交`,然后 `挑一个 kick-off → 实现 → 复审 → 提交`)。新会话**看不到本对话**——kick-off + 它指向的文件就是它的全部。kick-off 不是摘要,是一个自足的发射台。

> **How to use this template / 怎么用.** Copy this file to the docs dir that OWNS the work — `docs/plans/<date>-<slug>-kickoff.md` for repo-wide work, or `<module>/docs/<slug>-kickoff.md` for a sub-project (e.g. the long-lived-query kick-off lives in `acp-adapter/docs/`). Then fill every `‹placeholder›` and delete every `<!-- guidance -->` comment and any section marked *(omit if N/A)*. Keep the two-layer shape: **narrative context** (for the human reading the doc) wrapping a **paste-ready block** (the literal text the new session receives). Run the **Author self-check** (bottom) before committing — a kick-off with a stale pointer wastes the new session's whole ramp-up.

> 复制本文件到**拥有**这项工作的 docs 目录——repo 级工作放 `docs/plans/<日期>-<slug>-kickoff.md`,子项目放 `<module>/docs/<slug>-kickoff.md`(如 long-lived-query kick-off 在 `acp-adapter/docs/`）。填掉每个 `‹占位符›`、删掉每个 `<!-- 指引 -->` 注释与任何标 *(不适用则删)* 的段。保持两层结构:**叙事上下文**(给读文档的人)包裹一个**可粘贴块**(新会话收到的字面文本)。提交前跑底部的**作者自检**——一个坏指针能废掉新会话整个 ramp-up。

---

# Kick-off — ‹feature name: what + the one-line why› / Kick-off —— ‹特性名:做什么 + 一句话为什么›

<!-- Title = scannable identity. Include the load-bearing distinction if the feature turns on one (e.g. "task-scoped", "long-lived", "in-process"). -->

> **What this is / 这是什么.** A kick-off for a NEW session to implement ‹the plan/spec›: [`‹path/to/spec-or-plan.md›`](‹relative-path›). ‹One sentence on the split: the spec is *what & why*; this kick-off is *how to start*.› **The new session should ‹write a plan first | go straight to Phase 1›** per the repo's `spec → plan → exec` discipline.

> ‹中文镜像。›

## Current state / 当前状态

<!-- Ground truth the new session needs to NOT rebuild what exists and NOT trust what's stale. Be specific: commit hashes, what's green, what's reused-unchanged, what's greenfield. This is where "don't reinvent" lives. -->

‹What is already on `main` and green (with commit hashes) that this work REUSES or BUILDS ON — name the files/functions and say "do not modify" where true.›

‹What does NOT exist yet (the greenfield surface this session creates).›

‹Any in-flight caveat: a peer is editing X; a prior attempt left Y; a doc says Z but the code says W — reconcile before trusting.›

‹中文镜像。›

## Paste-ready kick-off prompt / 可粘贴的 kick-off 提示词

<!-- THE deliverable. This block must be SELF-SUFFICIENT: the new session has only this text + the files it names. No reference to "the conversation", "as discussed", "above". Every claim a pointer or a locked fact. Keep it a ```text block so it copies verbatim. -->

```text
You are ‹implementing | continuing› ‹feature› in /home/xp/src/neighbors — a SHARED,
multi-session, Bun-native git repo (other Claude sessions may work here concurrently;
honour the SHARED-REPO git discipline below).

THE GOAL: ‹2–4 sentences: what you are building, the load-bearing property, and how it
fits the existing system (which module/face/layer). State the differentiator so the
session doesn't accidentally rebuild a coarser version.›

CWD CONVENTION: run all `bun`/`git` from `‹claude-remote-3rd/<module>/›`; paths below
are relative to the neighbors repo ROOT (i.e. `‹module/...›` from the root, bare
`src/...`/`test/...` from INSIDE `‹module/›`).

READ, IN ORDER, BEFORE ‹WRITING ANY PLAN OR CODE | TOUCHING CODE›:
  1. ‹the spec/plan-of-record — the authoritative what & why; name the sections that matter›
  2. ‹this kick-off (current state)›
  3. ‹the code you REUSE UNCHANGED (read, do not modify) — file + the specific functions +
     LINE NUMBERS for load-bearing spots; say what each is for›
  4. ‹the REFERENCE(s) — prior art / a pattern to follow / a stock source to port
     (if a stock source: mark it read-only, "DO NOT vendor or commit")›
  5. ‹test scaffolding you extend — the selfcheck/tier file, the fake pattern, the E2E slot›

LOCKED DECISIONS (from the ‹spec/plan›; do not relitigate):
  - ‹Each already-settled choice, stated as an imperative + its one-line reason. These are
    the "don't wander off" rails. Include the rejected alternatives that look tempting.›
  - ‹...›

OPEN DECISIONS the ‹PLAN | session› must settle (flag + resolve with an adversarial reviewer BEFORE coding):  <!-- (omit if the plan already settled everything; most non-trivial kick-offs have at least one) -->
  #1 [mark LOAD-BEARING ones] ‹The real fork in the road, both options named, with the axis
     that decides it. Do NOT pre-decide here if the spec left it open — name it as a decision.›
  #2 ‹...›

‹DOMAIN›-CORRECTNESS INVARIANTS (the safety net ‹the tests | the billed E2E› can't fully cover):
  <!-- Rename to the domain (CONSUMER-, WIRE-, GATE-...). These are the subtle "get this exactly
       right or it silently breaks" facts — the ones a reviewer caught or a probe confirmed. -->
  - ‹Invariant stated as MUST / MUST NOT, with the failure mode if violated + a file:line anchor.›
  - ‹...›

TASK — ‹write the PLAN first, then implement in phases | do Phase X first, then Y›
(each phase: ‹$0 tier green› + pathspec commit):
  Phase 0  ‹Plan-of-record off the spec (resolve the OPEN DECISIONS) → adversarial review →
           two-sided closure → commit the plan.›   <!-- omit if a plan-of-record already exists -->
  Phase 1  ‹smallest shippable slice + its test + its commit›
  Phase 2  ‹...›
  Phase N  ‹Living docs: flip spec Status Draft→Accepted / write an ADR; update README, ROADMAP,
           CHANGELOG, the docs index. (Completion is not done until the living docs reflect it.)›

SHARED-REPO GIT DISCIPLINE (this repo is edited by parallel sessions):
  - Stage with EXACT pathspec only: `git add -- <paths>` / `git commit -- <paths>`. NEVER
    `git add -A`/`-am`/`reset --hard`/`clean -f`/bare `git stash -u` (they sweep or destroy
    peers' uncommitted WIP).
  - Before each commit: `git diff --cached --name-status` — the staged set must contain ONLY your files.
  - Conventional commits; commit each green phase; don't let a red/half tree block others.
  - VERIFY every git write with an independent minimal command (`git log -1 --format=%h%x20%s`) —
    never trust the commit echo. Write commit messages to /tmp/msg-*.txt and `git commit -F`.
  - BILINGUAL DOCS: any doc you write or update follows the repo's convention — English paragraph
    first, then a CN mirror (code blocks / commands need not be translated).

VERIFY (per phase + at the end):
  - ‹the $0 check that must stay green (name the command) + any sibling suites this must not break›
  - ‹the billed/live proof, run once, gated (how to gate it, rough cost)›
  - Adversarial review at each phase boundary + a merged-state closeout review before "done";
    two-sided closure (return to the SAME reviewer to confirm AGREED-RESOLVED), never self-certify.

DONE = (a.k.a. EXIT CRITERIA) ‹the explicit finish line: all phases committed + all tiers green + the
billed proof passed + living docs updated + closeout review closed. State it so "done" is not a judgment call.›
```

## Notes for the orchestrator / 给协调者的话

<!-- OUTSIDE the paste block: judgment for the HUMAN who dispatches the session, not imperatives for
     the session. Highlight the biggest risk, the one decision that dominates, what NOT to cargo-cult.
     Keep short — 3–6 bullets or a short paragraph. This is where "here's what I'd watch" goes. -->

- ‹The single biggest risk / the decision that dominates the design / the tempting-but-wrong path.›
- ‹What must NOT be cargo-culted from the reference (the part that looks reusable but isn't).›
- ‹The one test/proof that actually validates the load-bearing claim (so it isn't skipped).›

‹中文镜像。›

---

<!-- ============================================================================
     AUTHOR SELF-CHECK — run before committing the kick-off. DELETE this whole
     block in the finished kick-off (it is guidance for the author, not content
     for the new session). A kick-off's dominant failure mode is a STALE POINTER.
     ============================================================================ -->

## Author self-check (delete before commit) / 作者自检（提交前删）

**Pointers are the #1 failure mode — verify every one against ground truth:**
- [ ] The CWD CONVENTION line is correct: `cd` to the stated module dir, then confirm each root-relative READ path resolves AND each bare `src/…`/`test/…` path resolves from inside the module. **A wrong convention line silently breaks every pointer while individual `ls` checks may still pass** — check this FIRST.
- [ ] Every file path in the paste block exists (`ls` each, from the vantage the convention line states).
- [ ] Every LINE NUMBER cited is still accurate (`grep -n` the symbol; line-drift is silent).
- [ ] Every commit hash still resolves and says what you claim (`git show <hash> --stat`).
- [ ] Every cross-doc link resolves FROM THE KICK-OFF'S OWN DIRECTORY (relative paths bite — resolve each from where the kick-off file sits: e.g. a kick-off in `docs/plans/` links a decision as `../decisions/…`, a sibling spec as `../specs/…`; a kick-off nested in `<module>/docs/` reaching an umbrella doc needs `../../../docs/…`).
- [ ] The spec/plan you point at links BACK to this kick-off (bidirectional discoverability).

**Self-sufficiency — the block must stand alone:**
- [ ] No reference to "the conversation", "as we discussed", "above/below", or anything the new session can't see.
- [ ] A reader with ONLY the paste block + the named files could start. (Read it as if you knew nothing else.)
- [ ] LOCKED vs OPEN is honest: nothing marked LOCKED is actually still undecided; nothing genuinely open is smuggled in as locked.
- [ ] Each `reuse-unchanged` / `do-not-modify` file is unchanged since you read it (re-`git show`/hash it per file, not just repo-wide) — line numbers drift when a peer edits it.

**Content quality:**
- [ ] The load-bearing invariants are the ones a reviewer/probe actually caught — not generic advice.
- [ ] The phasing genuinely decomposes into independently-green, independently-committable slices (each phase's test is real and passes on its own — "commit each green phase" is only true if the phases are actually separable).
- [ ] The biggest reuse risk is named in Notes-for-orchestrator (what looks reusable but isn't).
- [ ] DONE is an explicit, checkable finish line, not a vibe.
- [ ] Bilingual: every narrative paragraph + the Notes have a CN mirror; the paste block may stay English-only (it's operational text) but its intent is mirrored in the surrounding CN, AND the block itself tells the executing session the bilingual-docs policy for the docs it will write.
- [ ] Registered in the relevant docs index — [`docs/plans/README.md`](../README.md) for repo-wide work, or the sub-project's README / plans index for sub-project work (mark NOT-yet-executed if the spec is still Draft).

**指针是头号失败模式——逐条对 ground truth 核实:** **先查 CWD 约定行是否正确**(`cd` 到所述 module 目录、确认每个 root-relative READ 路径 + 每个 module 内 `src/…` 路径都解析——约定行错了会静默废掉每个指针、而单个 `ls` 可能仍通过);每个文件路径存在(从约定行所述视角 `ls`);每个行号仍准(`grep -n` 符号、行漂移是静默的);每个 commit hash 仍解析且如你所述(`git show --stat`);每个跨文档链接从 kick-off 自己的目录解析(相对路径会咬人——`docs/plans/` 里的 kick-off 链 decision 用 `../decisions/…`、链兄弟 spec 用 `../specs/…`;嵌在 `<module>/docs/` 里够 umbrella doc 用 `../../../docs/…`);spec/plan 反链回本 kick-off。**自足性——块必须独立成立:** 无「本对话/如上所述/上文下文」等新会话看不到的引用;只凭块 + 具名文件就能起步;LOCKED vs OPEN 诚实;每个 reuse-unchanged 文件自你读后未变(逐文件 hash、非仅仓库级——同伴改它会让行号漂)。**内容质量:** 承重不变量是复审/探针真抓到的、非泛泛建议;分阶段真能拆成各自绿、各自可提交的切片;最大复用风险写进 Notes;DONE 是显式可核的终点线;双语(叙事 + Notes 有 CN 镜像、块可英文但周围 CN 镜像其意图、且块内告知执行会话双语文档政策);已在相关 docs 索引登记(repo 级进 plans/README、子项目进其 README/plans 索引;spec 仍 Draft 则标未执行)。
