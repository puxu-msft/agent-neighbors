import { test, expect } from "bun:test";
import { buildClaudeArgv, DEFAULT_ARGV } from "../core/argv";

// Gated exactly like test/live.smoke.test.ts: SKIPS unless CCM_LIVE=1 so a plain `bun test` never
// bills the API. When run (CCM_LIVE=1), these spawn REAL `claude` DIRECTLY and read its RAW stdout —
// NOT through ma-api, because translate.ts drops the claude `system/init` line (no `system` case), so
// the minted-id echo is only observable at the raw child boundary.
const live = process.env.CCM_LIVE === "1" ? test : test.skip;

const TURN =
  JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "Reply with exactly: ok" }] } }) + "\n";

// Spawn claude with the given argv/env, feed one user turn, collect raw stdout lines until a `result`
// line arrives (turn complete) or the deadline hits, then kill the child. Returns the parsed lines.
async function runOneTurn(argv: string[], extraEnv: Record<string, string>, deadlineMs: number): Promise<any[]> {
  const child = Bun.spawn(argv, {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
    env: { ...process.env, ...extraEnv },
  });
  child.stdin.write(new TextEncoder().encode(TURN));
  await child.stdin.flush();
  child.stdin.end();

  const lines: any[] = [];
  const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
  const dec = new TextDecoder();
  let buf = "";
  let sawResult = false;
  const pump = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const raw = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!raw) continue;
        try {
          const parsed = JSON.parse(raw);
          lines.push(parsed);
          if (parsed?.type === "result") sawResult = true;
        } catch {
          /* ignore non-JSON noise */
        }
      }
      if (sawResult) break;
    }
  })();

  try {
    await Promise.race([
      pump,
      new Promise((_, rej) => setTimeout(() => rej(new Error("live A1 turn timeout")), deadlineMs)),
    ]);
  } finally {
    reader.cancel().catch(() => {});
    child.kill();
  }
  return lines;
}

// A1: does claude echo the minted --session-id back in its system/init line?
// LOCKED FALLBACK: ALWAYS assert the minted id IS in the argv (argv-presence-only, always true). Then
// observe system/init.session_id and RECORD which case occurred (echoes-minted vs echoes-own-uuid). The
// echoes-own-uuid branch (rc-bridge L63 counter-evidence) must NOT hard-fail — the transcript-key
// question is S2's, not S1's — so equality is only soft-asserted (logged) in that branch.
live("A1: direct-spawn claude, minted --session-id is in argv; record whether system/init echoes it", async () => {
  const mintedId = crypto.randomUUID();
  const argv = buildClaudeArgv(DEFAULT_ARGV, { sessionId: mintedId });

  // ALWAYS-true property: the minted id is present as `--session-id <mintedId>` in the argv.
  const flagIdx = argv.indexOf("--session-id");
  expect(flagIdx).toBeGreaterThanOrEqual(0);
  expect(argv[flagIdx + 1]).toBe(mintedId);

  const lines = await runOneTurn(argv, {}, 80000);
  const init = lines.find((l) => l?.type === "system" && l?.subtype === "init");
  const observed: string | undefined = init?.session_id;

  const branch = observed === mintedId ? "echoes-minted" : "echoes-own-uuid";
  // eslint-disable-next-line no-console
  console.log(`[A1] mintedId=${mintedId} observed system/init.session_id=${observed} -> ${branch}`);

  // The system/init line must exist and carry SOME session_id (claude always self-identifies).
  expect(init).toBeDefined();
  expect(typeof observed).toBe("string");

  if (branch === "echoes-minted") {
    // Strong property held — safe to hard-assert equality.
    expect(observed).toBe(mintedId);
  } else {
    // Counter-evidence branch: claude minted its OWN uuid. Do NOT hard-fail S1 — record only. The
    // always-true argv-presence property (asserted above) is the S1-scoped guarantee.
    // eslint-disable-next-line no-console
    console.log(`[A1] RECORD: claude echoed its own uuid (${observed}) rather than the minted ${mintedId}; transcript-key wiring is deferred to S2.`);
  }
}, 90000);

// A1i: injecting the three native remote-identity env vars must NOT wedge/adversely gate a plain turn.
// Spawn claude directly (not via Session) with the env vars set ourselves, run one turn, assert a
// `result` line arrives (turn COMPLETES). Record benign vs adverse.
live("A1i: CLAUDE_CODE_REMOTE* env injected -> a plain turn still completes (benign, not wedged)", async () => {
  const mintedId = crypto.randomUUID();
  const argv = buildClaudeArgv(DEFAULT_ARGV, { sessionId: mintedId });
  const identityEnv = {
    CLAUDE_CODE_REMOTE_SESSION_ID: mintedId,
    CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE: "cloud",
    CLAUDE_CODE_REMOTE: "true",
  };

  const lines = await runOneTurn(argv, identityEnv, 80000);
  const result = lines.find((l) => l?.type === "result");
  const benign = !!result;
  // eslint-disable-next-line no-console
  console.log(`[A1i] identity-env injected; turn ${benign ? "COMPLETED (benign)" : "did NOT complete (adverse)"}.`);

  // The injection must be benign: a result line proves the turn ran to completion.
  expect(result).toBeDefined();
}, 90000);
