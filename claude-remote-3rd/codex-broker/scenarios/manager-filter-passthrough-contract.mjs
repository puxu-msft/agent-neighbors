/**
 * manager-filter-passthrough-contract — $0 contract for Phase 4: manager.start/resume
 * transparently pass ingest_categories/push_categories/reap_mode through to the constructed
 * McpCodexHandle. Covers MAJOR-1 (resume must be symmetric with start — a prior gap silently
 * dropped these params on resume).
 *
 * Run: node scenarios/manager-filter-passthrough-contract.mjs
 */
import assert from "node:assert";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpCodexManager } from "../src/mcp/manager.mjs";
import { CATEGORY } from "../src/codex/events.mjs";
import { METHOD } from "../src/codex/protocol.mjs";
import { FakeCodexClient } from "./_lib.mjs";

// Fake connector mirroring spawn-async-contract.mjs / reclaim-contract.mjs: canned responses for
// thread/start + thread/resume, one client per connectFn call (single shared app-server per mgr).
function fakeConnector() {
  const clients = [];
  let ts = 0;
  const connectFn = async () => {
    const client = new FakeCodexClient({
      responses: {
        [METHOD.THREAD_START]: () => ({ thread: { id: `thr_${++ts}` } }),
        [METHOD.THREAD_RESUME]: () => ({})
      }
    });
    clients.push(client);
    return client;
  };
  return { connectFn, clients };
}

function makeManagerWithFakeConn() {
  const { connectFn } = fakeConnector();
  const dataDir = mkdtempSync(join(tmpdir(), "codex-filter-passthrough-"));
  return new McpCodexManager({ cwd: "/repo", connectFn, dataDir, sid: "s1" });
}

async function run() {
  // 断言 1:start 透传 ingest_categories
  {
    const mgr = makeManagerWithFakeConn();
    const { handle: hid } = await mgr.start({ ingest_categories: [CATEGORY.REASONING] });
    const h = mgr.handles.get(hid);
    assert.ok(h.ingestCategories instanceof Set && h.ingestCategories.has(CATEGORY.REASONING), "start 必须透传 ingest_categories");
    assert.ok(!h.ingestCategories.has(CATEGORY.COMMAND), "start 透传的 ingest_categories 不应包含未指定的类别");
    await mgr.teardown();
  }
  // 断言 2(MAJOR-1):resume 对称透传 ingest_categories/reap_mode/push_categories
  {
    const mgr = makeManagerWithFakeConn();
    const { handle: h0 } = await mgr.start({ label: "L1" });
    await mgr.stop(h0);
    const { handle: hid } = await mgr.resume({ label: "L1", ingest_categories: [CATEGORY.COMMAND], reap_mode: "until-stop" });
    const h = mgr.handles.get(hid);
    assert.ok(h.ingestCategories instanceof Set && h.ingestCategories.has(CATEGORY.COMMAND), "resume 必须透传 ingest_categories(MAJOR-1)");
    assert.equal(h.reapMode, "until-stop", "resume 必须透传 reap_mode");
    await mgr.teardown();
  }
  console.log("manager-filter-passthrough-contract: OK");
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
