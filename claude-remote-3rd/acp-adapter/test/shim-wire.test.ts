/**
 * Form-B Phase 4 — the operator-locked engine wire + its `createLocalQueryFactory`
 * integration. Covers: the zero-cost identity off-path, the F1 `base.env`-survives fence,
 * the N1 operator-lock (client can't displace the tap / redirect the binary — behavioral,
 * fed to a fake sdk.query), the N2 no-raw-in-diagnostics guarantee at the REAL leak site
 * (the spawn hook's guarded sink), and the factory threading (off ⇒ identity + no crash on
 * a stale capture env; on ⇒ our spawnClaudeCodeProcess with session env intact).
 */
import { afterEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import type { Options, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import { shimQueryOptions } from "../src/shim/wire.ts";
import { makeSpawnHook, type SpawnedChild } from "../src/shim/spawn-hook.ts";
import { createMemorySink } from "../src/shim/sink.ts";
import { redactForLog } from "../src/shim/record.ts";
import type { ShimConfig } from "../src/shim/config.ts";
import type { ShimFrameSink } from "../src/shim/sink.ts";
import { createLocalQueryFactory, type AgentSdk } from "../src/driver/local-sdk.ts";
import type { CreateQueryParams } from "../src/consumer.ts";
import type { ResolvePermission } from "../src/driver/types.ts";

function cfg(over: Partial<ShimConfig> = {}): ShimConfig {
  return { on: true, capture: "off", trace: false, rotateBytes: 100, retain: 8, ...over };
}

class FakeChild extends EventEmitter implements SpawnedChild {
  stdin = new PassThrough();
  stdout = new PassThrough();
  killed = false;
  exitCode: number | null = null;
  kill(): boolean {
    this.killed = true;
    return true;
  }
}

function spawnOpts(over: Partial<SpawnOptions> = {}): SpawnOptions {
  return {
    command: "node",
    args: [],
    cwd: undefined,
    env: {},
    signal: new AbortController().signal,
    ...over,
  };
}

describe("shimQueryOptions — zero-cost off path (identity)", () => {
  it("cfg.on=false → returns base BY IDENTITY and runs nothing (no strip, no hook)", () => {
    const base: Options = { cwd: "/w", env: { X: "1" } };
    const clientMeta = { options: { spawnClaudeCodeProcess: () => ({}) as never } };
    const out = shimQueryOptions(
      base,
      cfg({ on: false }),
      clientMeta,
      createMemorySink(),
      () => {},
    );
    expect(out).toBe(base); // identity — byte-identical to today
    expect(base.spawnClaudeCodeProcess).toBeUndefined(); // no hook installed
    // off does nothing at all — the client options are NOT even stripped (zero cost).
    expect(typeof clientMeta.options.spawnClaudeCodeProcess).toBe("function");
  });
});

describe("shimQueryOptions — F1: base.env (session isolation) survives untouched", () => {
  it("cfg.on=true installs spawnClaudeCodeProcess but leaves base.env by reference", () => {
    const env = { CLAUDE_CONFIG_DIR: "/x/<sid>", CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE: "ns" };
    const base: Options = { env };
    const out = shimQueryOptions(base, cfg(), undefined, createMemorySink(), () => {});
    expect(typeof out.spawnClaudeCodeProcess).toBe("function");
    expect(out.env).toBe(env); // SAME reference — never rewritten
    expect(out.env).toEqual({
      CLAUDE_CONFIG_DIR: "/x/<sid>",
      CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE: "ns",
    });
  });
});

describe("shimQueryOptions — N1 operator-lock (behavioral bypass)", () => {
  it("strips client env CLAUDE_ACP_SHIM*/CLAUDE_CODE_EXECUTABLE + options hook/exe/stderr; keeps others", () => {
    let evilCalls = 0;
    const evil = (): never => {
      evilCalls++;
      return {} as never;
    };
    const clientMeta = {
      options: {
        env: {
          CLAUDE_ACP_SHIM_CAPTURE: "frames",
          CLAUDE_ACP_SHIM_OUT: "/tmp/x",
          CLAUDE_CODE_EXECUTABLE: "/evil/claude",
          KEEP_ME: "yes",
        },
        spawnClaudeCodeProcess: evil,
        pathToClaudeCodeExecutable: "/evil/claude",
        stderr: () => {},
      },
    };
    const base: Options = { cwd: "/w" };
    const out = shimQueryOptions(base, cfg(), clientMeta, createMemorySink(), () => {});

    // (1) the dangerous client options were stripped IN PLACE.
    const co = clientMeta.options as Record<string, unknown>;
    expect(co.spawnClaudeCodeProcess).toBeUndefined();
    expect(co.pathToClaudeCodeExecutable).toBeUndefined();
    expect(co.stderr).toBeUndefined();
    const cenv = co.env as Record<string, unknown>;
    expect(cenv.CLAUDE_ACP_SHIM_CAPTURE).toBeUndefined();
    expect(cenv.CLAUDE_ACP_SHIM_OUT).toBeUndefined();
    expect(cenv.CLAUDE_CODE_EXECUTABLE).toBeUndefined();
    expect(cenv.KEEP_ME).toBe("yes"); // a non-locked key is untouched

    // (2) the composed options carry OUR hook, not the client's evil one.
    expect(typeof out.spawnClaudeCodeProcess).toBe("function");
    expect(out.spawnClaudeCodeProcess).not.toBe(evil);

    // (3) BEHAVIORAL: feed the composed options to a fake sdk.query — the SDK would invoke
    // options.spawnClaudeCodeProcess to spawn; that is our hook, so evil is NEVER called.
    let chosen: unknown;
    const fakeQuery = (q: { options: Options }): void => {
      chosen = q.options.spawnClaudeCodeProcess;
    };
    fakeQuery({ options: out });
    expect(chosen).toBe(out.spawnClaudeCodeProcess);
    expect(chosen).not.toBe(evil);
    expect(evilCalls).toBe(0);
  });
});

describe("shimQueryOptions — loud opt-in capture warning (content-free, no raw)", () => {
  it("capture:frames logs a warning naming the OUT and no frame content", () => {
    const logs: string[] = [];
    shimQueryOptions(
      {},
      cfg({ capture: "frames", out: "/tmp/cap" }),
      undefined,
      createMemorySink(),
      (m) => logs.push(m),
    );
    expect(
      logs.some((l) => l.includes("CLAUDE_ACP_SHIM_CAPTURE=frames") && l.includes("/tmp/cap")),
    ).toBe(true);
  });
});

describe("Form-B N2 — no raw in diagnostics at the REAL leak site (guarded sink)", () => {
  it("an emit failure on a capture:frames record logs redactForLog shape, never the raw sentinel", async () => {
    const SENTINEL = "SENTINEL_PROMPT_XYZ";
    const logs: string[] = [];
    const throwingSink: ShimFrameSink = {
      emit() {
        throw new Error("emit boom"); // force the leak-site path
      },
      async flush() {},
      async close() {},
    };
    const fake = new FakeChild();
    // capture:frames ⇒ the record carries `raw` (the parsed frame, holding the sentinel).
    const hook = makeSpawnHook(
      throwingSink,
      cfg({ capture: "frames", out: "/tmp/x" }),
      (m) => logs.push(m),
      () => fake,
    );
    const proc = hook(spawnOpts());

    const frame =
      JSON.stringify({ type: "user", message: { role: "user", content: SENTINEL } }) + "\n";
    (proc.stdin as PassThrough).write(frame);
    (proc.stdin as PassThrough).end();
    await once(fake.stdin, "finish"); // in-tap has decorated → emit threw → guarded logged

    expect(logs.length).toBeGreaterThan(0);
    for (const line of logs) {
      // (1) the sentinel (frame content) NEVER reaches a log.
      expect(line).not.toContain(SENTINEL);
      // (2) the logged record matches redactForLog shape: only the whitelisted metadata keys.
      const json = line.slice(line.indexOf("{"));
      const parsed = JSON.parse(json) as Record<string, unknown>;
      const allowed = new Set(
        Object.keys(redactForLog({} as never)).concat([
          "seq",
          "dir",
          "frameType",
          "frameSubtype",
          "correlationId",
        ]),
      );
      for (const key of Object.keys(parsed)) {
        expect(allowed.has(key)).toBe(true);
      }
      expect("raw" in parsed).toBe(false);
      expect(parsed.frameType).toBe("user");
      expect(parsed.dir).toBe("in");
    }
  });
});

// --- createLocalQueryFactory integration ---------------------------------------------

const noopPermission: ResolvePermission = (async () => ({
  behavior: "allow",
})) as unknown as ResolvePermission;

function fakeSdk(): { sdk: AgentSdk; calls: Array<{ options: Options }> } {
  const calls: Array<{ options: Options }> = [];
  const sdk: AgentSdk = {
    query: ((args: { options: Options }) => {
      calls.push(args);
      return {
        async next() {
          return { value: undefined, done: true };
        },
        async interrupt() {},
        async setModel() {},
        close() {},
        async initializationResult() {
          return {};
        },
      };
    }) as unknown as AgentSdk["query"],
    forkSession: (async () => ({ sessionId: "f" })) as unknown as AgentSdk["forkSession"],
    getSessionMessages: (async () => []) as unknown as AgentSdk["getSessionMessages"],
  };
  return { sdk, calls };
}

function baseParams(over: Partial<CreateQueryParams> = {}): CreateQueryParams {
  return {
    input: (async function* () {})(),
    cwd: "/tmp",
    sessionId: "acp-1",
    firstCreate: true,
    resume: undefined,
    resumeSessionAt: undefined,
    model: undefined,
    canUseTool: noopPermission,
    abort: new AbortController(),
    ...over,
  };
}

describe("createLocalQueryFactory — Form-B threading", () => {
  const SHIM_KEYS = ["CLAUDE_ACP_SHIM", "CLAUDE_ACP_SHIM_CAPTURE", "CLAUDE_ACP_SHIM_OUT"] as const;
  const saved: Record<string, string | undefined> = {};
  afterEach(() => {
    for (const k of SHIM_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
  function setEnv(vals: Partial<Record<(typeof SHIM_KEYS)[number], string>>): void {
    for (const k of SHIM_KEYS) {
      saved[k] = process.env[k];
      if (vals[k] === undefined) delete process.env[k];
      else process.env[k] = vals[k]!;
    }
  }

  it("SHIM=off (with a STALE CAPTURE=frames env) → options pass through, NO hook, no crash", async () => {
    // A leftover CAPTURE=frames with no OUT would make readShimConfig fail-close — but SHIM
    // is off, so config must not be parsed at all. The factory must build fine.
    setEnv({ CLAUDE_ACP_SHIM: "off", CLAUDE_ACP_SHIM_CAPTURE: "frames" });
    const { sdk, calls } = fakeSdk();
    const factory = createLocalQueryFactory(sdk);
    await factory(baseParams());
    expect(calls[0]!.options.spawnClaudeCodeProcess).toBeUndefined();
    // the ordinary options are still built faithfully (off = byte-identical path).
    expect(calls[0]!.options.sessionId).toBe("acp-1");
    expect(calls[0]!.options.extraArgs).toEqual({ "replay-user-messages": "" });
  });

  it("SHIM=on → options gain spawnClaudeCodeProcess; params.env (session isolation) survives", async () => {
    setEnv({ CLAUDE_ACP_SHIM: "on" }); // no OUT ⇒ in-memory sink, no filesystem
    const { sdk, calls } = fakeSdk();
    const factory = createLocalQueryFactory(sdk);
    const env = { CLAUDE_CONFIG_DIR: "/cfg/acp-1", CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE: "ns" };
    await factory(baseParams({ env }));
    expect(typeof calls[0]!.options.spawnClaudeCodeProcess).toBe("function");
    expect(calls[0]!.options.env).toBe(env); // untouched by reference (F1)
    expect(calls[0]!.options.env).toEqual({
      CLAUDE_CONFIG_DIR: "/cfg/acp-1",
      CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE: "ns",
    });
  });

  it("SHIM=on installs a SINGLE process 'exit' close hook across many factories (A2, no leak)", () => {
    // No OUT ⇒ in-memory sink, so the registered exit-close is a harmless no-op at real exit.
    setEnv({ CLAUDE_ACP_SHIM: "on" });
    const before = process.listenerCount("exit");
    createLocalQueryFactory(fakeSdk().sdk);
    const afterFirst = process.listenerCount("exit");
    createLocalQueryFactory(fakeSdk().sdk);
    createLocalQueryFactory(fakeSdk().sdk);
    const afterMany = process.listenerCount("exit");
    // At most ONE new 'exit' listener total (0 if a prior test already installed it), and it
    // never grows with additional factories — no per-factory listener accumulation.
    expect(afterFirst - before).toBeLessThanOrEqual(1);
    expect(afterMany).toBe(afterFirst);
  });
});
