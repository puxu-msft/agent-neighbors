import { test, expect } from "bun:test";
import Anthropic from "@anthropic-ai/sdk";
import { buildServer } from "../src/server";

// Drives the local backend with the REAL official SDK (@anthropic-ai/sdk) pointed at it via
// baseURL. The SDK is the fidelity oracle: if its beta.{agents,environments,sessions}.* calls and
// its SSE stream decoder accept our responses, the wire shapes are compatible. Backed by the
// deterministic fake-claude stub, so no cost / no real claude needed.
test("official SDK drives a full turn against the local backend", async () => {
  const app = buildServer({ claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`], salt: "sdk" });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const client = new Anthropic({ apiKey: "sk-test", baseURL: `http://localhost:${server.port}` });

  try {
    const agent = await client.beta.agents.create({ name: "t", model: "claude-opus-4-8" } as any);
    expect(agent.id).toMatch(/^agent_/);
    // model must be a faithful object (not the bare string the client sent), version a number.
    expect(agent.model).toEqual({ id: "claude-opus-4-8", speed: "standard" });
    expect(typeof agent.version).toBe("number");

    const env = await client.beta.environments.create({
      name: "e",
      config: { type: "cloud", networking: { type: "unrestricted" }, packages: {} },
    } as any);
    expect(env.id).toMatch(/^env_/);

    const session = await client.beta.sessions.create({ agent: agent.id, environment_id: env.id } as any);
    expect(session.id).toMatch(/^session_/);
    expect(session.status).toBe("idle");
    // Session carries the new faithful fields, and agent is a resolved snapshot (model object).
    expect(session.title).toBeNull();
    expect(Array.isArray(session.vault_ids)).toBe(true);
    expect(session.stats).toBeDefined();
    expect((session.agent as any).model.id).toBe("claude-opus-4-8");

    // stream-first: open the SSE stream before sending (no replay)
    const stream = await client.beta.sessions.events.stream(session.id);
    const collector = (async () => {
      const seen: string[] = [];
      let idleEv: any = null;
      for await (const ev of stream) {
        seen.push((ev as any).type);
        if ((ev as any).type === "session.status_idle") {
          idleEv = ev;
          break;
        }
      }
      return { seen, idleEv };
    })();

    const sendResult = await client.beta.sessions.events.send(session.id, {
      events: [{ type: "user.message", content: [{ type: "text", text: "hi" }] }],
    } as any);
    // events.send returns { data: [...] } per the SDK, not { ok: true }.
    expect(Array.isArray(sendResult.data)).toBe(true);

    const { seen, idleEv } = await Promise.race([
      collector,
      new Promise<{ seen: string[]; idleEv: any }>((_, rej) => setTimeout(() => rej(new Error("SDK stream timeout")), 8000)),
    ]);

    expect(seen).toContain("session.status_running");
    expect(seen).toContain("agent.message");
    expect(seen).toContain("session.status_idle");
    // stop_reason is just { type: "end_turn" } — no event_ids (that belongs to requires_action).
    expect((idleEv as any).stop_reason).toEqual({ type: "end_turn" });
  } finally {
    server.stop(true);
  }
}, 15000);
