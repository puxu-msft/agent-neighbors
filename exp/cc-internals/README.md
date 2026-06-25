# exp/cc-internals — Claude Code internals (reverse-engineering)

Reports and scripts from a session reverse-engineering how the `claude` binary works below the
documented hook surface: **busy/idle signalling, terminal escapes, and the IPC protocols** between
the binary, the VSCode extension, and the Agent SDK. Motivation: the neighbors/intercom plugin
needs finer peer-liveness signals than the turn-boundary hooks expose.

## ⚠️ What is and isn't committed

- **Committed (here):** the analysis **reports** (`reports/`) and the **scripts/tools** (`tools/`)
  — original work, with small quoted code excerpts for documentation.
- **NOT committed (deliberate):** the **raw extracted data** from Anthropic's proprietary binary
  (`bundle.js`, `bundle.pretty.js`, `strings-n6.txt`, `printable-runs.txt`, `raw/`, capture
  artifacts). Those live in `refs/claude-code-2.1.175/` which is **git-ignored** (local-only). The
  scripts here regenerate them from a locally-installed `claude`.

This keeps proprietary-derived bulk out of the repo while preserving the findings and the means to
reproduce them.

## Layout

```
reports/   analysis write-ups (see index below)
tools/     re-runnable scripts (extraction + experiments)
```

## Reports

| File | What |
|------|------|
| [`reports/idle-busy-signals.md`](reports/idle-busy-signals.md) | How CC tracks busy/idle (`isCLIActive`, 5s window) and signals the terminal — empirically the **OSC 0 title glyph** (`✳`=idle / braille=busy); OSC 1337/133 paths exist but are capability-gated. |
| [`reports/agent-sdk-protocol.md`](reports/agent-sdk-protocol.md) | The complete **Agent SDK ↔ binary** stdio stream-json wire protocol: framing, full message catalog (user/assistant/stream_event/system+38 subtypes/result), and the control sub-protocol (`initialize`, `can_use_tool`, `hook_callback`, interrupt/set_*/get_*, `request_id` correlation). |
| [`reports/ide-cli-ipc-channels.md`](reports/ide-cli-ipc-channels.md) | The **three** IPC channels (IDE-WS / local stream-json / cloud managed-agents) with empirical PoCs, and a proxy-feasibility matrix. |
| [`reports/vscode-extension-ipc.md`](reports/vscode-extension-ipc.md) | How the VSCode extension talks to the CLI (SSE/WS bridge, lockfile + `CLAUDE_CODE_SSE_PORT`); partly superseded by `ide-cli-ipc-channels.md`. |
| [`reports/binary-extraction-method.md`](reports/binary-extraction-method.md) | How the binary is extracted/analyzed (bun single-file exe → printable-run scan → beautify/strings). |
| [`reports/acp-relationship.md`](reports/acp-relationship.md) | How the **Agent Client Protocol** (Zed's open editor↔agent standard) relates to our stream-json protocol: parallel designs, concept mapping, and that they **stack** (ACP via an adapter over the Agent SDK; the binary has no native ACP). Implications for which interception seam to use. |
| [`reports/cost-accounting.md`](reports/cost-accounting.md) | How `total_cost_usd` is computed: upstream returns **token usage only**, the CLI multiplies by a **locally-embedded per-model price table** (`L6u`/`k6u`, rate constants `Jse`/`Azs`/`vhn`/…) → USD. Client-side **estimate**, not an upstream bill; the worked example matches `$0.34276` to the cent. Non-official model channels mismatch unless the **server-pushed** `additional_model_costs` is injected. |

> The `managed-agents` cloud-API investigation lives in the peer's [`claude-remote-3rd/sessions/`](../sessions/)
> (the `ccm-3rd` local-backend), with extracted MA docs in `refs/claude-code-2.1.175/managed-agents-docs/`.

## Tools

| Script | What |
|--------|------|
| [`tools/extract.mjs`](tools/extract.mjs) | Scan the bun binary for printable JS regions → `bundle.js` / `printable-runs.txt`. |
| [`tools/format.mjs`](tools/format.mjs) | String/comment/regex-aware cosmetic beautifier → `bundle.pretty.js`. |
| [`tools/pty-capture.py`](tools/pty-capture.py) | Spawn `claude` on an owned PTY; decode OSC; classify the title-glyph busy/idle. |
| [`tools/fake-ide.mjs`](tools/fake-ide.mjs) | Permissive fake IDE WS/MCP server + lockfile; logs every frame the CLI sends. |
| [`tools/cli-proxy.mjs`](tools/cli-proxy.mjs) | Minimal transparent stdio-tee around the binary; derives busy/idle from `result`. |
| [`tools/proto-sniff.mjs`](tools/proto-sniff.mjs) | Full protocol-aware sniffer: per-frame decode, `--filter`/`--exclude`, control-plane `request_id` correlation, busy/idle, exit summary. |

## Regenerate raw data + reproduce

```sh
B="$(readlink -f "$(command -v claude)")"
node tools/extract.mjs "$B" refs/claude-code-2.1.175            # -> bundle.js, printable-runs.txt
node tools/format.mjs  refs/claude-code-2.1.175/bundle.js refs/claude-code-2.1.175/bundle.pretty.js
strings -a -n 6 "$B" > refs/claude-code-2.1.175/strings-n6.txt

# experiments
python3 tools/pty-capture.py --seconds 22 --send-after 5 --send 'hi\r'        # terminal OSC
node tools/proto-sniff.mjs --filter 'control_*,result' -- "$B" --print \
     --output-format stream-json --input-format stream-json --verbose         # SDK↔binary wire
```

## Provenance

Build analyzed: **CLI 2.1.175** (static extraction + live capture; the static binary was the file
mislabeled `2.1.92`, since corrected) + extension **2.1.178**. Session date 2026-06-24. This is a
**semi-internal** surface with no public-API stability guarantee — re-verify against the live build
before relying on exact fields.
