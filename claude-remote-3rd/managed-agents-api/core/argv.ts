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

// Compose a per-session claude argv from an operator `base` + per-session fields.
// Pure: returns a NEW array, never mutates `base` or `perSession`. Injects
// `--session-id <sessionId>` exactly once; if `base` already carries one, its
// flag+value pair is dropped and the per-session id overrides (dedup rule).
// `extraArgs` (if any) are appended in order after the base flags.
export function buildClaudeArgv(
  base: string[],
  perSession: { sessionId: string; extraArgs?: string[] },
): string[] {
  const out: string[] = [];
  for (let i = 0; i < base.length; i++) {
    if (base[i] === "--session-id") {
      i++; // skip the flag and its value; the per-session id overrides it
      continue;
    }
    out.push(base[i]!);
  }
  out.push("--session-id", perSession.sessionId);
  if (perSession.extraArgs) out.push(...perSession.extraArgs);
  return out;
}
