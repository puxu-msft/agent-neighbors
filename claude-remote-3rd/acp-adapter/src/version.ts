// `claude` build-version detection — the guard for the standing upstream-tracking
// tax of forking. The golden fixtures (test/fixtures/) were captured against one
// `claude` build; when the agent runs against a different build, the SDK-message
// shapes may have drifted and the mapping could silently degrade. We surface the
// version so the agent can warn, and so the drift suite can be re-anchored.

/** The `claude` build the committed golden fixtures were captured against. */
export const FIXTURE_CLAUDE_BUILD = "2.1.175";

/** Parse a semver-ish build out of `claude --version` output (e.g. "2.1.175 (Claude Code)"). */
export function parseClaudeVersion(versionOutput: string): string | undefined {
  // Prefer a version adjacent to "claude" when the output mentions other tools
  // (e.g. "node 22.0.0 / claude 2.1.175"); otherwise take the first triple.
  const labelled = versionOutput.match(/claude[^\d]*(\d+\.\d+\.\d+)/i);
  if (labelled) {
    return labelled[1];
  }
  const any = versionOutput.match(/(\d+\.\d+\.\d+)/);
  return any ? any[1] : undefined;
}

/** The build reported in a `system:init` SDK message (`claude_code_version`). */
export function claudeBuildFromInit(init: { claude_code_version?: unknown }): string | undefined {
  return typeof init.claude_code_version === "string" ? init.claude_code_version : undefined;
}

/** True when a detected build differs from the one the fixtures were captured on. */
export function isBuildDrift(detected: string | undefined): boolean {
  return detected !== undefined && detected !== FIXTURE_CLAUDE_BUILD;
}

/** A one-line drift warning (logged to stderr by the agent; never on the ACP wire). */
export function driftWarning(detected: string): string {
  return `[claude-acp] running against claude ${detected}, but golden fixtures were captured on ${FIXTURE_CLAUDE_BUILD}; mapping fidelity is unverified for this build — re-run the drift suite (see README).`;
}
