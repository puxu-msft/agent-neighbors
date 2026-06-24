import { test, expect } from "bun:test";
import { Session } from "../src/session";
import { makeIdGen } from "../src/ids";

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

async function waitFor(pred: () => boolean, ms: number) {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error("timeout waiting for predicate");
    await new Promise((r) => setTimeout(r, 10));
  }
}
