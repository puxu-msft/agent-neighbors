import { test, expect } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import { Session } from "../cloud-driver/session";
import { makeIdGen } from "../core/ids";

test("a user.message drives running -> agent.message(echo) -> status_idle", async () => {
  const events: any[] = [];
  const sess = new Session({
    id: "session_1",
    argv: ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`],
    idGen: makeIdGen("tst"),
    now: () => "2026-06-24T00:00:00.000Z",
    onEvent: (e) => events.push(e),
  });
  sess.start();
  await sess.send({ type: "user.message", content: "hi" });

  await waitFor(() => events.some((e) => e.type === "session.status_idle"), 3000);

  const types = events.map((e) => e.type);
  expect(types).toEqual(["session.status_running", "agent.message", "session.status_idle"]);
  const msg = events.find((e) => e.type === "agent.message");
  expect(msg.content[0].text).toBe("echo:hi");
  expect(msg.id.startsWith("sevt_")).toBe(true);
  expect(msg.processed_at).toBe("2026-06-24T00:00:00.000Z");
  sess.stop();
});

test("child crash mid-run emits session.error then session.status_terminated", async () => {
  process.env.CCM_FAKE_CRASH = "1";
  try {
    const events: any[] = [];
    const sess = new Session({
      id: "session_crash",
      argv: ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`],
      idGen: makeIdGen("crash"),
      now: () => "2026-06-24T00:00:00.000Z",
      onEvent: (e) => events.push(e),
    });
    sess.start();
    await sess.send({ type: "user.message", content: "boom" });
    await waitFor(() => events.some((e) => e.type === "session.status_terminated"), 3000);
    const types = events.map((e) => e.type);
    expect(types).toContain("session.error");
    expect(types).toContain("session.status_terminated");
    // status_running emitted on send; then crash -> error -> terminated. No status_idle.
    expect(types).not.toContain("session.status_idle");
  } finally {
    delete process.env.CCM_FAKE_CRASH;
  }
});

