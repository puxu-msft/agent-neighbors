/**
 * Form-B Phase 4 — the §6b hybrid spawn hook. Two oracles:
 *
 *  - **Fake child via `spawnImpl` DI seam** (fast, in-process): proves the SpawnedProcess
 *    shape, the byte-exact in/out taps (sink sees dir:in / dir:out), lifecycle delegation
 *    (kill/exit/error), and the white-box `.stdin.end()`→`child.stdin.end()` linchpin.
 *  - **Real fake-claude subprocess** (default spawnImpl): the INDEPENDENT graceful oracle —
 *    normal `.stdin.end()` leaves marker `graceful` (no kill); an `opts.signal` abort leaves
 *    marker `killed`. We assert the MARKER, not a flaky timing window (plan-review).
 *
 * Runtime-agnostic: the real subprocess is spawned via `process.execPath`, never "node".
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import { makeSpawnHook, sanitizeChildEnv, type SpawnImpl, type SpawnedChild } from "../src/shim/spawn-hook.ts";
import { createMemorySink } from "../src/shim/sink.ts";
import type { ShimConfig } from "../src/shim/config.ts";

const FAKE = fileURLToPath(new URL("./support/fake-claude.mjs", import.meta.url));
const FIXTURE = fileURLToPath(new URL("./fixtures/simple-turn.wire.out.jsonl", import.meta.url));

/** Minimal ShimConfig for the hook (it reads only `capture`/`trace`). */
function cfg(over: Partial<ShimConfig> = {}): ShimConfig {
  return { on: true, capture: "off", trace: false, rotateBytes: 100, retain: 8, ...over };
}

/** A fake child satisfying {@link SpawnedChild}: EventEmitter for on/once/off, PassThrough
 *  stdio, and a recording `kill`. */
class FakeChild extends EventEmitter implements SpawnedChild {
  stdin = new PassThrough();
  stdout = new PassThrough();
  killed = false;
  exitCode: number | null = null;
  killSignals: Array<NodeJS.Signals | number | undefined> = [];
  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    this.killSignals.push(signal);
    return true;
  }
}

/** Collect a Readable to a Buffer, resolving on 'end'. */
function collect(r: NodeJS.ReadableStream): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    r.on("data", (c: Buffer) => chunks.push(Buffer.from(c)));
    r.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

/** Await a single event off the returned SpawnedProcess (which exposes on/once/off but is
 *  NOT a full EventEmitter — `events.once` would choke on the missing removeListener). */
function procEvent(proc: { on(e: "exit" | "error", l: (...a: any[]) => void): void }, event: "exit" | "error"): Promise<any[]> {
  return new Promise((resolve) => proc.on(event, (...a: any[]) => resolve(a)));
}

/** SpawnOptions with a forwarded AbortSignal, defaults filled. */
function spawnOpts(over: Partial<SpawnOptions> = {}): SpawnOptions {
  return {
    command: "node",
    args: [],
    cwd: undefined,
    env: { PATH: process.env.PATH },
    signal: new AbortController().signal,
    ...over,
  };
}

describe("makeSpawnHook — SpawnedProcess shape + byte-exact bidirectional taps", () => {
  it("writing .stdin reaches the child (dir:in) and child stdout reaches .stdout (dir:out)", async () => {
    const fake = new FakeChild();
    const spawnImpl: SpawnImpl = () => fake;
    const sink = createMemorySink();
    const hook = makeSpawnHook(sink, cfg(), () => {}, spawnImpl);
    const proc = hook(spawnOpts());

    // (0) satisfies the SpawnedProcess surface the SDK exercises.
    expect(typeof (proc.stdin as PassThrough).write).toBe("function");
    expect(typeof (proc.stdout as PassThrough).on).toBe("function");
    expect(typeof proc.kill).toBe("function");
    expect(proc.killed).toBe(false);
    expect(proc.exitCode).toBe(null);

    const inFrame = JSON.stringify({ type: "user", message: { role: "user" } }) + "\n";
    const outFrame = JSON.stringify({ type: "system", subtype: "init", session_id: "s1" }) + "\n";

    // in: SDK writes proc.stdin → tap → fake.stdin (byte-exact) + a dir:"in" record.
    const toChild = collect(fake.stdin);
    (proc.stdin as PassThrough).write(inFrame);
    (proc.stdin as PassThrough).end();

    // out: fake.stdout → tap → proc.stdout (byte-exact) + a dir:"out" record.
    const toSdk = collect(proc.stdout as PassThrough);
    fake.stdout.write(outFrame);
    fake.stdout.end();

    const [childBytes, sdkBytes] = await Promise.all([toChild, toSdk]);

    // (1) byte-exact both directions (independent buffer oracle).
    expect(childBytes.toString("utf8")).toBe(inFrame);
    expect(sdkBytes.toString("utf8")).toBe(outFrame);
    // (2) the sink observed both directions.
    expect(sink.records.some((r) => r.dir === "in")).toBe(true);
    expect(sink.records.some((r) => r.dir === "out")).toBe(true);
  });
});

