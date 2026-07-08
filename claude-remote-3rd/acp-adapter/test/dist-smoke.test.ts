import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { TestAcpClient } from "./acp-client.ts";

// Smoke test of the SHIPPED BUNDLES — the point is "built ≠ runs": we build the real
// artifacts and exercise them, rather than trusting a clean `bun build` implies a working
// product. This file already earned its keep once: an earlier draft asserted a copied
// bundle would fail with the SDK's "Native CLI binary not found" without CLAUDE_CODE_EXECUTABLE
// — but running the real artifact proved otherwise. Under BUN (the bundle is --target=bun),
// the SDK's `createRequire(import.meta.url).resolve(...)` finds its platform CLI via bun's
// GLOBAL install cache (~/.bun/install/cache) / auto-install — so copy-and-run resolves
// claude even from /tmp with no local node_modules. (Plain node has no such fallback.) The
// escape hatch is therefore an OVERRIDE / offline pin, not the only path to claude. The two
// properties proven here are cache-independent:
//
//  (A) CLAUDE_CODE_EXECUTABLE OVERRIDES the SDK's default resolution — its value is what the
//      built bundle spawns (positive: our stub runs) and takes precedence (negative: a bogus
//      path makes the failure reference OUR path, not a cache-resolved claude).
//  (B) the node shim bundle genuinely runs under NODE (not bun) and passes bytes through.

const ROOT = fileURLToPath(new URL("..", import.meta.url)); // acp-adapter/
const DIST_AGENT = path.join(ROOT, "dist/claude-acp.js");
const DIST_SHIM = path.join(ROOT, "dist/claude-acp-shim.mjs");
const FAKE = fileURLToPath(new URL("./support/fake-claude.mjs", import.meta.url));
const FIXTURE = fileURLToPath(new URL("./fixtures/simple-turn.wire.out.jsonl", import.meta.url));
const FIXTURE_BYTES = fs.readFileSync(FIXTURE);

// Build the real artifacts once. This is what makes the file non-vacuous — it runs dist/*,
// not src/*. If the build regresses (e.g. bun stops preserving the entry shebang), it throws
// before any assertion.
beforeAll(() => {
  const r = spawnSync("bun", ["run", "build"], { cwd: ROOT, encoding: "utf8" });
  if (r.status !== 0) {
    throw new Error(`bun run build failed (status ${r.status}):\n${r.stderr}\n${r.stdout}`);
  }
});

function collect(stream: Readable): { buf(): Buffer } {
  const chunks: Buffer[] = [];
  stream.on("data", (c: Buffer) => chunks.push(Buffer.from(c)));
  return { buf: () => Buffer.concat(chunks) };
}

