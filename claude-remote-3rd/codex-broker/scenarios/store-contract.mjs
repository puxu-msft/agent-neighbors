/**
 * store-contract — no-billing scenario for the thread-registry SQLite store.
 *
 * Verifies (temp dir, $0):
 *   - put/get/list/delete round-trip
 *   - persistence across a close+reopen (durability)
 *   - corrupt-quarantine: a garbage db file is set aside and a fresh one opens
 *
 * Run: bun scenarios/store-contract.mjs
 */
import { mkdtempSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "../src/state/store.mjs";

let failures = 0;
function check(label, cond) {
  console.log(`${cond ? "✓" : "✗"} ${label}`);
  if (!cond) failures++;
}

function run() {
  const dir = mkdtempSync(join(tmpdir(), "codex-broker-store-"));
  try {
    let store = createStore(dir);

    const row = { peerId: "codex-p1", threadId: "thr_1", sessionId: "sess_1", path: "/roll/1.jsonl", alias: "amber-fox", status: "active" };
    store.putThread(row);
    check("get returns the put row", store.getThread("codex-p1")?.threadId === "thr_1");

    store.putThread({ peerId: "codex-p2", threadId: "thr_2", sessionId: "sess_2", path: null, alias: "blue-jay", status: "active" });
    check("list returns both rows", store.listThreads().length === 2);

    store.deleteThread("codex-p2");
    check("delete removes the row", store.getThread("codex-p2") === undefined && store.listThreads().length === 1);

    // durability across reopen
    store.close();
    store = createStore(dir);
    check("row survives close+reopen", store.getThread("codex-p1")?.sessionId === "sess_1");
    check("deleted row stays deleted after reopen", store.getThread("codex-p2") === undefined);
    store.close();

    // corrupt-quarantine: clobber the db with garbage, reopen must not crash
    const dbPath = join(dir, "codex-broker.sqlite");
    writeFileSync(dbPath, "this is not a sqlite database");
    const store2 = createStore(dir);
    check("corrupt db quarantined (.corrupt exists)", existsSync(`${dbPath}.corrupt`));
    check("fresh db usable after corrupt reset", (store2.putThread({ peerId: "x", threadId: "t", sessionId: "s", path: null, alias: "a", status: "active" }), store2.getThread("x")?.threadId === "t"));
    store2.close();

    console.log(failures === 0 ? "\nSTORE-CONTRACT: PASS (temp sqlite)" : `\nFAIL: ${failures}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (failures > 0) process.exit(1);
}

run();
