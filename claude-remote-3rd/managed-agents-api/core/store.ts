import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, appendFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentObj, EnvObj, SessionObj, MaEvent } from "./types";
import { createLogger } from "../../shared/log.mjs";

const log = createLogger("managed-agents-api.store");

/**
 * On-disk catalog shape: agents/envs/sessions only. Events are NOT here — they live in a
 * per-session append-only log (see below). `events` is kept optional for read-back-compat with
 * an older monolithic catalog, but is never written.
 */
type CatalogSnapshot = {
  agents: [string, AgentObj][];
  envs: [string, EnvObj][];
  sessions: [string, SessionObj][];
  events?: [string, MaEvent[]][];
};

const CATALOG_FILE = "ma-catalog.json";
const EVENTS_DIR = "events";
// A session id is filesystem-safe by construction (ids() output); guard anyway so a hostile id
// can never escape the events dir. Non-matching ids stay in memory but are not written to disk.
const SAFE_ID = /^[A-Za-z0-9_.-]+$/;

export class Store {
  private agents = new Map<string, AgentObj>();
  private envs = new Map<string, EnvObj>();
  private sessions = new Map<string, SessionObj>();
  private events = new Map<string, MaEvent[]>();
  private readonly file: string | null;
  private readonly eventsDir: string | null;

  /**
   * When `dataDir` is given, the catalog loads from `<dataDir>/ma-catalog.json` and rewrites
   * atomically on every agent/env/session mutation; events append (one JSON line) to
   * `<dataDir>/events/<sid>.jsonl` — O(1) per event, durable on write, no whole-catalog rewrite.
   * When omitted, the Store is pure in-memory and never touches the fs.
   */
  constructor(dataDir?: string) {
    this.file = dataDir ? join(dataDir, CATALOG_FILE) : null;
    this.eventsDir = dataDir ? join(dataDir, EVENTS_DIR) : null;
    if (this.file) this.load();
  }

  private load(): void {
    if (!this.file) return;
    if (existsSync(this.file)) {
      let snap: CatalogSnapshot;
      try {
        snap = JSON.parse(readFileSync(this.file, "utf8")) as CatalogSnapshot;
      } catch {
        // Corrupt catalog (e.g. a crash mid-write before atomic rename landed): set it aside
        // and start fresh rather than crash-looping on load. Durability is best-effort, not lossless.
        renameSync(this.file, `${this.file}.corrupt`);
        log.warn("catalog.corrupt_reset", { file: this.file, corrupt: `${this.file}.corrupt` });
        snap = { agents: [], envs: [], sessions: [] };
      }
      this.agents = new Map(snap.agents ?? []);
      this.envs = new Map(snap.envs ?? []);
      this.sessions = new Map(snap.sessions ?? []);
      if (snap.events) this.events = new Map(snap.events); // legacy monolithic catalog
    }
    this.loadEvents();
  }

  // Replay each per-session append-only log into memory. Torn last line (a crash mid-append) is
  // tolerated by skipping any line that doesn't parse — the whole session log is NOT quarantined.
  private loadEvents(): void {
    if (!this.eventsDir || !existsSync(this.eventsDir)) return;
    for (const name of readdirSync(this.eventsDir)) {
      if (!name.endsWith(".jsonl")) continue;
      const sid = name.slice(0, -".jsonl".length);
      const arr: MaEvent[] = [];
      let dropped = 0;
      for (const line of readFileSync(join(this.eventsDir, name), "utf8").split("\n")) {
        if (!line) continue;
        try { arr.push(JSON.parse(line) as MaEvent); } catch { dropped++; }
      }
      if (dropped) log.warn("events.torn_lines_skipped", { sid, dropped });
      this.events.set(sid, arr);
    }
  }

  private persist(): void {
    if (!this.file) return;
    const snap: CatalogSnapshot = {
      agents: [...this.agents],
      envs: [...this.envs],
      sessions: [...this.sessions],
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
    const arr = this.events.get(sid) ?? [];
    arr.push(ev);
    this.events.set(sid, arr);
    // Durable O(1) append — one line, no whole-catalog rewrite. Gated on a configured + safe path.
    if (this.eventsDir && SAFE_ID.test(sid)) {
      mkdirSync(this.eventsDir, { recursive: true });
      appendFileSync(join(this.eventsDir, `${sid}.jsonl`), JSON.stringify(ev) + "\n");
    }
  }

  listEvents(sid: string, opts: { limit: number; page: number }): MaEvent[] {
    const arr = this.events.get(sid) ?? [];
    const start = opts.page * opts.limit;
    return arr.slice(start, start + opts.limit);
  }

  listAgents({ limit, page }: { limit: number; page: number }): AgentObj[] {
    return [...this.agents.values()].slice(page * limit, page * limit + limit);
  }

  listSessions({ limit, page }: { limit: number; page: number }): SessionObj[] {
    return [...this.sessions.values()].slice(page * limit, page * limit + limit);
  }
}
