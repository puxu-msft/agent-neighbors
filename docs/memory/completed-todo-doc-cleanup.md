---
name: completed-todo-doc-cleanup
description: "After finishing a task tracked by a docs/todo/<item>.md, move/delete that doc out of todo/ and update spec/plan + other living docs, fixing all inbound links"
metadata: 
  node_type: memory
  type: feedback
  originSessionId: f5498a40-6ce2-4ebd-a98d-6ce4c4b8a258
---

User rule (2026-07-03, `claude-remote-3rd` / neighbors monorepo): when a task tracked by a `docs/todo/<item>.md` candidate doc is completed, **move that doc OUT of `todo/` (delete it — `todo/` holds only pending candidates), and update the spec/plan and other living docs** so they reflect the shipped reality rather than leaving a stale "todo".

**Why:** `todo/` is a pending-work list. Leaving a finished item there (even marked ✅) is misleading — the permanent record belongs in durable living docs (ADRs, contract.md, README), not a to-do folder. A completed plan/spec artifact must not keep implying unfinished work.

**How to apply (do this as part of completion, not a separate ask):**
1. `grep -rn <docname>` for ALL inbound references BEFORE deleting.
2. `git rm` the doc — its reasoning should already be folded into the permanent record (the ADR / contract).
3. Repoint every inbound link to the permanent record so nothing dangles (verify with a `](<docname>)` grep + a relative-link existence check).
4. Refresh sibling/pending docs whose advice referenced it (e.g. "bundle with X" → "X shipped, reuse its infra").
5. Mark the ephemeral plan file (`~/.claude/plans/*.md`) `STATUS: SHIPPED` pointing to the permanent record.
6. Record the done item briefly in the todo index's "已实现（已移出）" section (status discoverable without a dead link).

Note: this differs from the intercom project's "archive-don't-delete" doc discipline — `claude-remote-3rd` has no `docs/archive/` and the ADR fully supersedes the evaluation doc, so deletion (with git history + ADR as the record) is the intended cleanup here.
