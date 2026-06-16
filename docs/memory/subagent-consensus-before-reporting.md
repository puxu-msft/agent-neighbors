---
name: subagent-consensus-before-reporting
description: Reach consensus with an independent subagent audit/review before reporting findings OR implementing a fix the user gates on this
metadata: 
  node_type: memory
  type: feedback
  originSessionId: ab97a108-a888-4e3d-9ff9-978cfad2fd29
---

When doing an audit, review, or designing a non-trivial fix, reach consensus with an independent subagent audit/review **before** reporting conclusions to the user and **before** implementing. The user enforced this twice in one session (2026-06-16): first "与 subagent audit/review 达成一致后向用户报告", then rejecting an ExitPlanMode with "与 subagent audit/review 过达成共识了吗" — i.e., the fix *design* (not just the findings) must also pass an independent reviewer.

**Why:** Independent adversarial review catches what a single pass misses — in this session a reviewer found a *second* exact-match comparison site (`watcher-run.mjs:64`) that my deliver.mjs-only fix had left half-applied. Self-confidence ≠ verification.

**How to apply:** Dispatch a subagent (general-purpose, adversarial framing — "try to refute / break this") to verify BOTH the findings and the proposed fix design, with file:line evidence. Reconcile to consensus, report the consensus, then implement. Don't ExitPlanMode / start coding on an unreviewed fix design. See [[fix-all-comparison-sites]].
