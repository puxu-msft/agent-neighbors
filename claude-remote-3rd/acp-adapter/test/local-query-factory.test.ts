import { test, expect } from "bun:test";
import { createLocalQueryFactory, type AgentSdk } from "../src/driver/local-sdk.ts";
import type { CreateQueryParams } from "../src/consumer.ts";
import type { ResolvePermission } from "../src/driver/types.ts";
import type { SdkMessage } from "../src/reducer/types.ts";

// The long-lived local query factory (Phase C): it must build the SDK query options
// faithfully (sessionId vs resume + resumeSessionAt, replay-user-messages,
// includePartialMessages), map resume-not-found to resourceNotFound, and tap the
// first system:init for the drift warning + session_id reconciliation.

const noopPermission: ResolvePermission = (async () => ({
  behavior: "allow",
})) as unknown as ResolvePermission;

/** A fake SDK Query: records the args, and yields a scripted stream. */
function fakeSdk(opts: { initThrows?: Error; stream?: SdkMessage[] } = {}): {
  sdk: AgentSdk;
  calls: any[];
} {
  const calls: any[] = [];
  const stream = opts.stream ?? [
    {
      type: "system",
      subtype: "init",
      session_id: "sdk-xyz",
      claude_code_version: "9.9.9",
    } as unknown as SdkMessage,
    {
      type: "result",
      subtype: "success",
      uuid: "u",
      usage: {},
      stop_reason: "end_turn",
    } as unknown as SdkMessage,
  ];
  const sdk: AgentSdk = {
    query: ((args: any) => {
      const setModelCalls: Array<string | undefined> = [];
      args.setModelCalls = setModelCalls; // expose on the recorded call for assertions
      calls.push(args);
      let i = 0;
      return {
        async next() {
          if (i < stream.length) {
            return { value: stream[i++], done: false };
          }
          return { value: undefined, done: true };
        },
        async interrupt() {},
        async setModel(model?: string) {
          setModelCalls.push(model);
        },
        close() {},
        async initializationResult() {
          if (opts.initThrows) {
            throw opts.initThrows;
          }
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

test("first create passes options.sessionId (no resume); replay + partials on", async () => {
  const { sdk, calls } = fakeSdk();
  const factory = createLocalQueryFactory(sdk);
  await factory(baseParams({ firstCreate: true }));
  const o = calls[0].options;
  expect(o.sessionId).toBe("acp-1");
  expect(o.resume).toBeUndefined();
  expect(o.resumeSessionAt).toBeUndefined();
  expect(o.includePartialMessages).toBe(true);
  expect(o.extraArgs).toEqual({ "replay-user-messages": "" });
  expect(o.canUseTool).toBe(noopPermission);
});

test("recreation passes resume + resumeSessionAt (no sessionId)", async () => {
  const { sdk, calls } = fakeSdk();
  const factory = createLocalQueryFactory(sdk);
  await factory(baseParams({ firstCreate: false, resume: "sdk-9", resumeSessionAt: "uuid-7" }));
  const o = calls[0].options;
  expect(o.resume).toBe("sdk-9");
  expect(o.sessionId).toBeUndefined();
  expect(o.resumeSessionAt).toBe("uuid-7");
});

test("model is passed as options.model when set, omitted when undefined (Phase E setModel)", async () => {
  const { sdk, calls } = fakeSdk();
  const factory = createLocalQueryFactory(sdk);
  await factory(baseParams({ model: "claude-opus-4-8" }));
  expect(calls[0].options.model).toBe("claude-opus-4-8");
  await factory(baseParams({ model: undefined }));
  expect("model" in calls[1].options).toBe(false); // omitted, not model:undefined
});

test("the wrapped query delegates setModel to the SDK query (Phase E)", async () => {
  const { sdk, calls } = fakeSdk();
  const factory = createLocalQueryFactory(sdk);
  const q = await factory(baseParams());
  await q.setModel("claude-haiku-4-5");
  expect(calls[0].setModelCalls).toEqual(["claude-haiku-4-5"]);
});

test("resume-not-found from initializationResult maps to resourceNotFound", async () => {
  const { sdk } = fakeSdk({ initThrows: new Error("No conversation found with session ID abc") });
  const factory = createLocalQueryFactory(sdk);
  await expect(factory(baseParams({ firstCreate: false, resume: "abc" }))).rejects.toMatchObject({
    code: expect.any(Number),
  });
});

test("a first-create init failure is NOT swallowed as resourceNotFound (rethrown)", async () => {
  const { sdk } = fakeSdk({ initThrows: new Error("boom unrelated") });
  const factory = createLocalQueryFactory(sdk);
  await expect(factory(baseParams({ firstCreate: true }))).rejects.toThrow(/boom unrelated/);
});

test("next() taps the first system:init and forwards session_id via onSessionId", async () => {
  const { sdk } = fakeSdk();
  const factory = createLocalQueryFactory(sdk);
  let reconciled: string | undefined;
  const q = await factory(
    baseParams({
      onSessionId: (id) => {
        reconciled = id;
      },
    }),
  );
  const first = await q.next();
  expect((first.value as any).type).toBe("system");
  expect(reconciled).toBe("sdk-xyz");
});

test("session_id is reconciled from ANY message, not only system:init (stock parity, F2)", async () => {
  // system:init carries NO session_id (simulating initializationResult() having
  // consumed it); a later message carries it. The tap must still reconcile.
  const stream = [
    { type: "system", subtype: "init", claude_code_version: "9.9.9" } as unknown as SdkMessage,
    {
      type: "result",
      subtype: "success",
      uuid: "u",
      session_id: "sdk-from-result",
      usage: {},
      stop_reason: "end_turn",
    } as unknown as SdkMessage,
  ];
  const { sdk } = fakeSdk({ stream });
  const factory = createLocalQueryFactory(sdk);
  let reconciled: string | undefined;
  const q = await factory(
    baseParams({
      onSessionId: (id) => {
        reconciled = id;
      },
    }),
  );
  await q.next(); // init — no session_id
  expect(reconciled).toBeUndefined();
  await q.next(); // result — carries session_id
  expect(reconciled).toBe("sdk-from-result");
});

test("CLAUDE_CODE_EXECUTABLE escape hatch → options.pathToClaudeCodeExecutable (set), omitted when unset", async () => {
  // The SDK never reads CLAUDE_CODE_EXECUTABLE itself — it resolves its native `claude` via
  // require.resolve of its platform optional dep (which under bun also consults bun's global
  // install cache). This escape hatch bridges the env var into pathToClaudeCodeExecutable so
  // claude can be pinned/overridden (offline, a specific build, or a plain-node run that has
  // no bun-cache fallback).
  const saved = process.env.CLAUDE_CODE_EXECUTABLE;
  try {
    process.env.CLAUDE_CODE_EXECUTABLE = "/opt/claude/bin/claude";
    const set = fakeSdk();
    await createLocalQueryFactory(set.sdk)(baseParams());
    expect(set.calls[0].options.pathToClaudeCodeExecutable).toBe("/opt/claude/bin/claude");

    delete process.env.CLAUDE_CODE_EXECUTABLE;
    const unset = fakeSdk();
    await createLocalQueryFactory(unset.sdk)(baseParams());
    // omitted, not pathToClaudeCodeExecutable:undefined — SDK's require.resolve default stays intact
    expect("pathToClaudeCodeExecutable" in unset.calls[0].options).toBe(false);
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CODE_EXECUTABLE;
    else process.env.CLAUDE_CODE_EXECUTABLE = saved;
  }
});
