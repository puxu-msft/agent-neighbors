import { test, expect } from "bun:test";
import { buildServer } from "../routes/server";

test("GET /v1/agents lists created agents with the id-cursor (?page=<id>)", async () => {
  const { fetch } = buildServer({ claudeArgv: [] });
  for (const n of ["a", "b", "c"])
    await fetch(new Request("http://x/v1/agents", { method: "POST",
      body: JSON.stringify({ name: n, model: "claude-opus-4-8" }) }));

  const page0 = await (await fetch(new Request("http://x/v1/agents?limit=2"))).json();
  expect(page0.data.length).toBe(2);
  expect(page0.next_page).toBe(page0.data[1].id); // full page ⇒ next_page = last returned id
  // Page 1 via the opaque id cursor (id > page0's last id).
  const page1 = await (await fetch(new Request(`http://x/v1/agents?limit=2&page=${page0.next_page}`))).json();
  expect(page1.data.length).toBe(1);
  expect(page1.next_page).toBeNull(); // short page ⇒ last
});

test("malformed ?limit falls back to a sane default; ?page is an opaque cursor", async () => {
  const { fetch } = buildServer({ claudeArgv: [] });
  for (const n of ["a", "b", "c"])
    await fetch(new Request("http://x/v1/agents", { method: "POST", body: JSON.stringify({ name: n, model: "claude-opus-4-8" }) }));

  // ?limit garbage → default limit (all 3), never NaN→empty.
  for (const q of ["?limit=abc", "?limit=-5", "?limit=0", ""]) {
    const r = await (await fetch(new Request(`http://x/v1/agents${q}`))).json();
    expect(r.data.length).toBe(3);
  }
  // ?page is now an opaque id cursor: an empty value ⇒ from the start (all 3); a cursor BEFORE every id
  // (agent ids start with "agent_") ⇒ also all 3; a cursor AFTER every id ⇒ empty. No numeric coercion.
  expect((await (await fetch(new Request("http://x/v1/agents?page="))).json()).data.length).toBe(3);
  expect((await (await fetch(new Request("http://x/v1/agents?page=agent_"))).json()).data.length).toBe(3);
  expect((await (await fetch(new Request("http://x/v1/agents?page=zzz"))).json()).data.length).toBe(0);
});