describe("makeSpawnHook — lifecycle delegation to the real child", () => {
  it(".kill(sig) forwards to child.kill; killed/exitCode getters mirror child", () => {
    const fake = new FakeChild();
    const hook = makeSpawnHook(createMemorySink(), cfg(), () => {}, () => fake);
    const proc = hook(spawnOpts());

    expect(proc.kill("SIGTERM")).toBe(true);
    expect(fake.killSignals).toEqual(["SIGTERM"]);
    expect(proc.killed).toBe(true); // getter mirrors child.killed (flipped by kill)

    fake.exitCode = 42;
    expect(proc.exitCode).toBe(42); // getter mirrors child.exitCode
  });

  it("on('exit') fires with the child's code/signal", async () => {
    const fake = new FakeChild();
    const hook = makeSpawnHook(createMemorySink(), cfg(), () => {}, () => fake);
    const proc = hook(spawnOpts());

    const seen: Array<[number | null, NodeJS.Signals | null]> = [];
    proc.on("exit", (code: number | null, signal: NodeJS.Signals | null) => seen.push([code, signal]));
    fake.emit("exit", 0, null);
    expect(seen).toEqual([[0, null]]);
  });

  it("once('exit') fires once; off() removes an exit listener", () => {
    const fake = new FakeChild();
    const hook = makeSpawnHook(createMemorySink(), cfg(), () => {}, () => fake);
    const proc = hook(spawnOpts());

    let onceCount = 0;
    proc.once("exit", () => onceCount++);
    fake.emit("exit", 0, null);
    fake.emit("exit", 0, null);
    expect(onceCount).toBe(1); // once() delegated → fires exactly once

    let onCount = 0;
    const listener = () => onCount++;
    proc.on("exit", listener);
    proc.off("exit", listener);
    fake.emit("exit", 0, null);
    expect(onCount).toBe(0); // off() delegated → the removed listener never fires
  });

  it("cfg.trace routes classification-only trace lines to log", async () => {
    const fake = new FakeChild();
    const lines: string[] = [];
    const hook = makeSpawnHook(createMemorySink(), cfg({ trace: true }), (m) => lines.push(m), () => fake);
    const proc = hook(spawnOpts());

    const outFrame = JSON.stringify({ type: "system", subtype: "init", session_id: "s1" }) + "\n";
    const done = collect(proc.stdout as PassThrough);
    fake.stdout.write(outFrame);
    fake.stdout.end();
    await done;

    // one classification-only line (`dir seq type[:subtype]`), no frame content.
    expect(lines).toContain("out 0 system:init");
  });

  it("on('error') surfaces a child spawn error (e.g. ENOENT) via delegation", async () => {
    // The real contract is that our handle's `on('error')` MIRRORS the child's — so a spawn
    // failure reaches the SDK. Driven via the fake child (runtime-agnostic): a real spawn of
    // a missing binary is racy under Bun, which destroys the child's stdio synchronously on
    // failure (production never hits this — `opts.command` is the SDK's bundled sidecar).
    const fake = new FakeChild();
    const hook = makeSpawnHook(createMemorySink(), cfg(), () => {}, () => fake);
    const proc = hook(spawnOpts());
    const errP = procEvent(proc, "error");
    fake.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }));
    const [err] = (await errP) as [NodeJS.ErrnoException];
    expect(err.code).toBe("ENOENT");
  });
});

describe("sanitizeChildEnv (§9.4)", () => {
  it("drops CLAUDE_CODE_EXECUTABLE, sets CLAUDE_ACP_SHIM=off, keeps PATH/HOME/API key", () => {
    const out = sanitizeChildEnv({
      CLAUDE_CODE_EXECUTABLE: "/path/to/shim",
      CLAUDE_ACP_SHIM: "on",
      PATH: "/usr/bin",
      HOME: "/home/x",
      ANTHROPIC_API_KEY: "sk-secret",
    });
    expect(out.CLAUDE_CODE_EXECUTABLE).toBeUndefined();
    expect(out.CLAUDE_ACP_SHIM).toBe("off");
    expect(out.PATH).toBe("/usr/bin");
    expect(out.HOME).toBe("/home/x");
    expect(out.ANTHROPIC_API_KEY).toBe("sk-secret");
  });

  it("the hook spawns the child with a sanitized env", () => {
    let captured: { env: SpawnOptions["env"] } | undefined;
    const spawnImpl: SpawnImpl = (_c, _a, options) => {
      captured = { env: options.env };
      return new FakeChild();
    };
    const hook = makeSpawnHook(createMemorySink(), cfg(), () => {}, spawnImpl);
    hook(spawnOpts({ env: { CLAUDE_CODE_EXECUTABLE: "/shim", PATH: "/p", ANTHROPIC_API_KEY: "k" } }));
    expect(captured!.env.CLAUDE_CODE_EXECUTABLE).toBeUndefined();
    expect(captured!.env.CLAUDE_ACP_SHIM).toBe("off");
    expect(captured!.env.PATH).toBe("/p");
    expect(captured!.env.ANTHROPIC_API_KEY).toBe("k");
  });
});

