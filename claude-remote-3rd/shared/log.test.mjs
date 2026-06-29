import { test, expect } from "bun:test";
import { createLogger, newRequestId } from "./log.mjs";

test("newRequestId is unique and req_-prefixed", () => {
  const a = newRequestId(), b = newRequestId();
  expect(a).toMatch(/^req_/);
  expect(a).not.toBe(b);
});

// Capture stderr to assert the emitted record shape. Default LOG_LEVEL (info) lets error through.
function capture(fn) {
  const lines = [];
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = (s) => { lines.push(String(s)); return true; };
  try { fn(); } finally { process.stderr.write = orig; }
  return lines;
}

test("a record is one JSON line with t/level/component/msg + fields", () => {
  const lines = capture(() => createLogger("test").error("boom", { x: 1 }));
  const rec = JSON.parse(lines.find((l) => l.includes("boom")));
  expect(rec).toMatchObject({ level: "error", component: "test", msg: "boom", x: 1 });
  expect(typeof rec.t).toBe("string");
});

test("child() binds fields into every record", () => {
  const lines = capture(() => createLogger("test").child({ reqId: "req_abc" }).error("with-bound"));
  const rec = JSON.parse(lines.find((l) => l.includes("with-bound")));
  expect(rec.reqId).toBe("req_abc");
});
