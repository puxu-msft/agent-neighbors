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

    const env = await client.beta.environments.create({
      name: "e",
      config: { type: "cloud", networking: { type: "unrestricted" }, packages: {} },
    } as any);
    expect(env.id).toMatch(/^env_/);

    const session = await client.beta.sessions.create({ agent: agent.id, environment_id: env.id } as any);
    expect(session.id).toMatch(/^session_/);
    expect(session.status).toBe("idle");

    // stream-first: open the SSE stream before sending (no replay)
    const stream = await client.beta.sessions.events.stream(session.id);
    const collector = (async () => {
      const seen: string[] = [];
      for await (const ev of stream) {
        seen.push((ev as any).type);
        if ((ev as any).type === "session.status_idle") break;
      }
      return seen;
    })();

    await client.beta.sessions.events.send(session.id, {
      events: [{ type: "user.message", content: [{ type: "text", text: "hi" }] }],
    } as any);

    const seen = await Promise.race([
      collector,
      new Promise<string[]>((_, rej) => setTimeout(() => rej(new Error("SDK stream timeout")), 8000)),
    ]);

    expect(seen).toContain("session.status_running");
    expect(seen).toContain("agent.message");
    expect(seen).toContain("session.status_idle");
  } finally {
    server.stop(true);
  }
}, 15000);