async function waitForFile(file: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${file}`);
}

// -----------------------------------------------------------------------------
// (A) The built bundle honors CLAUDE_CODE_EXECUTABLE as an override. Copied into a bare
// /tmp dir (also validates the JS side is self-contained — runs outside the repo tree).
// -----------------------------------------------------------------------------
describe("dist bundle — CLAUDE_CODE_EXECUTABLE overrides the SDK's claude resolution", () => {
  let clean: string;
  let client: TestAcpClient | undefined;

  function startCopied(claudeExe: string): TestAcpClient {
    clean = fs.mkdtempSync(path.join(os.tmpdir(), "acp-dist-"));
    const copied = path.join(clean, "claude-acp.js");
    fs.copyFileSync(DIST_AGENT, copied);
    const c = new TestAcpClient({
      command: process.execPath, // bun (ship runtime); the copied bundle is --target=bun
      args: [copied],
      cwd: clean, // run entirely outside the repo tree
      env: {
        CLAUDE_CODE_EXECUTABLE: claudeExe,
        CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE: "test-dist",
      },
    });
    c.start();
    client = c;
    return c;
  }

  afterEach(async () => {
    await client?.close();
    client = undefined;
    if (clean) fs.rmSync(clean, { recursive: true, force: true });
  });

  it("positive: the executable the env var points at is what gets spawned (our stub runs)", async () => {
    // The SDK spawns pathToClaudeCodeExecutable DIRECTLY (no node|bun prepend), so the stub
    // needs a shebang + exec bit. It only proves resolution reached it (marker), then exits;
    // the turn still errors (a stub is not a real claude) — AFTER getting past resolution.
    const marker = path.join(os.tmpdir(), `acp-stub-${process.pid}-${Date.now()}`);
    const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-stub-"));
    const stub = path.join(stubDir, "claude-stub.sh");
    fs.writeFileSync(stub, `#!/bin/sh\ntouch "${marker}"\nexit 0\n`, { mode: 0o755 });
    try {
      const c = startCopied(stub);
      await c.initialize();
      const s = await c.newSession({ cwd: clean });
      await c
        .prompt({ sessionId: s.sessionId, prompt: [{ type: "text", text: "hi" }] })
        .catch(() => {});
      await waitForFile(marker); // resolution reached AND spawned OUR stub
      expect(fs.existsSync(marker)).toBe(true);
    } finally {
      fs.rmSync(marker, { force: true });
      fs.rmSync(stubDir, { recursive: true, force: true });
    }
  }, 20000);

  it("precedence: a bogus env path makes the failure reference OUR path, not a cache-resolved claude", async () => {
    const bogus = "/nonexistent/acp-smoke/claude-xyz";
    const c = startCopied(bogus);
    await c.initialize();
    const s = await c.newSession({ cwd: clean });
    let rejection = "";
    await c
      .prompt({ sessionId: s.sessionId, prompt: [{ type: "text", text: "hi" }] })
      .catch((e) => {
        rejection = typeof e === "string" ? e : JSON.stringify(e);
      });
    // The SDK tried OUR path (proving the hatch overrides require.resolve): the failure names
    // the bogus path — it did NOT silently fall back to a cache/auto-installed claude.
    expect(rejection + client!.stderr).toContain(bogus);
  }, 20000);
});

// -----------------------------------------------------------------------------
// (B) node shim bundle: genuinely node-runnable + byte-exact passthrough.
// -----------------------------------------------------------------------------
describe("dist shim .mjs — runs under real node and passes bytes through", () => {
  const nodeBin = Bun.which("node");
  // Prove the resolved binary is actually node (not a bun symlink) — otherwise "spawn node"
  // could silently be bun and the node-compat claim would be self-deceiving.
  const isRealNode =
    nodeBin != null &&
    spawnSync(nodeBin, ["-e", "process.stdout.write(process.versions.bun?'BUN':'NODE')"], {
      encoding: "utf8",
    }).stdout === "NODE";
  const maybe = isRealNode ? it : it.skip;

  maybe(
    "node dist/claude-acp-shim.mjs forwards the child's out-frames VERBATIM to stdout",
    async () => {
      expect(fs.existsSync(DIST_SHIM)).toBe(true);
      // Host = `node <built .mjs> <FAKE>`; REAL = node so the shim spawns `node fake-claude.mjs`.
      // Both host and child run under node — the node-compat path end to end.
      const child: ChildProcess = spawn(nodeBin!, [DIST_SHIM, FAKE], {
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          CLAUDE_ACP_SHIM_REAL_EXECUTABLE: nodeBin!,
          FAKE_CLAUDE_FIXTURE: FIXTURE,
        },
      });
      const stdout = collect(child.stdout!);
      child.stdin!.end(); // EOF → fake-claude's graceful path → clean exit
      // Wait for 'close' (all stdio drained), NOT 'exit' — 'exit' can fire before the last
      // stdout 'data' events are delivered, truncating the captured bytes.
      await new Promise<void>((resolve) => child.on("close", () => resolve()));
      // INDEPENDENT ORACLE: bytes on the shim's stdout equal the recorded fixture exactly.
      expect(stdout.buf().equals(FIXTURE_BYTES)).toBe(true);
    },
    15000,
  );
});

// -----------------------------------------------------------------------------
// Invariant guard: standalone-entry.ts is a build entry ONLY (shebang + top-level side
// effect). Importing a shebang'd module is a syntax error, so nothing may import it.
// -----------------------------------------------------------------------------
describe("standalone-entry is a build entry only", () => {
  it("no module under src/ or bin/ imports standalone-entry", () => {
    const r = spawnSync("grep", ["-rn", "standalone-entry", "src", "bin"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    const importHits = r.stdout.split("\n").filter((l) => /\b(import|require|from)\b/.test(l));
    expect(importHits).toEqual([]);
  });
});
