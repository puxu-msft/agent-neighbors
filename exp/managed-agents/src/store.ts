import type { AgentObj, EnvObj, SessionObj, MaEvent } from "./types";

export class Store {
  private agents = new Map<string, AgentObj>();
  private envs = new Map<string, EnvObj>();
  private sessions = new Map<string, SessionObj>();
  private events = new Map<string, MaEvent[]>();

  putAgent(a: AgentObj) { this.agents.set(a.id, a); }
  getAgent(id: string) { return this.agents.get(id); }
  putEnv(e: EnvObj) { this.envs.set(e.id, e); }
  getEnv(id: string) { return this.envs.get(id); }
  putSession(s: SessionObj) { this.sessions.set(s.id, s); }
  getSession(id: string) { return this.sessions.get(id); }

  appendEvent(sid: string, ev: MaEvent) {
    const log = this.events.get(sid) ?? [];
    log.push(ev);
    this.events.set(sid, log);
  }

  listEvents(sid: string, opts: { limit: number; page: number }): MaEvent[] {
    const log = this.events.get(sid) ?? [];
    const start = opts.page * opts.limit;
    return log.slice(start, start + opts.limit);
  }
}
