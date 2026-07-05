// The argv used to spawn the local `claude` worker. `--permission-prompt-tool stdio` enables the
// can_use_tool control wire (proven by scenarios/control-wire-gate.mjs / the A0 gate); it is inert on
// plain turns and only fires when a tool needs approval. Kept side-effect-free so tests can import it.
export const DEFAULT_ARGV = [
  "claude",
  "--print",
  "--verbose",
  "--output-format",
  "stream-json",
  "--input-format",
  "stream-json",
  "--permission-prompt-tool",
  "stdio",
];

// A RESOLVED native-config value object. Every flag choice is already decided
// upstream (Phase 3/4 populate it from the agent snapshot + env.config); this
// builder is a PURE mapper — it emits exactly what the object carries and never
// decides inherit-vs-allowlist, reads env, or writes files. `mcpConfigPath` is a
// pre-resolved path (the file is written elsewhere in Phase 2).
export type ClaudeConfig = {
  model?: string; // -> --model <model>
  // The flag CHOICE is pre-decided upstream (pinned in Phase 4); the builder
  // just emits [flag, text] — it does NOT hardcode which of the two to use.
  systemPrompt?: { flag: "--append-system-prompt" | "--system-prompt"; text: string };
  disallowedTools?: string[]; // -> --disallowedTools <csv>
  allowedTools?: string[]; // -> --allowedTools <csv> (only populated in allowlist mode)
  permissionMode?: string; // -> --permission-mode <mode>
  addDirs?: string[]; // -> repeated --add-dir <dir> in order
  mcpConfigPath?: string; // -> --mcp-config <path> (pre-resolved)
  strictMcpConfig?: boolean; // -> --strict-mcp-config (bare flag; only true in allowlist mode)
};

// Map a resolved ClaudeConfig into the config flag tail, in a deterministic
// order: model, system-prompt, permission-mode, add-dir(s), mcp-config, strict,
// allowed, disallowed. Emits a flag ONLY when the config carries it — empty
// arrays / undefined fields emit nothing (the builder never invents flags).
// NOTE: claude's --allowedTools value format is emitted as a single comma-joined
// argument (the standard Commander single-value convention). PINNED (billed A4c
// probe, real claude 2.1.191): a comma-joined --allowedTools containing
// `mcp__acp-custom__<name>` was honored — the custom tool survived a narrow
// allowlist. The exact --disallowedTools value casing is still gate-pending
// (see the BUILTIN_TOOL_CLI_NAME note in routes/server.ts).
function configFlags(config: ClaudeConfig): string[] {
  const out: string[] = [];
  if (config.model !== undefined) out.push("--model", config.model);
  if (config.systemPrompt !== undefined) {
    out.push(config.systemPrompt.flag, config.systemPrompt.text);
  }
  if (config.permissionMode !== undefined) out.push("--permission-mode", config.permissionMode);
  if (config.addDirs) {
    for (const dir of config.addDirs) out.push("--add-dir", dir);
  }
  if (config.mcpConfigPath !== undefined) out.push("--mcp-config", config.mcpConfigPath);
  if (config.strictMcpConfig === true) out.push("--strict-mcp-config");
  if (config.allowedTools && config.allowedTools.length > 0) {
    out.push("--allowedTools", config.allowedTools.join(","));
  }
  if (config.disallowedTools && config.disallowedTools.length > 0) {
    out.push("--disallowedTools", config.disallowedTools.join(","));
  }
  return out;
}

// Compose a per-session claude argv from an operator `base` + per-session fields.
// Pure: returns a NEW array, never mutates `base` or `perSession`.
//
// Session-identity flag — the two modes are MUTUALLY EXCLUSIVE (§0 gate, real
// claude: `--session-id <id> --resume <id>` is REJECTED — "--session-id can only
// be used with --continue or --resume if --fork-session is also specified"):
//   - Default (`resume` falsy): injects `--session-id <sessionId>` exactly once —
//     unchanged pre-S2 behavior (regression anchor).
//   - Reawaken (`resume` true): injects `--resume <sessionId>` INSTEAD and emits
//     NO `--session-id` at all. Any base `--resume` is also dropped so the id is
//     never doubled (mirrors the --session-id dedup below).
// Either way a base `--session-id` AND any base `--resume` flag+value pair are
// dropped (the per-session id overrides both). By construction exactly one of the
// two identity flags is ever emitted — never the §0-rejected pair, for ALL inputs.
// `extraArgs` (if any) append in order after the id/resume flag, then the resolved
// `config` flags (if any). With `config` omitted or all-undefined, `resume` falsy,
// and a base carrying no `--resume` (e.g. DEFAULT_ARGV) the result is byte-identical
// to the pre-S3 argv (regression anchor).
export function buildClaudeArgv(
  base: string[],
  perSession: { sessionId: string; resume?: boolean; extraArgs?: string[]; config?: ClaudeConfig },
): string[] {
  const resuming = perSession.resume === true;
  const out: string[] = [];
  for (let i = 0; i < base.length; i++) {
    // Always drop a base --session-id: the per-session id overrides it, and a
    // resumed spawn must carry no --session-id at all (§0 mutual exclusion).
    if (base[i] === "--session-id") {
      i++; // skip the flag and its value
      continue;
    }
    // Always drop a base --resume too: on the resume path the per-session id
    // overrides it, and on the non-resume path a stray base --resume would
    // otherwise coexist with the pushed --session-id (the §0-rejected combo) —
    // so dropping it unconditionally makes "never both flags" hold by
    // construction for ALL inputs, not just DEFAULT_ARGV.
    if (base[i] === "--resume") {
      i++; // skip the flag and its value
      continue;
    }
    out.push(base[i]!);
  }
  // Exactly one identity flag — never both (the §0-rejected combo).
  if (resuming) {
    out.push("--resume", perSession.sessionId);
  } else {
    out.push("--session-id", perSession.sessionId);
  }
  if (perSession.extraArgs) out.push(...perSession.extraArgs);
  if (perSession.config) out.push(...configFlags(perSession.config));
  return out;
}
