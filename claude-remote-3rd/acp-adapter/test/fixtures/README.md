# Golden fixture corpus — claude-acp

Real captures of the **stock** `@agentclientprotocol/claude-agent-acp` adapter driving a live
`claude`, recorded with [`capture.ts`](capture.ts). These are the ground truth Stage 1 replays: the
forked reducer must reproduce the stock adapter's ACP **behavior** (frame sequence / types /
key-fields — a behavioral oracle, not byte-equality).

Each turn is recorded in three correlated views:

| Suffix                  | Direction        | What it is                                                                                                                                                                                                                                                    |
| ----------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<name>.acp.json`       | adapter → client | The stock adapter's ACP output: `updates` (every `session/update`), `agentRequests` (agent-initiated requests like `session/request_permission` + the answer this client gave), and the final `session/prompt` `response`. **The Stage-1 behavioral oracle.** |
| `<name>.sdk.jsonl`      | SDK → adapter    | The `_claude/sdkMessage` stream (`emitRawSDKMessages`) — the SDK message catalog the reducer consumes (`system`, `stream_event`, `assistant`, `user`, `result`, …).                                                                                           |
| `<name>.wire.out.jsonl` | binary → SDK     | Raw stream-json the `claude` binary emitted, captured by `proto-sniff` under the SDK. Includes the **control plane** (`control_request` subtype `can_use_tool`).                                                                                              |
| `<name>.wire.in.jsonl`  | SDK → binary     | Raw stream-json the SDK wrote down to the binary (init control_request with hooks, the user message, the permission `control_response`).                                                                                                                      |

## Scenarios

- **`simple-turn`** — `"Say hi in exactly 3 words."` No tools. Exercises the streamed
  `agent_message_chunk` path and the `usage_update` / `result` usage+cost vector. The `result`
  carries the fidelity gold the stock adapter drops: `total_cost_usd`, per-model `modelUsage`,
  `service_tier`, `inference_geo`, and the cache-creation/read split.
- **`tool-turn`** — a Write to an absolute path **outside** the session cwd. This deterministically
  triggers the **control plane**: `can_use_tool` → `session/request_permission` (offering
  `allow_always` / `allow_once` / `reject_once`), answered with `allow_once`, followed by the
  `tool_call` / `tool_call_update` lifecycle and `tool_use` → `tool_result` correlation across
  messages. The PoC never exercised this; Stage 1's permission-mapping golden test needs it.
- **`fetch-turn`** — a WebFetch turn (network required). The `user` tool_result message carries a
  **structured top-level `tool_use_result`** (`{bytes, code, codeText, result, durationMs, url}`)
  alongside the flattened string `content` the stock adapter keeps — the structured data gap 11 /
  **Stage 3.1** recovers under `_meta.claudeCode`. (WebSearch would yield `search_result` blocks but
  is unsupported on this account — API 400 — so the structured-content corpus uses WebFetch.)
- **`read-image`** — a Read of a 1×1 PNG (the capture harness writes `/tmp/acp-poc-image.png`). The
  `tool_use_result` is `FileReadOutput{type:"image", file:{base64,…}}` and the tool_result content is
  a native ACP `image` block — the **Stage 3.2** image-kind parity substrate (the stock emits the
  `image` block; Stage 3.1 currently drops it). The model also runs a `Bash file` check, so the turn
  doubles as a `BashOutput` capture.

## Regenerating

```sh
bun test/fixtures/capture.ts
```

Requires a logged-in `claude` and the built stock adapter
(`cd refs/claude-agent-acp && npm ci && npm run build`). The harness:

- drives the stock adapter through the reusable [`TestAcpClient`](../acp-client.ts);
- routes the binary's stdio through `proto-sniff` via [`claude-sniff-shim.sh`](claude-sniff-shim.sh)
  (wired through `CLAUDE_CODE_EXECUTABLE`);
- runs each turn under an **isolated** `CLAUDE_CONFIG_DIR` (auth copied in, `default` permission
  mode, **no** allow-rules) so the control plane fires and no plugin commands / MCP servers bloat
  the stream. The real user config has allow-rules that would auto-approve the tool — the same
  reason the PoC could not capture `can_use_tool`.

Captures are non-deterministic in content (real model output, cost, ids) — they are oracles for
**shape and sequence**, not exact bytes.

## Coverage vs. Stage 1's needs (known gap)

Stage 1's reducer dedup/correlation state must be exercised against: streamed + consolidated,
tool-result-across-messages, **and** subagent nesting (`parent_tool_use_id != null`). This corpus
covers the first two (the simple turn has streamed `stream_event` deltas + the consolidated
`assistant` message; the tool turn has `tool_use` in an assistant message and `tool_result` in a
later user message). It does **not** yet include a **subagent (Task) turn** — every
`parent_tool_use_id` here is `null`.

> **Stage 1 TODO:** capture a nested-Task turn (a prompt that spawns a subagent) before finalizing
> the reducer's correlation state. Add it as a `subagent-turn` scenario in [`capture.ts`](capture.ts).

## Handling

These are derived captures of trivial prompts in a throwaway cwd. Scanned for secrets: they contain
no credential values. The only auth-adjacent strings are benign source-_name_ metadata
(`"tokenSource":"ANTHROPIC_AUTH_TOKEN"`, `"apiKeySource":"none"`) — the names of the auth mechanism,
never a key. Nothing from `refs/` is committed.
