import { test, expect } from "bun:test";
import Anthropic from "@anthropic-ai/sdk";
import { buildServer } from "../routes/server";
import { DEFAULT_ARGV } from "../core/argv";

const live = process.env.CCM_LIVE === "1" ? test : test.skip;

live("official SDK drives REAL claude end-to-end through the local backend", async () => {
  // Uses the production DEFAULT_ARGV (incl. --permission-prompt-tool stdio) so this also guards that
  // the permission flag does not perturb a plain (no-tool) turn.
  const app = buildServer({ claudeArgv: DEFAULT_ARGV, salt: "sdklive" });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY ?? "x", baseURL: `http://localhost:${server.port}` });

  try {
    const agent = await client.beta.agents.create({ name: "t", model: "claude-haiku-4-5-20251001" } as any);
    const env = await client.beta.environments.create({ name: "e", config: { type: "cloud", networking: { type: "unrestricted" }, packages: {} } } as any);
    const session = await client.beta.sessions.create({ agent: agent.id, environment_id: env.id } as any);

    const stream = await client.beta.sessions.events.stream(session.id);
    const collector = (async () => {
      const seen: string[] = [];
      for await (const ev of stream) {
        seen.push((ev as any).type);
        if ((ev as any).type === "session.status_idle") break;
      }
      return seen;
    })();

    await client.beta.sessions.events.send(session.id, { events: [{ type: "user.message", content: [{ type: "text", text: "Reply with exactly: ok" }] }] } as any);
    const seen = await Promise.race([
      collector,
      new Promise<string[]>((_, rej) => setTimeout(() => rej(new Error("SDK+live timeout")), 80000)),
    ]);

    expect(seen).toContain("agent.message");
    expect(seen).toContain("session.status_idle");
  } finally {
    server.stop(true);
  }
}, 90000);

live("real claude completes a trivial turn end-to-end", async () => {
  const app = buildServer({ claudeArgv: DEFAULT_ARGV, salt: "live" });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const base = `http://localhost:${server.port}`;
  const H = { "content-type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY ?? "x", "anthropic-beta": "managed-agents-2026-04-01" };

  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const agent = await (await fetch(`${base}/v1/agents`, { method: "POST", headers: H, body: JSON.stringify({ name: "t", model: "claude-haiku-4-5-20251001" }) })).json();
    const env = await (await fetch(`${base}/v1/environments`, { method: "POST", headers: H, body: JSON.stringify({ config: { type: "cloud" } }) })).json();
    const session = await (await fetch(`${base}/v1/sessions`, { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) })).json();

    const sse = await fetch(`${base}/v1/sessions/${session.id}/events/stream`, { headers: H });
    reader = sse.body!.getReader();
    const dec = new TextDecoder();
    let sawIdle = false, sawMsg = false;
    const collect = (async () => {
      let buf = "";
      for (;;) {
        const { done, value } = await reader!.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        if (buf.includes("event: agent.message")) sawMsg = true;
        if (buf.includes("event: session.status_idle")) { sawIdle = true; break; }
      }
    })();

    await fetch(`${base}/v1/sessions/${session.id}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.message", content: "Reply with exactly: ok" }] }) });
    await Promise.race([collect, new Promise((_, rej) => setTimeout(() => rej(new Error("live timeout")), 80000))]);

    expect(sawMsg).toBe(true);
    expect(sawIdle).toBe(true);
  } finally {
    reader?.cancel().catch(() => {});
    server.stop(true);
  }
}, 90000);
