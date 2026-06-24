// Public library surface for claude-acp. Stage 0 exposes the no-op agent and the
// stdio wiring; later stages add the forked reducer mapping core, the _meta
// schema, and the reference client helper.

export { createNoopAgent } from "./agent.ts";
export { serve, type AgentService } from "./serve.ts";
export { AGENT_NAME, AGENT_VERSION } from "./meta.ts";
