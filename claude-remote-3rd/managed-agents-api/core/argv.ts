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
