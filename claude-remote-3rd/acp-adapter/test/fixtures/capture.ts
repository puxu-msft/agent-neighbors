// One-off fixture-capture harness (NOT a vitest test — run manually to
// regenerate the golden corpus). It drives the STOCK claude-agent-acp adapter
// through the reusable TestAcpClient and records three correlated views of each
// real turn:
//
//   <name>.acp.json       the stock adapter's ACP output (session/update list +
//                         prompt response) — the BEHAVIORAL ORACLE Stage 1 must
//                         match (a forked reducer reproduces this).
//   <name>.sdk.jsonl      the _claude/sdkMessage stream (emitRawSDKMessages) —
//                         the SDK message catalog the Stage-1 reducer consumes.
//   <name>.wire.in.jsonl  stream-json the SDK wrote to the binary (proto-sniff)
//   <name>.wire.out.jsonl stream-json the binary wrote back, incl. the control
//                         plane (can_use_tool / control_request) for the tool turn.
//
// Run:  bun test/fixtures/capture.ts
// Requires a logged-in `claude` and the built stock adapter
// (cd refs/claude-agent-acp && npm ci && npm run build).

import { chmodSync, copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  TestAcpClient,
  type PermissionDecision,
  type TestAcpClientOptions,
} from "../acp-client.ts";

const HERE = dirname(fileURLToPath(import.meta.url)); // claude-remote-3rd/acp-adapter/test/fixtures
const REPO = resolve(HERE, "../../../.."); // neighbors repo root
const STOCK_ADAPTER = resolve(REPO, "refs/claude-agent-acp/dist/index.js");
const PROTO_SNIFF = resolve(REPO, "exp/cc-internals/tools/proto-sniff.mjs");
const SHIM = resolve(HERE, "claude-sniff-shim.sh");

function resolveClaude(): string {
  if (process.env.REAL_CLAUDE) {
    return process.env.REAL_CLAUDE;
  }
  return execFileSync("sh", ["-c", "command -v claude"], { encoding: "utf8" }).trim();
}

// The stock adapter is a Node package (shebang `#!/usr/bin/env node`), so run it
// under Node explicitly — NOT `process.execPath`, which is the bun binary when
// this script is launched with Bun. We want the reference adapter's real Node
// behavior in the captures.
function resolveNode(): string {
  return execFileSync("sh", ["-c", "command -v node"], { encoding: "utf8" }).trim();
}

// An ISOLATED Claude config dir so captures are reproducible and the control
// plane can fire: it carries auth (copied credentials + inherited
// ANTHROPIC_AUTH_TOKEN) but has NO permission allow-rules and uses `default`
// mode. This is NECESSARY but not sufficient — the user's real config has ~282
// allow-rules that would auto-approve any tool (the same reason the PoC could
// not capture the control plane), and even with a clean config the binary
// auto-approves "safe" operations (a benign `echo`, a new file inside the cwd).
// The deterministic trigger is the out-of-workspace Write in the tool scenario
// below. Isolation also keeps fixtures small (no plugin commands / MCP servers
// leak into the stream).
function makeIsolatedConfigDir(): string {
  const dir = resolve("/tmp", "acp-fixture-config");
  // Start fresh: a previous run's "allow always" decision would otherwise
  // persist an allow-rule here and make this run auto-approve (no can_use_tool).
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const creds = resolve(homedir(), ".claude", ".credentials.json");
  if (existsSync(creds)) {
    copyFileSync(creds, resolve(dir, ".credentials.json"));
  }
  writeFileSync(
    resolve(dir, "settings.json"),
    JSON.stringify({ permissions: { defaultMode: "default" } }, null, 2) + "\n",
  );
  return dir;
}

// Select the `allow_once` option (never `allow_always`) so a captured permission
// decision does NOT persist a rule into the config dir — keeps the round-trip a
// clean single-turn artifact and the corpus reproducible.
const ALLOW_ONCE: NonNullable<TestAcpClientOptions["onPermission"]> = (
  params,
): PermissionDecision => {
  const options = (params.options as Array<{ optionId?: string; kind?: string }> | undefined) ?? [];
  const once = options.find((o) => o.kind === "allow_once") ?? options[0];
  return { outcome: "selected", optionId: once?.optionId ?? "allow" };
};

interface Scenario {
  name: string;
  prompt: string;
}

