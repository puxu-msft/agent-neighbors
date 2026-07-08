// Skills-API persistence + multipart-upload parsing (spec A §4.3 / ADR-040, Phase 2 Task 2.1).
//
// The Managed Agents Skills API (SDK `skills-2025-10-02`) models a content-free **skill** (metadata: id,
// display_title, source, latest_version, timestamps) plus its **versions** (each carries the actual file
// tree). This module owns BOTH halves:
//
//   1. `SkillsStore` — the durable catalog. It shares the enclosing `Store`'s single SQLite handle (one db,
//      one WAL, one corrupt-recovery path — `Store` calls migrate/load/reset on it) and mirrors the
//      agents/envs/sessions pattern: a write-through in-mem `Map` cache + a single-row `upsert`, `:memory:`
//      when the parent `Store` has no dataDir. It persists the WHOLE file tree per version (base64) so Task
//      2.3 can materialize a resolved version verbatim into `<configDir>/skills/<directory>/`.
//   2. `parseSkillUpload` — the pure multipart parser. Given the uploaded files (normalized off Bun
//      `req.formData()` by the Task 2.2 route), it enforces the SDK invariant ("all files in ONE top-level
//      directory, with a SKILL.md at that directory's root"), extracts `name`/`description` from the
//      SKILL.md YAML frontmatter (they are EXTRACTED, never inputs — per the SDK oracle), and records the
//      top-level `directory`. Malformed uploads are rejected LOUDLY via `ApiError` (400), never swallowed.
//
// ── How Task 2.2 (routes) should consume this ──
//   POST /v1/skills           → parseSkillUpload(files) → putSkill({ id: ids("skill"), display_title,
//                               source:"custom", latest_version:null, created_at, updated_at }) then
//                               addSkillVersion(id, { directory, name, description, files }); the minted
//                               version's id becomes the skill's latest_version (addSkillVersion advances it).
//                               Project SkillObj → SkillCreateResponse (a 1:1 metadata map — SkillObj is
//                               already content-free); the mint's return → VersionCreateResponse (drop the
//                               stored `files` tree — that lives only on the version, not the wire shape).
//   POST /v1/skills/{id}/versions → parseSkillUpload → addSkillVersion(id, …).
//   GET  …                     → getSkill/listSkills/getSkillVersion/listSkillVersions.
//   DELETE …                   → deleteSkill (cascades its versions) / deleteSkillVersion (recomputes
//                               latest_version when the newest is removed).
//   The version-download route reads a version's stored `files` tree directly and zips it.
//
// ── How Task 2.3 (custom-ref materialization) should consume this ──
//   resolveCustom(skill_id, version) → getSkill(skill_id); resolve version ("latest" → skill.latest_version,
//   else the given version string) via getSkillVersion(skill_id, version) → write each `files[].relPath`
//   (base64-decoded) under `<configDir>/skills/<directory>/`. Unknown id/version → undefined → honest-defer.

import type { Database } from "bun:sqlite";
import { ApiError } from "./errors";
import { sanitizeSkillDir } from "./skills";

// ────────────────────────────────── persisted shapes ──────────────────────────────────

/** One file of a skill version's tree. `relPath` is RELATIVE to the version's top-level `directory` (e.g.
 *  `SKILL.md`, `scripts/x.py` — the `directory` prefix is stripped on upload and re-applied on materialize),
 *  so Task 2.3 writes `join(configDir, "skills", directory, relPath)`. `base64` holds the raw bytes (skills
 *  ship binaries — scripts, assets — so text-only storage would corrupt them; `richest-context-flow`). */
export type SkillFile = { relPath: string; base64: string };

/** A stored skill — the content-free metadata half (SDK `SkillCreateResponse`/`SkillRetrieveResponse`).
 *  `source` is `"custom"` for every skill this API mints (anthropic skills are library refs, not stored). */
export type SkillObj = {
  type: "skill";
  id: string;
  display_title: string | null;
  source: "custom";
  latest_version: string | null;
  created_at: string;
  updated_at: string;
};

/** A stored skill version — the content half (SDK `VersionCreateResponse` fields + the file tree). `version`
 *  is the minted epoch-timestamp-ish string id (see {@link SkillsStore.mintVersion}); `name`/`description`/
 *  `directory` are EXTRACTED from the uploaded SKILL.md + its top-level dir, never client inputs. */
export type SkillVersionObj = {
  type: "skill_version";
  id: string;
  skill_id: string;
  version: string;
  directory: string;
  name: string;
  description: string;
  created_at: string;
  files: SkillFile[];
};

