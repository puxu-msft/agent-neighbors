import { test, expect } from "bun:test";
import { createLocalSdkDriver, type AgentSdk } from "../src/driver/local-sdk.ts";
import type { ResolvePermission } from "../src/driver/types.ts";

// The local driver is the extracted sdk.query+tapSessionId block: it must build the SDK query args
// faithfully (resume vs sessionId, resumeSessionAt, canUseTool) and capture session_id from system/init.

function stubSdk(over: Partial<AgentSdk> = {}): { sdk: AgentSdk; calls: any[] } {
  const calls: any[] = [];
  const sdk: AgentSdk = {
    query: ((args: any) => {
      calls.push(args);
      return (async function* () {
        yield { type: "system", subtype: "init", session_id: "sdk-123" };
        yield { type: "assistant", message: { content: [{ type: "text", text: "hi" }] } };
        yield { type: "result", subtype: "success", stop_reason: "end_turn" };
      })();
    }) as unknown as AgentSdk["query"],
    forkSession: (async () => ({ sessionId: "forked-1" })) as unknown as AgentSdk["forkSession"],
    getSessionMessages: (async () => [
      { role: "user" },
    ]) as unknown as AgentSdk["getSessionMessages"],
    ...over,
  };
  return { sdk, calls };
}

const noopResolve = (async () => ({
  behavior: "allow",
  updatedInput: {},
})) as unknown as ResolvePermission;

test("runTurn yields the SDK stream and captures session_id from system/init", async () => {
  const { sdk } = stubSdk();
  const driver = createLocalSdkDriver(sdk);
  let captured: string | undefined;
  const out: any[] = [];
  const abort = new AbortController();
  for await (const m of driver.runTurn({
    prompt: "hello",
    cwd: "/tmp",
    sessionId: "acp-1",
    firstPrompt: true,
    sdkSessionId: undefined,
    resumeSessionAt: undefined,
    abort,
    resolvePermission: noopResolve,
    onSessionId: (id) => {
      captured = id;
    },
  }))
    out.push(m);
  expect(out.map((m) => m.type)).toEqual(["system", "assistant", "result"]);
  expect(captured).toBe("sdk-123");
});

test("first prompt passes sessionId (adopt); later prompt passes resume + resumeSessionAt", async () => {
  const { sdk, calls } = stubSdk();
  const driver = createLocalSdkDriver(sdk);
  const abort = new AbortController();
  // first
  for await (const _ of driver.runTurn({
    prompt: "a",
    cwd: "/c",
    sessionId: "s1",
    firstPrompt: true,
    sdkSessionId: undefined,
    resumeSessionAt: undefined,
    abort,
    resolvePermission: noopResolve,
    onSessionId: () => {},
  }))
    void _;
  // resume with a rewind point
  for await (const _ of driver.runTurn({
    prompt: "b",
    cwd: "/c",
    sessionId: "s1",
    firstPrompt: false,
    sdkSessionId: "sdk-123",
    resumeSessionAt: "uuid-9",
    abort,
    resolvePermission: noopResolve,
    onSessionId: () => {},
  }))
    void _;

  expect(calls[0].options.sessionId).toBe("s1");
  expect(calls[0].options.resume).toBeUndefined();
  expect(calls[0].options.resumeSessionAt).toBeUndefined();
  expect(calls[1].options.resume).toBe("sdk-123");
  expect(calls[1].options.sessionId).toBeUndefined();
  expect(calls[1].options.resumeSessionAt).toBe("uuid-9");
  // resolvePermission is forwarded as the SDK canUseTool
  expect(calls[0].options.canUseTool).toBe(noopResolve);
});

test("forkSession / getSessionMessages delegate to the sdk", async () => {
  const { sdk } = stubSdk();
  const driver = createLocalSdkDriver(sdk);
  expect(await driver.forkSession("sdk-1", { dir: "/c" })).toEqual({ sessionId: "forked-1" });
  expect(await driver.getSessionMessages("sdk-1", { dir: "/c" })).toEqual([{ role: "user" }]);
});
