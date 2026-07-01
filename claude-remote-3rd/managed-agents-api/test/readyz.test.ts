import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer } from "../routes/server";

// P1-7: /readyz must reflect whether the backend can actually serve a turn (claude resolvable on
// PATH + data dir writable), returning non-2xx when not; /healthz stays liveness-only (process up).
test("/readyz degrades to 503 when claude is unresolvable; /healthz stays ok", async () => {
  const app = buildServer({ claudeArgv: ["/nonexistent/definitely-not-a-real-binary-xyz"], salt: "ready" });
  const healthz = await app.fetch(new Request("http://x/healthz"));
  expect(healthz.status).toBe(200); // liveness: the process is up regardless of dependencies
  const readyz = await app.fetch(new Request("http://x/readyz"));
  expect(readyz.status).toBe(503); // not ready: claude cannot be resolved
  expect((await readyz.json()).checks.claude).toBe(false);
});

test("/readyz is ok when claude resolves and the data dir is writable", async () => {
  const app = buildServer({ claudeArgv: ["node"], salt: "ready2", dataDir: mkdtempSync(join(tmpdir(), "ready-")) });
  const readyz = await app.fetch(new Request("http://x/readyz"));
  expect(readyz.status).toBe(200);
  const body = await readyz.json();
  expect(body.checks.claude).toBe(true);
  expect(body.checks.data_dir).toBe(true);
});
