import { test, expect } from "bun:test";
import { createCodexDriver } from "../codex-driver";
import { EVENT, ACTION } from "../../codex-broker/src/codex/events.mjs";
import type { MaEvent } from "../core/types";

// A fake CodexSession + CodexConnection mirroring the codex-broker surface the
// driver depends on (inject/interrupt/resolveGate/onEvent/threadId + openThread/
// closeThread). No real codex, $0.
function makeFakeConnection() {
  let n = 0;
  const sessions: any[] = [];
  const connection = {
    async openThread(opts: any) {
      const listeners = new Set<(e: any) => void>();
      const session: any = {
        threadId: `thr_${++n}`,
        gateTimeoutMs: opts?.gateTimeoutMs,
        injected: [] as string[],
        interrupts: 0,
        resolved: [] as any[],
        gateAliveIds: new Set<number>(), // gate ids resolveGate will return true for
        onEvent(fn: (e: any) => void) { listeners.add(fn); return () => listeners.delete(fn); },
        async inject(text: string) { session.injected.push(text); },
        async interrupt() { session.interrupts++; },
        resolveGate(gateId: number, result: any) {
          session.resolved.push({ gateId, result });
          if (!session.gateAliveIds.has(gateId)) return false; // timed-out / unknown gate
          session.gateAliveIds.delete(gateId);
          return true;
        },
        emit(e: any) { for (const fn of listeners) fn(e); },
      };
      sessions.push(session);
      return session;
    },
    closed: [] as string[],
    closeThread(threadId: string) { connection.closed.push(threadId); },
  };
  return { connection, sessions };
}

function makeDriver(connection: any) {
  let seq = 0;
  const events: MaEvent[] = [];
  const driver = createCodexDriver({
    connection,
    onEvent: (e) => events.push(e),
    idGen: () => `sevt_${++seq}`,
    now: () => "T",
  });
  return { driver, events };
}

test("start opens a thread with a widened gate timeout, subscribes, emits status_running", async () => {
  const { connection, sessions } = makeFakeConnection();
  const { driver, events } = makeDriver(connection);
  await driver.start({ sessionId: "sess_1" });
  expect(sessions.length).toBe(1);
  expect(sessions[0].gateTimeoutMs).toBeGreaterThan(120_000); // C1: exceeds codex's 120s default
  expect(events.some((e) => e.type === "session.status_running")).toBe(true);
  expect(driver.liveSessionIds()).toEqual(["sess_1"]);
});

test("send user.message injects into the session", async () => {
  const { connection, sessions } = makeFakeConnection();
  const { driver } = makeDriver(connection);
  await driver.start({ sessionId: "sess_1" });
  await driver.send("sess_1", { type: "user.message", content: "do it" });
  expect(sessions[0].injected).toEqual(["do it"]);
});

test("assistant output is forwarded as agent.message", async () => {
  const { connection, sessions } = makeFakeConnection();
  const { driver, events } = makeDriver(connection);
  await driver.start({ sessionId: "sess_1" });
  sessions[0].emit({ kind: EVENT.MESSAGE, text: "hello" });
  expect(events.some((e) => e.type === "agent.message" && (e as any).content?.[0]?.text === "hello")).toBe(true);
});

test("gate round-trip: REQUIRES_ACTION → requires_action idle → tool_confirmation → resolveGate accept", async () => {
  const { connection, sessions } = makeFakeConnection();
  const { driver, events } = makeDriver(connection);
  await driver.start({ sessionId: "sess_1" });
  const s = sessions[0];
  s.gateAliveIds.add(42); // gate 42 is live
  s.emit({ kind: EVENT.REQUIRES_ACTION, gateId: 42, actionType: ACTION.APPROVAL, prompt: "ok?", raw: {} });

  const idleEv = events.find((e) => e.type === "session.status_idle" && (e as any).stop_reason?.type === "requires_action");
  expect(idleEv).toBeTruthy();
  const maEventId = (idleEv as any).stop_reason.event_ids[0];
  expect(typeof maEventId).toBe("string");
  // the agent.tool_use carrying the gate has that same id
  expect(events.some((e) => e.type === "agent.tool_use" && e.id === maEventId)).toBe(true);

  await driver.send("sess_1", { type: "user.tool_confirmation", tool_use_id: maEventId, result: "allow" } as any);
  expect(s.resolved).toEqual([{ gateId: 42, result: { decision: "accept" } }]);
});

test("C1: a confirmation for an already-timed-out gate emits an informational session.notice + resume, not silent drop", async () => {
  const { connection, sessions } = makeFakeConnection();
  const { driver, events } = makeDriver(connection);
  await driver.start({ sessionId: "sess_1" });
  const s = sessions[0];
  // gate 7 is NOT in gateAliveIds → resolveGate returns false (self-declined)
  s.emit({ kind: EVENT.REQUIRES_ACTION, gateId: 7, actionType: ACTION.APPROVAL, prompt: "?", raw: {} });
  const idleEv = events.find((e) => (e as any).stop_reason?.type === "requires_action");
  const maEventId = (idleEv as any).stop_reason.event_ids[0];
  const before = events.length;
  await driver.send("sess_1", { type: "user.tool_confirmation", tool_use_id: maEventId, result: "allow" } as any);
  const after = events.slice(before);
  // The session LIVES (status_running follows) → an informational session.notice, NOT a session.error.
  const noticeIdx = after.findIndex((e) => e.type === "session.notice");
  const runningIdx = after.findIndex((e) => e.type === "session.status_running");
  expect(noticeIdx).toBeGreaterThanOrEqual(0);
  expect((after[noticeIdx] as any).notice).toBe("codex-gate-expired");
  expect(runningIdx).toBeGreaterThan(noticeIdx); // notice THEN status_running (session continues)
  expect(after.some((e) => e.type === "session.error")).toBe(false); // never a genuine error for a living session
});

test("interrupt maps to session.interrupt", async () => {
  const { connection, sessions } = makeFakeConnection();
  const { driver } = makeDriver(connection);
  await driver.start({ sessionId: "sess_1" });
  await driver.send("sess_1", { type: "user.interrupt" });
  expect(sessions[0].interrupts).toBe(1);
});

test("stop unsubscribes + closes the thread (local detach) + frees the session id", async () => {
  const { connection, sessions } = makeFakeConnection();
  const { driver } = makeDriver(connection);
  await driver.start({ sessionId: "sess_1" });
  driver.stop("sess_1");
  expect(connection.closed).toEqual([sessions[0].threadId]);
  expect(driver.liveSessionIds()).toEqual([]);
});