const SCENARIOS: Scenario[] = [
  { name: "simple-turn", prompt: "Say hi in exactly 3 words." },
  {
    name: "tool-turn",
    // Writing OUTSIDE the session cwd is reliably gated in `default` permission
    // mode (a new file inside the workspace is auto-approved; a benign `echo` is
    // treated as safe). An absolute out-of-workspace path deterministically
    // triggers can_use_tool -> session/request_permission — the control plane
    // Stage 1 must map. The TestAcpClient answers with `allow_once`.
    prompt:
      "Use the Write tool to create a file at the absolute path /tmp/acp-fixture-external/note.txt containing exactly the text 'hello from fixture'. Use that exact path.",
  },
  {
    name: "fetch-turn",
    // A WebFetch turn. The `user` tool_result message carries a STRUCTURED
    // top-level `tool_use_result` ({bytes, code, codeText, result}) alongside the
    // flattened string `content` the stock adapter keeps — the structured data
    // gap 11 / Stage 3.1 recovers. (WebSearch would give search_result blocks but
    // is unsupported on this account — API 400.) Network required.
    prompt:
      "Use the WebFetch tool to fetch https://agentclientprotocol.com and tell me in one sentence what ACP is.",
  },
  {
    name: "read-image",
    // Read of an image file: tool_use_result = FileReadOutput{type:image}, and the
    // tool_result content is a native ACP `image` block the stock maps (PATH A) but
    // Stage 3.1 drops. The image-kind parity substrate for Stage 3.2.
    prompt:
      "Use the Read tool to read the image file at the absolute path /tmp/acp-poc-image.png and describe it in one word.",
  },
  {
    name: "subagent-turn",
    // A Task turn that spawns a SUBAGENT, so the SDK stream carries child messages
    // (`parent_tool_use_id` = the Task tool_use id): subagent assistant PROSE
    // (text) AND an inner tool_use + its tool_result. The stock adapter DROPS the
    // subagent prose (surfacing the inner tool_call untagged, with no parent
    // linkage) — gap 5 / v1.1 subagent transparency. The inner `echo` is
    // auto-approved (safe), so no nested control plane leaks in. The `task_started`
    // system event carries {task_id, tool_use_id, subagent_type} for the _meta tag.
    // The grounding substrate for the subagent-transparency design.
    prompt:
      "Use the Task tool to launch a general-purpose subagent. Give the subagent this exact instruction: 'First write one sentence explaining what the echo command does. Then run the bash command `echo hello-from-subagent`. Then report exactly what it printed.' After the subagent returns, summarize its result in one sentence.",
  },
];

/** Optional argv filter: capture only the named scenarios (default: all). */
function selectedScenarios(): Scenario[] {
  const names = process.argv.slice(2);
  return names.length > 0 ? SCENARIOS.filter((s) => names.includes(s.name)) : SCENARIOS;
}

async function capture(scenario: Scenario, realClaude: string, configDir: string): Promise<void> {
  if (scenario.name === "read-image") {
    // A 1x1 PNG so the Read-image turn is reproducible (Read -> FileReadOutput image).
    writeFileSync(
      "/tmp/acp-poc-image.png",
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      ),
    );
  }
  const wirePrefix = resolve(HERE, `${scenario.name}.wire`);
  const cwd = resolve("/tmp", `acp-fixture-cwd-${scenario.name}`);
  mkdirSync(cwd, { recursive: true });

  const client = new TestAcpClient({
    command: resolveNode(),
    args: [STOCK_ADAPTER],
    cwd,
    env: {
      CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE: "test-acp-stage0-capture",
      CLAUDE_CONFIG_DIR: configDir,
      CLAUDE_CODE_EXECUTABLE: SHIM,
      PROTO_SNIFF_MJS: PROTO_SNIFF,
      PROTO_SNIFF_JSONL: wirePrefix,
      REAL_CLAUDE: realClaude,
    },
    onPermission: ALLOW_ONCE,
  });

  client.start();
  await client.initialize();
  const session = await client.newSession({
    cwd,
    _meta: { claudeCode: { emitRawSDKMessages: true } },
  });
  const response = await client.prompt({
    sessionId: session.sessionId as string,
    prompt: [{ type: "text", text: scenario.prompt }],
  });
  // Let any trailing notifications flush before tearing down.
  await new Promise((r) => setTimeout(r, 400));
  await client.close();

  writeFileSync(
    resolve(HERE, `${scenario.name}.acp.json`),
    JSON.stringify(
      { updates: client.updates, agentRequests: client.agentRequests, response },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(
    resolve(HERE, `${scenario.name}.sdk.jsonl`),
    client.rawSdkMessages.map((m) => JSON.stringify(m)).join("\n") + "\n",
  );

  const updateKinds = client.updates.map((u) => u.sessionUpdate).join(", ");
  console.error(
    `[capture] ${scenario.name}: stopReason=${String(
      (response as { stopReason?: unknown }).stopReason,
    )} updates=[${updateKinds}] agentRequests=${client.agentRequests
      .map((r) => r.method)
      .join(",")} sdk=${client.rawSdkMessages.length}`,
  );
  if (client.malformedStdoutLines.length > 0) {
    console.error(
      `[capture] WARNING ${scenario.name}: ${client.malformedStdoutLines.length} malformed stdout line(s)`,
    );
  }
}

chmodSync(SHIM, 0o755);
const realClaude = resolveClaude();
const configDir = makeIsolatedConfigDir();
console.error(`[capture] stock adapter: ${STOCK_ADAPTER}`);
console.error(`[capture] real claude:   ${realClaude}`);
console.error(`[capture] config dir:    ${configDir} (isolated: default mode, no allow-rules)`);
for (const scenario of selectedScenarios()) {
  await capture(scenario, realClaude, configDir);
}
console.error("[capture] done.");
