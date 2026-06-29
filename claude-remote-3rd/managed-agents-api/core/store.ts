import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentObj, EnvObj, SessionObj, MaEvent } from "./types";
import { createLogger } from "../../shared/log.mjs";

const log = createLogger("managed-agents-api.store");

/** On-disk shape of the catalog: each Map serialized as an array of entries. */
type CatalogSnapshot = {
  agents: [string, AgentObj][];
  envs: [string, EnvObj][];
  sessions: [string, SessionObj][];
  events: [string, MaEvent[]][];
};

const CATALOG_FILE = "ma-catalog.json";

export class Store {
  private agents = new Map<string, AgentObj>();
  private envs = new Map<string, EnvObj>();
  private sessions = new Map<string, SessionObj>();
  private events = new Map<string, MaEvent[]>();
  private readonly file: string | null;

  /**
   * When `dataDir` is given, the catalog is loaded from `<dataDir>/ma-catalog.json`
   * on construct (if it exists) and rewritten on every mutation, so it survives a
   * restart. When omitted, the Store is pure in-memory and never touches the fs.
   */
  constructor(dataDir?: string) {
    this.file = dataDir ? join(dataDir, CATALOG_FILE) : null;
    if (this.file) this.load();
  }

  private load(): void {
    if (!this.file || !existsSync(this.file)) return;
    let snap: CatalogSnapshot;
    try {
      snap = JSON.parse(readFileSync(this.file, "utf8")) as CatalogSnapshot;
    } catch {
      // Corrupt catalog (e.g. a crash mid-write before atomic rename landed): set it aside
      // and start fresh rather than crash-looping on load. Durability is best-effort, not lossless.
      renameSync(this.file, `${this.file}.corrupt`);
      log.warn("catalog.corrupt_reset", { file: this.file, corrupt: `${this.file}.corrupt` });
      return;
    }
    this.agents = new Map(snap.agents ?? []);
    this.envs = new Map(snap.envs ?? []);
    this.sessions = new Map(snap.sessions ?? []);
    this.events = new Map(snap.events ?? []);
  }

  private persist(): void {
    if (!this.file) return;
    const snap: CatalogSnapshot = {
      agents: [...this.agents],
      envs: [...this.envs],
      sessions: [...this.sessions],
      events: [...this.events],
    };
    mkdirSync(dirname(this.file), { recursive: true });
    // Atomic write: a crash mid-write leaves the old file intact (temp is partial, never the target).
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(snap));
    renameSync(tmp, this.file);
  }

  putAgent(a: AgentObj) { this.agents.set(a.id, a); this.persist(); }
  getAgent(id: string) { return this.agents.get(id); }
  putEnv(e: EnvObj) { this.envs.set(e.id, e); this.persist(); }
  getEnv(id: string) { return this.envs.get(id); }
  putSession(s: SessionObj) { this.sessions.set(s.id, s); this.persist(); }
  getSession(id: string) { return this.sessions.get(id); }

  appendEvent(sid: string, ev: MaEvent) {
    const log = this.events.get(sid) ?? [];
    log.push(ev);
    this.events.set(sid, log);
    this.persist();
  }

  listEvents(sid: string, opts: { limit: number; page: number }): MaEvent[] {
    const log = this.events.get(sid) ?? [];
    const start = opts.page * opts.limit;
    return log.slice(start, start + opts.limit);
  }

  listAgents({ limit, page }: { limit: number; page: number }): AgentObj[] {
    return [...this.agents.values()].slice(page * limit, page * limit + limit);
  }

  listSessions({ limit, page }: { limit: number; page: number }): SessionObj[] {
    return [...this.sessions.values()].slice(page * limit, page * limit + limit);
  }
}
