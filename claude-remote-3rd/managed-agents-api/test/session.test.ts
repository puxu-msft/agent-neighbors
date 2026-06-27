import { test, expect } from "bun:test";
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
  expect(msg.text).toBe("echo:hi");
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

async function waitFor(pred: () => boolean, ms: number) {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error("timeout waiting for predicate");
    await new Promise((r) => setTimeout(r, 10));
  }
}
