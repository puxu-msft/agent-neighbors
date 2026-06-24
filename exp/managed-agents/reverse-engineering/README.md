# Reverse-engineering — Managed Agents wire protocol

The analysis and tooling behind this experiment's understanding of Anthropic's Cloud Managed Agents
protocol. **Committed here:** original reports and the extraction script. **Not committed:** the raw
data they derive from — that is proprietary Anthropic material kept local-only in the git-ignored
`refs/claude-code-2.1.92/` tree.

## Contents (committed)

| File | What |
|---|---|
| [`managed-agents-third-party-server.md`](managed-agents-third-party-server.md) | Report: the four distinct ways a third-party server can plug into Cloud Managed Agents (API orchestrator / self-hosted environment worker / custom-tool + webhook sink / backend impersonator-proxy), with endpoints, auth, and connectivity direction. This is the conceptual foundation for the PoC backend in `../`. |
| [`extract-ma-docs.mjs`](extract-ma-docs.mjs) | Recovers the embedded `/claude-api` Managed Agents docs from the claude binary's `bundle.js` into `MA-*.md`. Portable (resolves paths relative to the repo); inputs/outputs are local-only. |

## Raw data (local-only, NOT committed)

Lives under `refs/claude-code-2.1.92/` (git-ignored via `.git/info/exclude` — proprietary Anthropic
software, do not commit or redistribute; see that tree's `README.md`):

> **Version note (verified):** the directory is named `claude-code-2.1.92` after a **stale binary
> filename** — `~/.local/share/claude/versions/2.1.92` was overwritten in place by an update. The
> actual content is Claude Code **2.1.175** (193 internal `"2.1.175"` strings in `bundle.js`;
> `claude --version` = 2.1.175; `versions/2.1.92` and `versions/2.1.92.bak` have different sha256).
> Treat `2.1.92` in these paths as a label, not a version.

- `bundle.js` / `strings-n6.txt` — extraction of the `claude` binary (source of truth for the docs).
- `managed-agents-docs/MA-*.md` — the 16 verbatim Managed Agents docs (regenerate with the script above).
- `tools/cli-proxy.{in,out}.jsonl` — captured real local-claude stream-json (the wire ground truth;
  small representative lines are copied into `../test/fixtures/` as committed test fixtures).

## Regenerate

```sh
# from this directory, against your own local binary extraction (see refs/.../README.md):
node extract-ma-docs.mjs
# or with explicit paths:
node extract-ma-docs.mjs /path/to/bundle.js /path/to/output-dir
```