/** One uploaded file as the Task 2.2 route normalizes it off `req.formData()`: `path` = the multipart
 *  filename (the SDK sends the in-tree path, e.g. `myskill/scripts/x.py`); `content` = the raw bytes
 *  (a File's arrayBuffer) or a string (tests / text uploads). */
export type UploadFile = { path: string; content: Uint8Array | ArrayBuffer | string };

/** The result of {@link parseSkillUpload}: the extracted `directory`/`name`/`description` + the normalized
 *  file tree (relPaths within `directory`, base64 bytes) ready for {@link SkillsStore.addSkillVersion}. */
export type ParsedSkillUpload = { directory: string; name: string; description: string; files: SkillFile[] };

/** Input to {@link SkillsStore.addSkillVersion}. `directory`/`name`/`description`/`files` come from
 *  {@link parseSkillUpload}; `id`/`created_at` are OPTIONAL caller policy (the Task 2.2 route passes its
 *  own `ids("…")` + `now()`, tests let the store default them) — the store always mints `version` itself
 *  (monotonic, so `latest_version` tracking is correct). */
export type NewSkillVersion = {
  id?: string;
  created_at?: string;
  directory: string;
  name: string;
  description: string;
  files: SkillFile[];
};

// ────────────────────────────────── the store ──────────────────────────────────

export class SkillsStore {
  // Write-through in-mem caches (bounded by resource count), mirroring Store's agents/envs/sessions Maps.
  private skills = new Map<string, SkillObj>();
  private versions = new Map<string, SkillVersionObj[]>(); // skill_id → versions in insertion order (newest last)
  // Monotonic version-id floor. Seeded from the max stored version on load so ids stay strictly increasing
  // across a restart even if the wall clock is coarse or steps back within a millisecond.
  private lastSeq = 0n;
  // The shared handle, (re)assigned by migrate/load — including on Store's corrupt-reopen (a fresh Database).
  private db!: Database;