test("interrupt forces status_idle with a union-valid stop_reason {type:'end_turn'}", async () => {
  const events: any[] = [];
  const sess = new Session({
    id: "session_int",
    argv: ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`],
    idGen: makeIdGen("int"),
    now: () => "2026-06-24T00:00:00.000Z",
    onEvent: (e) => events.push(e),
  });
  sess.start();
  await sess.send({ type: "interrupt" });
  const idle = events.find((e) => e.type === "session.status_idle");
  expect(idle).toBeDefined();
  // stop_reason must be a member of the SDK union (end_turn | requires_action | retries_exhausted); "interrupted" is not a member and event_ids belongs only to requires_action.
  expect(idle.stop_reason).toEqual({ type: "end_turn" });
  sess.stop();
});

test("cwd honored: the child spawns in the caller-chosen working directory", async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(`${os.tmpdir()}/ma-cwd-`));
  const events: any[] = [];
  const sess = new Session({
    id: "session_cwd",
    argv: ["node", `${import.meta.dir}/fixtures/fake-claude-cwd.mjs`],
    idGen: makeIdGen("cwd"),
    now: () => "2026-06-24T00:00:00.000Z",
    onEvent: (e) => events.push(e),
    cwd: dir,
  });
  sess.start();
  await sess.send({ type: "user.message", content: "where" });
  await waitFor(() => events.some((e) => e.type === "agent.message"), 3000);
  const msg = events.find((e) => e.type === "agent.message");
  expect(msg.content[0].text).toBe(`cwd:${dir}`);
  sess.stop();
});

test("no-cwd regression: the child inherits the test process cwd (byte-equivalent to today)", async () => {
  const events: any[] = [];
  const sess = new Session({
    id: "session_nocwd",
    argv: ["node", `${import.meta.dir}/fixtures/fake-claude-cwd.mjs`],
    idGen: makeIdGen("nocwd"),
    now: () => "2026-06-24T00:00:00.000Z",
    onEvent: (e) => events.push(e),
  });
  sess.start();
  await sess.send({ type: "user.message", content: "where" });
  await waitFor(() => events.some((e) => e.type === "agent.message"), 3000);
  const msg = events.find((e) => e.type === "agent.message");
  expect(msg.content[0].text).toBe(`cwd:${fs.realpathSync(process.cwd())}`);
  sess.stop();
});

// --- captureStderr (S2 Phase 2 / N4) -------------------------------------------------------------
// S2 reawaken (Task 4) must read claude's stderr to match "No conversation found with session ID"
// on a --resume of a missing transcript. captureStderr:true spawns the child with stderr:"pipe" and
// exposes the child's stderr via `lastStderr`; default/off keeps stderr:"inherit" (byte-equivalent
// create path — lastStderr stays empty). Observed at a REAL spawn point via a stderr-writing fake.

test("captureStderr:true exposes the child's stderr via lastStderr (piped, not inherited)", async () => {
  const events: any[] = [];
  const sess = new Session({
    id: "session_stderr_on",
    argv: ["node", `${import.meta.dir}/fixtures/fake-claude-stderr.mjs`],
    idGen: makeIdGen("stderron"),
    now: () => "2026-06-24T00:00:00.000Z",
    onEvent: (e) => events.push(e),
    captureStderr: true,
  });
  sess.start();
  await sess.send({ type: "user.message", content: "go" });
  await waitFor(() => sess.lastStderr.includes("No conversation found"), 3000);
  expect(sess.lastStderr).toContain("No conversation found with session ID");
  sess.stop();
});

test("captureStderr off (default): stderr inherited, lastStderr stays empty; turn still runs", async () => {
  const events: any[] = [];
  const sess = new Session({
    id: "session_stderr_off",
    argv: ["node", `${import.meta.dir}/fixtures/fake-claude-stderr.mjs`],
    idGen: makeIdGen("stderroff"),
    now: () => "2026-06-24T00:00:00.000Z",
    onEvent: (e) => events.push(e),
    // no captureStderr → default (inherit); the fake's stderr line goes to the parent, not `lastStderr`
  });
  sess.start();
  await sess.send({ type: "user.message", content: "go" });
  await waitFor(() => events.some((e) => e.type === "agent.message"), 3000);
  expect(sess.lastStderr).toBe(""); // never captured — the create-path spawn is unchanged
  sess.stop();
});

// --- Opt-in native remote-identity env (Phase 4 A) -----------------------------------------------
// An ENV-echoing fake reports the three CLAUDE_CODE_REMOTE* vars the child actually received, so we
// observe the real spawn env at a real spawn point.
function envSession(id: string, salt: string, events: any[], identity?: { sessionId: string; environmentType: string }) {
  return new Session({
    id,
    argv: ["node", `${import.meta.dir}/fixtures/fake-claude-env.mjs`],
    idGen: makeIdGen(salt),
    now: () => "2026-06-24T00:00:00.000Z",
    onEvent: (e) => events.push(e),
    identity,
  });
}

async function observedEnv(sess: Session, events: any[]): Promise<Record<string, string | undefined>> {
  sess.start();
  await sess.send({ type: "user.message", content: "who" });
  await waitFor(() => events.some((e) => e.type === "agent.message"), 3000);
  const msg = events.find((e) => e.type === "agent.message");
  return JSON.parse(msg.content[0].text);
}

test("default-off regression: MA_INJECT_REMOTE_IDENTITY unset -> child env has NO CLAUDE_CODE_REMOTE* vars", async () => {
  const prev = process.env.MA_INJECT_REMOTE_IDENTITY;
  delete process.env.MA_INJECT_REMOTE_IDENTITY;
  try {
    const events: any[] = [];
    const sess = envSession("session_env_off", "envoff", events, { sessionId: "claude-uuid-1", environmentType: "cloud" });
    const env = await observedEnv(sess, events);
    // Even though an identity is provided, the flag is off -> none of the three are injected.
    expect(env.CLAUDE_CODE_REMOTE_SESSION_ID).toBeUndefined();
    expect(env.CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE).toBeUndefined();
    expect(env.CLAUDE_CODE_REMOTE).toBeUndefined();
    sess.stop();
  } finally {
    if (prev === undefined) delete process.env.MA_INJECT_REMOTE_IDENTITY;
    else process.env.MA_INJECT_REMOTE_IDENTITY = prev;
  }
});

test("opt-in: MA_INJECT_REMOTE_IDENTITY=1 + identity -> child env carries all three, values correct", async () => {
  const prev = process.env.MA_INJECT_REMOTE_IDENTITY;
  process.env.MA_INJECT_REMOTE_IDENTITY = "1";
  try {
    const events: any[] = [];
    const sess = envSession("session_env_on", "envon", events, { sessionId: "claude-uuid-42", environmentType: "cloud" });
    const env = await observedEnv(sess, events);
    expect(env.CLAUDE_CODE_REMOTE_SESSION_ID).toBe("claude-uuid-42");
    expect(env.CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE).toBe("cloud");
    expect(env.CLAUDE_CODE_REMOTE).toBe("true");
    sess.stop();
  } finally {
    if (prev === undefined) delete process.env.MA_INJECT_REMOTE_IDENTITY;
    else process.env.MA_INJECT_REMOTE_IDENTITY = prev;
  }
});

test("opt-in but no identity provided: flag=1 without identity -> child env stays clean (no CLAUDE_CODE_REMOTE*)", async () => {
  const prev = process.env.MA_INJECT_REMOTE_IDENTITY;
  process.env.MA_INJECT_REMOTE_IDENTITY = "1";
  try {
    const events: any[] = [];
    const sess = envSession("session_env_noident", "envnoident", events); // identity undefined
    const env = await observedEnv(sess, events);
    expect(env.CLAUDE_CODE_REMOTE_SESSION_ID).toBeUndefined();
    expect(env.CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE).toBeUndefined();
    expect(env.CLAUDE_CODE_REMOTE).toBeUndefined();
    sess.stop();
  } finally {
    if (prev === undefined) delete process.env.MA_INJECT_REMOTE_IDENTITY;
    else process.env.MA_INJECT_REMOTE_IDENTITY = prev;
  }
});

// --- S5 P2: callback-capable credential env (F3, atomic gate) ------------------------------------
// A callback-capable cloud peer's spawn env carries the always-on own-MA-id remote id + the /mcp
// callback credential (the worker's own ma id as MA_MCP_SESSION + url + parent). Observed at a REAL
// spawn point via the env-echoing fake.
function cbEnvSession(id: string, salt: string, events: any[], extra: Partial<{ callbackCapable: boolean; maPeerSession: string; mcpUrl: string; parent: string }>) {
  return new Session({
    id,
    argv: ["node", `${import.meta.dir}/fixtures/fake-claude-env.mjs`],
    idGen: makeIdGen(salt),
    now: () => "2026-06-24T00:00:00.000Z",
    onEvent: (e) => events.push(e),
    ...extra,
  });
}

test("callback-capable: spawn env carries own-MA-id remote id + MA_MCP_SESSION/url/parent (independent of MA_INJECT flag)", async () => {
  const prev = process.env.MA_INJECT_REMOTE_IDENTITY;
  delete process.env.MA_INJECT_REMOTE_IDENTITY; // prove independence from the opt-in identity flag
  try {
    const events: any[] = [];
    const sess = cbEnvSession("session_cb_on", "cbon", events, {
      callbackCapable: true, maPeerSession: "session_cb_on", mcpUrl: "http://127.0.0.1:8787", parent: "operator",
    });
    const env = await observedEnv(sess, events);
    expect(env.CLAUDE_CODE_REMOTE_SESSION_ID).toBe("session_cb_on"); // the OWN MA id (opts.id), not a claude id
    expect(env.MA_MCP_SESSION).toBe("session_cb_on"); // transparent-id: the worker's own ma id (non-secret), not a token
    expect(env.MA_MCP_URL).toBe("http://127.0.0.1:8787");
    expect(env.MA_PARENT_SESSION_ID).toBe("operator");
    sess.stop();
  } finally {
    if (prev === undefined) delete process.env.MA_INJECT_REMOTE_IDENTITY;
    else process.env.MA_INJECT_REMOTE_IDENTITY = prev;
  }
});

test("F3 regression: a NON-callback peer's env carries NONE of the callback vars (no dangling ${VAR})", async () => {
  const prev = process.env.MA_INJECT_REMOTE_IDENTITY;
  delete process.env.MA_INJECT_REMOTE_IDENTITY;
  try {
    const events: any[] = [];
    const sess = cbEnvSession("session_cb_off", "cboff", events, {}); // callbackCapable falsy
    const env = await observedEnv(sess, events);
    expect(env.CLAUDE_CODE_REMOTE_SESSION_ID).toBeUndefined();
    expect(env.MA_MCP_SESSION).toBeUndefined();
    expect(env.MA_MCP_URL).toBeUndefined();
    expect(env.MA_PARENT_SESSION_ID).toBeUndefined();
    sess.stop();
  } finally {
    if (prev === undefined) delete process.env.MA_INJECT_REMOTE_IDENTITY;
    else process.env.MA_INJECT_REMOTE_IDENTITY = prev;
  }
});

test("callback-capable: a worker parent (not operator) is threaded verbatim into MA_PARENT_SESSION_ID", async () => {
  const events: any[] = [];
  const sess = cbEnvSession("session_cb_parent", "cbparent", events, {
    callbackCapable: true, maPeerSession: "session_cb_parent", mcpUrl: "http://127.0.0.1:9999", parent: "ma-parent-42",
  });
  const env = await observedEnv(sess, events);
  expect(env.MA_PARENT_SESSION_ID).toBe("ma-parent-42");
  sess.stop();
});

// --- S5 P2 (F3): the callback-credential invariant is STRUCTURALLY welded ------------------------
// callbackCapable ⟹ maPeerSession && mcpUrl are BOTH present. The `ma-peers` --mcp-config entry (gated on
// callbackCapable alone) emits literal `${MA_MCP_URL}`/`${MA_MCP_SESSION}`; if the env were dropped
// while callbackCapable stayed true, claude would see a dangling `${VAR}` and fail to parse the WHOLE
// --mcp-config (breaking the worker's own mcp_servers — the exact F3 failure). So the invalid combo must
// be IMPOSSIBLE TO CONSTRUCT, not a 3-call-site convention: the Session constructor throws loud.

test("F3 weld: constructing a callbackCapable session with a MISSING maPeerSession throws (impossible to construct)", () => {
  const events: any[] = [];
  // A desync where a future caller flags callbackCapable:true but forgets the id must fail LOUD at
  // construction — never silently drop the env and emit a dangling `${MA_MCP_SESSION}`.
  expect(() => cbEnvSession("session_cb_no_token", "cbnotok", events, {
    callbackCapable: true, mcpUrl: "http://127.0.0.1:8787", parent: "operator", // maPeerSession MISSING
  })).toThrow(/callbackCapable requires both maPeerSession and mcpUrl/);
});

test("F3 weld: constructing a callbackCapable session with a MISSING mcpUrl throws (impossible to construct)", () => {
  const events: any[] = [];
  expect(() => cbEnvSession("session_cb_no_url", "cbnourl", events, {
    callbackCapable: true, maPeerSession: "session_cb_no_url", parent: "operator", // mcpUrl MISSING
  })).toThrow(/callbackCapable requires both maPeerSession and mcpUrl/);
});

test("F3 weld: a NON-callback session with no token/url constructs fine (invariant only binds callback-capable)", () => {
  const events: any[] = [];
  // The invariant must NOT fire for a plain (non-callback) peer that legitimately carries none of them.
  expect(() => cbEnvSession("session_cb_absent", "cbabsent", events, {})).not.toThrow();
});

async function waitFor(pred: () => boolean, ms: number) {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error("timeout waiting for predicate");
    await new Promise((r) => setTimeout(r, 10));
  }
}

function toolSession(id: string, salt: string, events: any[]) {
  return new Session({
    id,
    argv: ["node", `${import.meta.dir}/fixtures/fake-claude-tool.mjs`],
    idGen: makeIdGen(salt),
    now: () => "2026-06-24T00:00:00.000Z",
    onEvent: (e) => events.push(e),
  });
}

test("a permission-gated tool emits agent.tool_use then status_idle{requires_action} keyed by the event id", async () => {
  const events: any[] = [];
  const sess = toolSession("session_tool", "tool", events);
  sess.start();
  await sess.send({ type: "user.message", content: "please USE_TOOL now" });

  await waitFor(() => events.some((e) => e.type === "session.status_idle" && e.stop_reason?.type === "requires_action"), 3000);

  const toolUse = events.find((e) => e.type === "agent.tool_use");
  expect(toolUse).toBeDefined();
  expect(toolUse.name).toBe("Write");
  expect(toolUse.id.startsWith("sevt_")).toBe(true); // event id, not the claude toolu_ id
  const idle = events.find((e) => e.type === "session.status_idle");
  expect(idle.stop_reason).toEqual({ type: "requires_action", event_ids: [toolUse.id] });
  sess.stop();
});

test("allow confirmation writes control_response -> status_running -> tool_result -> status_idle{end_turn}", async () => {
  const events: any[] = [];
  const sess = toolSession("session_allow", "allow", events);
  sess.start();
  await sess.send({ type: "user.message", content: "USE_TOOL" });
  await waitFor(() => events.some((e) => e.stop_reason?.type === "requires_action"), 3000);

  const toolUse = events.find((e) => e.type === "agent.tool_use");
  await sess.send({ type: "user.tool_confirmation", result: "allow", tool_use_id: toolUse.id } as any);

  await waitFor(() => events.some((e) => e.type === "session.status_idle" && e.stop_reason?.type === "end_turn"), 3000);
  const result = events.find((e) => e.type === "agent.tool_result");
  expect(result.tool_use_id).toBe(toolUse.id); // correlated to the event id, not toolu_
  expect(result.is_error).toBe(false);
  expect(result.content?.[0]?.text).toBe("confirmed:allow"); // the Session wrote behavior:allow
  expect(events.some((e) => e.type === "session.status_running")).toBe(true);
  sess.stop();
});

test("deny confirmation writes a deny control_response (tool_result echoes deny)", async () => {
  const events: any[] = [];
  const sess = toolSession("session_deny", "deny", events);
  sess.start();
  await sess.send({ type: "user.message", content: "USE_TOOL" });
  await waitFor(() => events.some((e) => e.stop_reason?.type === "requires_action"), 3000);

  const toolUse = events.find((e) => e.type === "agent.tool_use");
  await sess.send({ type: "user.tool_confirmation", result: "deny", tool_use_id: toolUse.id, deny_message: "no" } as any);

  await waitFor(() => events.some((e) => e.type === "agent.tool_result"), 3000);
  const result = events.find((e) => e.type === "agent.tool_result");
  expect(result.content?.[0]?.text).toBe("confirmed:deny");
  expect(result.is_error).toBe(true);
  sess.stop();
});

test("two pending tools: resolving one re-emits requires_action with the remaining event id", async () => {
  const events: any[] = [];
  const sess = toolSession("session_two", "two", events);
  sess.start();
  await sess.send({ type: "user.message", content: "USE_TWO" });

  await waitFor(() => events.some((e) => e.stop_reason?.type === "requires_action" && e.stop_reason.event_ids.length === 2), 3000);
  const firstIdle = [...events].reverse().find((e) => e.stop_reason?.type === "requires_action");
  const [id1, id2] = firstIdle.stop_reason.event_ids;

  await sess.send({ type: "user.tool_confirmation", result: "allow", tool_use_id: id1 } as any);
  await waitFor(() => events.some((e) => e.stop_reason?.type === "requires_action" && e.stop_reason.event_ids.length === 1 && e.stop_reason.event_ids[0] === id2), 3000);

  // resolve the second -> turn resumes -> end_turn
  await sess.send({ type: "user.tool_confirmation", result: "allow", tool_use_id: id2 } as any);
  await waitFor(() => events.some((e) => e.type === "session.status_idle" && e.stop_reason?.type === "end_turn"), 3000);
  sess.stop();
});

test("interrupt during a pending gate clears it; a later confirmation is a no-op (no write to a dead child)", async () => {
  const events: any[] = [];
  const sess = toolSession("session_int_gate", "intgate", events);
  sess.start();
  await sess.send({ type: "user.message", content: "USE_TOOL" });
  await waitFor(() => events.some((e) => e.stop_reason?.type === "requires_action"), 3000);
  const toolUse = events.find((e) => e.type === "agent.tool_use");

  await sess.send({ type: "interrupt" });
  const after = events.length;
  // The gate was cleared by the interrupt, so confirming it now must do nothing.
  await sess.send({ type: "user.tool_confirmation", result: "allow", tool_use_id: toolUse.id } as any);
  expect(events.length).toBe(after);
  sess.stop();
});

test("double-confirm of a resolved gate is a no-op (idempotent)", async () => {
  const events: any[] = [];
  const sess = toolSession("session_idem", "idem", events);
  sess.start();
  await sess.send({ type: "user.message", content: "USE_TOOL" });
  await waitFor(() => events.some((e) => e.stop_reason?.type === "requires_action"), 3000);
  const toolUse = events.find((e) => e.type === "agent.tool_use");
  await sess.send({ type: "user.tool_confirmation", result: "allow", tool_use_id: toolUse.id } as any);
  await waitFor(() => events.some((e) => e.stop_reason?.type === "end_turn"), 3000);
  const before = events.length;
  await sess.send({ type: "user.tool_confirmation", result: "allow", tool_use_id: toolUse.id } as any); // already resolved
  expect(events.length).toBe(before); // no new events
  sess.stop();
});
