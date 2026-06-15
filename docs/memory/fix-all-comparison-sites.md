---
name: fix-all-comparison-sites
description: "When fixing a normalized-key / id-granularity bug, fix EVERY comparison site, not just the obvious one"
metadata: 
  node_type: memory
  type: feedback
  originSessionId: ab97a108-a888-4e3d-9ff9-978cfad2fd29
---

A bug rooted in comparing values at the wrong granularity (e.g. full ULID vs 6-char `shortRef`) usually recurs at more than one comparison site. Fix all of them, or the fix is half-applied and silently broken at the missed site.

**Why:** In the neighbors reply-matching fix (2026-06-16), the obvious site was `deliver.mjs::hasReply` (`m.reply_to === reqId`). An adversarial reviewer found a second identical `m.reply_to === replyTo` at `watcher-run.mjs:64` (the reply *preview* filter). Fixing only the first made the watcher *wake* correctly but the preview silently empty for the exact case being fixed.

**How to apply:** When you change one equality/normalization, `grep` for the same compared field/value across the codebase and fix every occurrence consistently. Prefer routing them through one shared normalizer. Lean on an independent reviewer to find the sites you missed ([[subagent-consensus-before-reporting]]).