  /** Create the skills tables on the shared db. Called by `Store.setup` (idempotent — `IF NOT EXISTS`). */
  migrate(db: Database): void {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS skills         (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS skill_versions (id TEXT PRIMARY KEY, skill_id TEXT NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_skill_versions_skill ON skill_versions (skill_id);
    `);
  }

  /** Prime the caches from durable storage (ORDER BY rowid preserves insertion order → stable pagination
   *  and a newest-last version array). Seeds `lastSeq` from the highest stored version id. */
  load(db: Database): void {
    this.db = db;
    for (const r of db.query("SELECT json FROM skills ORDER BY rowid").all() as { json: string }[]) {
      const s = JSON.parse(r.json) as SkillObj;
      this.skills.set(s.id, s);
    }
    for (const r of db.query("SELECT json FROM skill_versions ORDER BY rowid").all() as { json: string }[]) {
      const v = JSON.parse(r.json) as SkillVersionObj;
      const arr = this.versions.get(v.skill_id) ?? [];
      arr.push(v);
      this.versions.set(v.skill_id, arr);
      try {
        const seq = BigInt(v.version);
        if (seq > this.lastSeq) this.lastSeq = seq;
      } catch { /* a non-numeric legacy version can't advance the monotonic floor — ignore, never crash load */ }
    }
  }

  /** Discard cached state (Store's corrupt-recovery calls this before reopening fresh). */
  reset(): void {
    this.skills.clear();
    this.versions.clear();
    this.lastSeq = 0n;
  }

  // Single-row upserts — no whole-catalog rewrite (the O(1)-write property Store keeps).
  private upsertSkill(s: SkillObj): void {
    this.db
      .query("INSERT INTO skills (id, json) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json")
      .run(s.id, JSON.stringify(s));
  }
  private upsertVersion(v: SkillVersionObj): void {
    this.db
      .query("INSERT INTO skill_versions (id, skill_id, json) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET skill_id = excluded.skill_id, json = excluded.json")
      .run(v.id, v.skill_id, JSON.stringify(v));
  }

  /** Mint the next version id — an epoch-microsecond-ish string (the SDK's version ids are Unix-epoch
   *  timestamps like "1759178010641129"). Strictly monotonic via a `lastSeq` floor so two versions minted in
   *  the same millisecond (or right after a restart) still get distinct, ascending ids → `latest_version`
   *  correctly tracks the newest and the version array stays sorted by recency. */
  private mintVersion(): string {
    const nowUs = BigInt(Date.now()) * 1000n;
    this.lastSeq = nowUs > this.lastSeq ? nowUs : this.lastSeq + 1n;
    return this.lastSeq.toString();
  }

  putSkill(s: SkillObj): void {
    this.skills.set(s.id, s);
    this.upsertSkill(s);
  }
  getSkill(id: string): SkillObj | undefined {
    return this.skills.get(id);
  }
  // Stable id-cursor page (W4 — see Store.listAgents' INVARIANT: `id > afterId` assumes fixed-length
  // lexicographically-monotonic ids, here ULID-backed skill ids). `afterId` = the last skill id a prior page
  // returned (the opaque `?page=`); return the id-ordered skills with `id > afterId`, take `limit`. Insertion
  // order (== id order) makes it a shift-immune value-cursor. Absent cursor → from the start.
  listSkills({ limit, afterId }: { limit: number; afterId?: string }): SkillObj[] {
    const arr = [...this.skills.values()];
    const from = afterId !== undefined ? arr.filter((s) => s.id > afterId) : arr;
    return from.slice(0, Math.max(0, limit));
  }
  /** Delete a skill AND cascade its versions (both cache + durable). Returns whether the skill existed. */
  deleteSkill(id: string): boolean {
    const existed = this.skills.delete(id);
    this.versions.delete(id);
    this.db.query("DELETE FROM skills WHERE id = ?").run(id);
    this.db.query("DELETE FROM skill_versions WHERE skill_id = ?").run(id);
    return existed;
  }

  /** Append a new version to a skill: mint its `version`, persist it, and ADVANCE the skill's
   *  `latest_version`/`updated_at`. Throws `ApiError(404)` if the skill is unknown (loud, never a silent
   *  no-op — the Task 2.2 route maps it to a 404 via the shared ApiError carrier). */
  addSkillVersion(skillId: string, input: NewSkillVersion): SkillVersionObj {
    const skill = this.skills.get(skillId);
    if (!skill) throw new ApiError(404, "not_found_error", `skill ${skillId} not found`);
    const version = this.mintVersion();
    const created_at = input.created_at ?? new Date().toISOString();
    const v: SkillVersionObj = {
      type: "skill_version",
      id: input.id ?? `skv_${version}`,
      skill_id: skillId,
      version,
      directory: input.directory,
      name: input.name,
      description: input.description,
      created_at,
      files: input.files,
    };
    const arr = this.versions.get(skillId) ?? [];
    arr.push(v); // monotonic mint ⇒ appended = newest ⇒ array stays recency-sorted
    this.versions.set(skillId, arr);
    this.upsertVersion(v);
    skill.latest_version = version;
    skill.updated_at = created_at;
    this.putSkill(skill);
    return v;
  }
  getSkillVersion(skillId: string, version: string): SkillVersionObj | undefined {
    return (this.versions.get(skillId) ?? []).find((v) => v.version === version);
  }
  // A skill's versions, newest last. `opts` OPTIONAL: omitted → ALL versions unpaged (internal/materialize
  // callers). Supplied → a stable id-cursor page (W4): the version array is already in insertion == monotonic
  // version-id order (`skv_<epoch-µs>`, equal-length ⇒ lexicographic == numeric — the fixed-length-monotonic
  // INVARIANT from Store.listAgents, pinned by test/ids.test.ts), so filtering `id > afterId` then taking
  // `limit` is a shift-immune value-cursor, uniform with the catalog routes. Absent cursor → start.
  listSkillVersions(skillId: string, opts?: { limit: number; afterId?: string }): SkillVersionObj[] {
    const arr = [...(this.versions.get(skillId) ?? [])];
    if (!opts) return arr;
    const from = opts.afterId !== undefined ? arr.filter((v) => v.id > opts.afterId!) : arr;
    return from.slice(0, Math.max(0, opts.limit));
  }
  /** Delete one version. If it was the skill's `latest_version`, recompute it to the now-newest remaining
   *  version (or null when none remain). Returns whether the version existed. */
  deleteSkillVersion(skillId: string, version: string): boolean {
    const arr = this.versions.get(skillId);
    if (!arr) return false;
    const idx = arr.findIndex((v) => v.version === version);
    if (idx === -1) return false;
    const [removed] = arr.splice(idx, 1);
    this.db.query("DELETE FROM skill_versions WHERE id = ?").run(removed!.id);
    const skill = this.skills.get(skillId);
    if (skill && skill.latest_version === version) {
      skill.latest_version = arr.length ? arr[arr.length - 1]!.version : null;
      this.putSkill(skill);
    }
    return true;
  }
}

// ────────────────────────────────── multipart-upload parsing ──────────────────────────────────

function toBytes(c: Uint8Array | ArrayBuffer | string): Uint8Array {
  if (typeof c === "string") return new TextEncoder().encode(c);
  if (c instanceof Uint8Array) return c;
  return new Uint8Array(c);
}

/** Normalize a multipart filename to a forward-slash relative path (strip `\`, a leading `./`, leading `/`). */
function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

/** Extract top-level scalar keys from a leading YAML `---` frontmatter block. Deliberately minimal — the
 *  SDK only extracts `name` + `description` (simple scalars) from a SKILL.md, so this parses `key: value`
 *  top-level lines (unquoting `"…"`/`'…'`), skips indented/nested lines, and returns `{}` when there is no
 *  well-formed block (→ the caller rejects a missing `name`). Avoids a YAML dependency for two scalar fields. */
function parseFrontmatter(md: string): Record<string, string> {
  const text = md.replace(/^\uFEFF/, "");
  const m = /^\s*---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m) return {};
  const out: Record<string, string> = {};
  for (const line of m[1]!.split(/\r?\n/)) {
    if (/^\s/.test(line)) continue; // indented → a nested value, not a top-level scalar
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    let val = kv[2]!.trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[kv[1]!] = val;
  }
  return out;
}

/** Parse an uploaded skill tree, enforcing the SDK invariant and extracting the frontmatter metadata.
 *
 *  Rejects (typed `ApiError` 400 `invalid_request_error`, never swallowed): no files; a file with an empty
 *  or traversal (`.`/`..`) path segment; a file not inside a top-level directory (a bare root file); more
 *  than one top-level directory; an unsafe top-level dir name; no `SKILL.md` at the directory root; a
 *  SKILL.md whose YAML frontmatter lacks a `name`.
 *
 *  On success returns `{ directory, name, description, files }` — `files[].relPath` is relative to
 *  `directory` (the top-level segment stripped), bytes base64-encoded — ready for `addSkillVersion`. */
export function parseSkillUpload(files: UploadFile[]): ParsedSkillUpload {
  const bad = (msg: string): never => {
    throw new ApiError(400, "invalid_request_error", `skills upload: ${msg}`);
  };
  if (!Array.isArray(files) || files.length === 0) bad("no files provided");

  const tops = new Set<string>();
  const staged: { relPath: string; bytes: Uint8Array }[] = [];
  for (const f of files) {
    const norm = normalizePath(f.path ?? "");
    if (norm.length === 0) bad("a file has an empty path");
    const segs = norm.split("/");
    // EVERY segment (top-level dir AND nested) must be a single safe path component — `sanitizeSkillDir`
    // rejects empty / `.` / `..` (traversal) AND NUL/C0 control chars. The control-char check is
    // load-bearing: a nested `scripts/foo\0.py` passes the traversal guard but throws ERR_INVALID_ARG_VALUE
    // deep inside writeFile/join at Task 2.3 materialization — the synchronous pre-session.start() spawn
    // region — so it MUST be rejected loudly here, not accepted-then-detonated-later.
    if (segs.some((s) => sanitizeSkillDir(s) === undefined)) bad(`illegal path segment in "${f.path}"`);
    if (segs.length < 2) {
      bad(`file "${norm}" is not inside a top-level directory (the SDK requires one top-level dir with a root SKILL.md)`);
    }
    tops.add(segs[0]!);
    staged.push({ relPath: segs.slice(1).join("/"), bytes: toBytes(f.content) });
  }

  if (tops.size > 1) bad(`multiple top-level directories: ${[...tops].sort().join(", ")} (the SDK requires exactly one)`);
  const directory = [...tops][0]!; // already validated as a safe segment in the per-segment loop above

  const skillMd = staged.find((p) => p.relPath === "SKILL.md");
  if (!skillMd) bad(`missing SKILL.md at the root of "${directory}"`);

  const fm = parseFrontmatter(new TextDecoder().decode(skillMd!.bytes));
  const name = (fm.name ?? "").trim();
  if (name.length === 0) bad("SKILL.md frontmatter is missing a `name` (a leading YAML `---` block with `name:`)");
  const description = (fm.description ?? "").trim();

  const outFiles: SkillFile[] = staged.map((p) => ({ relPath: p.relPath, base64: Buffer.from(p.bytes).toString("base64") }));
  return { directory, name, description, files: outFiles };
}