describe("makeSpawnHook — white-box: .stdin.end() ends child.stdin (graceful linchpin §6b)", () => {
  it("ending the returned .stdin ends the child's stdin", async () => {
    const fake = new FakeChild();
    let ended = false;
    const realEnd = fake.stdin.end.bind(fake.stdin);
    (fake.stdin as unknown as { end: (...a: unknown[]) => unknown }).end = (...args: unknown[]) => {
      ended = true;
      return (realEnd as (...a: unknown[]) => unknown)(...args);
    };
    const hook = makeSpawnHook(createMemorySink(), cfg(), () => {}, () => fake);
    const proc = hook(spawnOpts());

    (proc.stdin as PassThrough).end();
    await once(fake.stdin, "finish");
    expect(ended).toBe(true); // EOF propagated inPass → tap → child.stdin.end()
  });
});

describe("makeSpawnHook — graceful oracle via the real fake-claude subprocess", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "spawn-hook-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function envFor(): SpawnOptions["env"] {
    return {
      ...process.env,
      FAKE_CLAUDE_MARKER: path.join(dir, "marker"),
      FAKE_CLAUDE_PIDFILE: path.join(dir, "pid"),
      FAKE_CLAUDE_FIXTURE: FIXTURE,
    };
  }

  async function waitForFile(file: string, timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (fs.existsSync(file)) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`timed out waiting for ${file}`);
  }

  it("normal .stdin.end() → marker 'graceful' (child self-closes on stdin EOF, no kill)", async () => {
    const hook = makeSpawnHook(createMemorySink(), cfg(), () => {});
    const proc = hook(
      spawnOpts({ command: process.execPath, args: [FAKE], env: envFor() }),
    );
    // Drain the replayed out-frames so the out tap flows.
    void collect(proc.stdout as PassThrough);

    (proc.stdin as PassThrough).end(); // EOF → child stdin 'end' → graceful
    const [code] = (await procEvent(proc, "exit")) as [number | null];

    const marker = fs.readFileSync(path.join(dir, "marker"), "utf8").trim();
    expect(marker).toBe("graceful");
    expect(marker).not.toBe("killed");
    expect(code).toBe(0); // clean exit, NOT a kill
  });

  it("opts.signal abort → marker 'killed' (forwarded kill after the grace chance)", async () => {
    const ac = new AbortController();
    const hook = makeSpawnHook(createMemorySink(), cfg(), () => {});
    const proc = hook(
      spawnOpts({ command: process.execPath, args: [FAKE], env: envFor(), signal: ac.signal }),
    );
    void collect(proc.stdout as PassThrough);
    // Node's spawn-with-signal emits an AbortError on the child at abort time; swallow it
    // (the marker is the oracle, not this error). Registered before abort — the signal's
    // listeners fire synchronously.
    proc.on("error", () => {});
    const exited = procEvent(proc, "exit");

    // Wait until the child is up (pidfile ⇒ signal handlers registered), stdin stays OPEN
    // so no spurious graceful, then abort → Node spawn kills the child (SIGTERM).
    await waitForFile(path.join(dir, "pid"));
    ac.abort();
    await exited;

    const marker = fs.readFileSync(path.join(dir, "marker"), "utf8").trim();
    expect(marker).toBe("killed");
    expect(marker).not.toBe("graceful");
  });

  it(
    "stderr flood >128KB → hybrid turn STILL completes (stderr inherited, no deadlock B1)",
    async () => {
      // The real regression: the SDK-omitted --debug-file routes claude's debug to stderr;
      // a `pipe`d stderr with NO reader deadlocks the child once it writes >~64KB. The fix
      // inherits stderr (fd 2 drains). Uses the DEFAULT spawnImpl (real subprocess) so the
      // actual OS pipe is exercised — a fake child would not reproduce it.
      const hook = makeSpawnHook(createMemorySink(), cfg(), () => {});
      const proc = hook(
        spawnOpts({
          command: process.execPath,
          args: [FAKE],
          env: { ...envFor(), FAKE_CLAUDE_STDERR_BYTES: "200000" },
        }),
      );
      const gotAll = collect(proc.stdout as PassThrough); // resolves on 'end' with full bytes
      (proc.stdin as PassThrough).end(); // graceful EOF

      const HANG = Symbol("hang");
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timed = new Promise<typeof HANG>((r) => {
        timer = setTimeout(() => r(HANG), 4000);
      });
      try {
        // Without the fix the child wedges on writeSync(2) and never replays stdout → HANG.
        // With the fix the full recorded fixture flows to the end.
        const result = await Promise.race([gotAll, timed]);
        expect(result).not.toBe(HANG);
        const fixtureBytes = fs.readFileSync(FIXTURE);
        expect((result as Buffer).equals(fixtureBytes)).toBe(true);
      } finally {
        if (timer) clearTimeout(timer);
        if (proc.exitCode === null) proc.kill("SIGKILL"); // never leak a wedged child
      }
    },
    10000,
  );
});
