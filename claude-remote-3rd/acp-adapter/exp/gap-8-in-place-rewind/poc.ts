// POC — gap-8 in-place rewind: does the Agent SDK's `Options.resumeSessionAt`
// actually TRUNCATE the conversation (so the next prompt branches from that point,
// discarding the tail), or is it only a read-window? The shipped gap-8 ships
// fork-to-new (well-documented `forkSession({upToMessageId})`); in-place rewind was
// gated on settling this empirically (R3). This script drives the RAW SDK directly
// (not our ACP layer) to isolate the SDK's behaviour.
//
// Method: a 3-turn memory probe.
//   T1: "remember BANANA"            → capture session id + T1's assistant uuid
//   T2: "remember ELEPHANT"          → resume(T1)
//   T3: "list the words"             → resume(T1) + resumeSessionAt = T1 assistant uuid
//   If resumeSessionAt TRUNCATES, T3 sees only T1 → knows BANANA, NOT ELEPHANT.
//   If it does NOT truncate,        T3 sees T1+T2 → knows BOTH.
//
// Run (from claude-remote-3rd/acp-adapter/):  bun exp/gap-8-in-place-rewind/poc.ts
// Needs a logged-in `claude`. Isolated config dir + intercom namespace so it does
// not pollute the real namespace / spam peers.

import { query } from "@anthropic-ai/claude-agent-sdk";
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

function makeIsolatedConfigDir(): string {
  const dir = resolve("/tmp", "gap8-rewind-poc-config");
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

interface TurnResult {
  sessionId: string | undefined;
  assistantUuid: string | undefined;
  text: string;
}

async function runTurn(
  prompt: string,
  options: { cwd: string; resume?: string; resumeSessionAt?: string },
): Promise<TurnResult> {
  const q = query({ prompt, options });
  let sessionId: string | undefined;
  let assistantUuid: string | undefined;
  let text = "";
  for await (const msg of q as AsyncIterable<Record<string, unknown>>) {
    if (msg.type === "system" && (msg as { subtype?: string }).subtype === "init") {
      sessionId = (msg as { session_id?: string }).session_id;
    }
    if (msg.type === "assistant") {
      assistantUuid = (msg as { uuid?: string }).uuid; // last assistant message of the turn
      const content = (msg as { message?: { content?: Array<{ type?: string; text?: string }> } })
        .message?.content;
      if (Array.isArray(content)) {
        for (const b of content) {
          if (b.type === "text" && typeof b.text === "string") text += b.text;
        }
      }
    }
  }
  return { sessionId, assistantUuid, text };
}

async function main(): Promise<void> {
  const cwd = resolve("/tmp", "gap8-rewind-poc-cwd");
  mkdirSync(cwd, { recursive: true });
  const configDir = makeIsolatedConfigDir();
  process.env.CLAUDE_CONFIG_DIR = configDir;
  process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = "test-gap8-rewind-poc";

  console.error("[poc] config:", configDir);

  const t1 = await runTurn(
    "Remember this secret word: BANANA. Reply with exactly: OK",
    { cwd },
  );
  console.error(`[poc] T1 session=${t1.sessionId} assistantUuid=${t1.assistantUuid}`);
  console.error(`[poc] T1 text: ${JSON.stringify(t1.text.slice(0, 80))}`);

  const t2 = await runTurn(
    "Remember this second secret word: ELEPHANT. Reply with exactly: OK",
    { cwd, resume: t1.sessionId },
  );
  console.error(`[poc] T2 assistantUuid=${t2.assistantUuid} text=${JSON.stringify(t2.text.slice(0, 80))}`);

  // The probe: resume at T1's assistant uuid (which should truncate AFTER T1 if
  // resumeSessionAt truncates) and ask what's remembered.
  const t3 = await runTurn(
    "List every secret word I have asked you to remember so far, comma-separated. If none, say NONE.",
    { cwd, resume: t1.sessionId, resumeSessionAt: t1.assistantUuid },
  );
  console.error(`[poc] T3 text: ${JSON.stringify(t3.text)}`);

  const upper = t3.text.toUpperCase();
  const knowsBanana = upper.includes("BANANA");
  const knowsElephant = upper.includes("ELEPHANT");
  console.error("\n[poc] ===== VERDICT =====");
  console.error(`[poc] T3 knows BANANA (T1): ${knowsBanana}`);
  console.error(`[poc] T3 knows ELEPHANT (T2): ${knowsElephant}`);
  if (knowsBanana && !knowsElephant) {
    console.error("[poc] => resumeSessionAt TRUNCATES (T2 discarded). In-place rewind is FEASIBLE.");
  } else if (knowsBanana && knowsElephant) {
    console.error("[poc] => resumeSessionAt does NOT truncate (T2 retained). In-place rewind via resumeSessionAt is NOT viable as a truncation.");
  } else {
    console.error("[poc] => inconclusive / model behaviour ambiguous — inspect T3 text above.");
  }
}

main().catch((e) => {
  console.error("[poc] ERROR:", e);
  process.exit(1);
});
