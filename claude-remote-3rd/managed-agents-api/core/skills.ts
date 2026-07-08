// Pure skill-reference helpers for the Managed Agents `skills` array (spec A / ADR-040).
//
// An agent's `skills` is an array of REFERENCES (never inline content), max 20. Two ref shapes ride the
// wire (agent create uses `managed-agents-2026-04-01`):
//
//   { type: "anthropic", skill_id: "xlsx" }                              // pre-built doc skill; skill_id = the NAME
//   { type: "custom",    skill_id: "skill_abc123", version: "latest" }   // org skill from the Skills API
//
// `version` on a custom ref is `"latest"` OR an opaque epoch-timestamp STRING (e.g. "1759178010641129" —
// NOT a plain integer). `parseSkillRefs` ONLY classifies + normalizes the refs (no fs, never throws — junk
// is tolerated into `invalid`); `materializeSkills` + `resolveAnthropic` (Task 1.2) layer the SYNCHRONOUS
// filesystem writer on top.

import { existsSync, mkdirSync, rmSync, cpSync, readdirSync, statSync, writeFileSync, readFileSync, renameSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";

/** The SDK's documented per-agent cap. A faithful backend rejects a create declaring more (spec §5 SK8). */
export const MAX_SKILLS = 20;

/** A resolved anthropic skill reference (a pre-built doc skill named by `skill_id`). */
export type AnthropicSkillRef = { skill_id: string };

/** A resolved custom skill reference (a Skills-API skill; `version` = "latest" or an opaque version-id string). */
export type CustomSkillRef = { skill_id: string; version?: string };

/** Either resolved ref shape. */
export type SkillRef = AnthropicSkillRef | CustomSkillRef;

/** The classification of a raw `skills` array: the two well-formed buckets + everything malformed/unknown
 *  surfaced (never swallowed) into `invalid` so a caller can honestly report the skipped entries. */
export type ParsedSkillRefs = {
  anthropic: AnthropicSkillRef[];
  custom: CustomSkillRef[];
  invalid: unknown[];
};

const isNonEmptyString = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** Classify each element of a raw `skills` array by its `type` discriminator, in declared order:
 *  - `type:"anthropic"` with a non-empty string `skill_id` → `anthropic`;
 *  - `type:"custom"` with a non-empty string `skill_id` (and, if present, a string `version`) → `custom`;
 *  - anything else (non-object, unknown `type`, missing/non-string `skill_id`, non-string `version`) → `invalid`.
 *  NEVER throws — tolerates arbitrary junk (the input is `unknown[]` off the wire). */
export function parseSkillRefs(raw: unknown[]): ParsedSkillRefs {
  const out: ParsedSkillRefs = { anthropic: [], custom: [], invalid: [] };
  if (!Array.isArray(raw)) return out;
  for (const el of raw) {
    // Only plain objects carry a ref; null / arrays / primitives are junk.
    if (el === null || typeof el !== "object" || Array.isArray(el)) { out.invalid.push(el); continue; }
    const r = el as Record<string, unknown>;
    if (r.type === "anthropic") {
      if (isNonEmptyString(r.skill_id)) out.anthropic.push({ skill_id: r.skill_id });
      else out.invalid.push(el);
      continue;
    }
    if (r.type === "custom") {
      if (!isNonEmptyString(r.skill_id)) { out.invalid.push(el); continue; }
      // `version` is optional; if present it MUST be a string (an opaque version-id or "latest"). A present
      // non-string version is malformed — surface the whole ref rather than silently dropping the version
      // (which could resolve to the wrong tree). `never-swallow-errors`.
      if (r.version === undefined) { out.custom.push({ skill_id: r.skill_id }); continue; }
      if (typeof r.version === "string") { out.custom.push({ skill_id: r.skill_id, version: r.version }); continue; }
      out.invalid.push(el);
      continue;
    }
    out.invalid.push(el); // unknown or missing `type`
  }
  return out;
}

// ────────────────────────── Task 1.2 — synchronous materialization (anthropic arm) ──────────────────────────
//
// `spawnCloudWorker`/`reawaken` run to `session.start()` BEFORE any `await` (a double-spawn guard), so
// materialization is load-bearingly SYNCHRONOUS — `mkdirSync`/`cpSync` only, never async fs. Skills are
// materialized ONLY into the ma-derived per-session `<configDir>/skills/<directory>/` (the user scope the
// loader scans; spike-confirmed). Every skip is SURFACED via `onNote` (`never-swallow-errors`), never faked.

/** Copy-bound defaults guarding against a runaway skill tree (spec §8.e). Overridable via env / opts. */
export const MA_SKILL_MAX_FILES_DEFAULT = 500;
export const MA_SKILL_MAX_BYTES_DEFAULT = 25 * 1024 * 1024; // 25 MiB

/** The ma-managed manifest filename inside `<configDir>/skills/`: a JSON array of the `<directory>` names ma
 *  has written into this dir. It makes a SHARED config_dir (any dedicated dir — ma-derived OR an operator's,
 *  the latter never TTL-swept) leak-free across sequential agents: on each pass, a prior ma-written skill NOT
 *  re-declared is swept, while the operator's OWN skill dirs (never manifest-listed) are left untouched. A
 *  dotfile ⇒ the skills loader (scans `<dir>/SKILL.md`) ignores it; never a materializable skill itself. */
export const MA_SKILLS_MANIFEST = ".ma-managed.json";

function intEnv(v: string | undefined, def: number): number {
  if (v === undefined) return def;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : def;
}

/** Validate that a resolved `<directory>` is a SINGLE SAFE PATH SEGMENT before it flows into
 *  `rmSync`/`mkdirSync`/`cpSync`. `<directory>` derives from UNTRUSTED create-body input (anthropic = the raw
 *  `skill_id`; custom = the source basename), so a value like `"../../../x"`, `"."`, `".."`, or one carrying
 *  a path separator would normalize OUTSIDE `<configDir>/skills` and turn the clear-before-write `rmSync`
 *  into an arbitrary-path delete. Returns the name iff safe, else `undefined` (→ honest `skill-invalid-name`).
 *  Rejects: empty, `.`/`..`, anything containing `/` or `\` (cross-platform), or any C0 control char / NUL
 *  byte (which pass the separator checks but throw ERR_INVALID_ARG_VALUE deep inside mkdirSync/cpSync). */
export function sanitizeSkillDir(name: string): string | undefined {
  if (name.length === 0) return undefined;
  if (name === "." || name === "..") return undefined;
  if (name.includes("/") || name.includes("\\")) return undefined;
  // eslint-disable-next-line no-control-regex -- intentional: NUL/C0 chars are the exact fs-throw vector.
  if (/[\x00-\x1f]/.test(name)) return undefined;
  return name;
}

/** Expand a leading `~/` (or bare `~`) to the home dir; other paths pass through unchanged. */
function expandTilde(p: string, home: string): string {
  if (p === "~") return home;
  if (p.startsWith("~/")) return join(home, p.slice(2));
  return p;
}

/** The §4.2 anthropic-skills-library probe chain, in priority order:
 *    1. `$MA_ANTHROPIC_SKILLS_DIR` (operator override), if set;
 *    2. the anthropic-agent-skills marketplace path under the config home;
 *    3. `~/refs/claude-skills/skills` (the upstream mirror).
 *  Pure + injectable (env + home are parameters) so tests don't depend on the real filesystem. */
export function anthropicSkillLibs(
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
): string[] {
  const libs: string[] = [];
  const override = env.MA_ANTHROPIC_SKILLS_DIR;
  if (override && override.length > 0) libs.push(expandTilde(override, home));
  libs.push(join(home, ".claude", "plugins", "marketplaces", "anthropic-agent-skills", "skills"));
  libs.push(join(home, "refs", "claude-skills", "skills"));
  return libs;
}

/** Resolve an anthropic `skill_id` to its source dir: the FIRST `<lib>/<skill_id>` in the probe chain that
 *  exists AND carries a `SKILL.md`, else `undefined` (→ honest-defer). `libs` is injectable for testing. */
export function resolveAnthropic(skill_id: string, libs: string[] = anthropicSkillLibs()): string | undefined {
  for (const lib of libs) {
    const dir = join(lib, skill_id);
    if (existsSync(dir) && existsSync(join(dir, "SKILL.md"))) return dir;
  }
  return undefined;
}

/** Recursively count files + total bytes under `dir` (the explicit copy-bound pre-scan — `cpSync` has NO
 *  built-in cap). Symlinks/other entries are not followed (avoids cycles); directories recurse. */
function scanTree(dir: string): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  const stack: string[] = [dir];
  while (stack.length) {
    const d = stack.pop()!;
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, ent.name);
      if (ent.isDirectory()) stack.push(p);
      else if (ent.isFile()) { files++; bytes += statSync(p).size; }
      // symlinks / sockets / fifos: not copied-into by our bound accounting; skip.
    }
  }
  return { files, bytes };
}

/** One file of a resolved custom skill's in-memory tree: `relPath` RELATIVE to the version's top-level
 *  `directory` (e.g. `SKILL.md`, `scripts/x.py`), `base64` the raw bytes. Mirrors `skills-store.ts`'s
 *  `SkillFile` (kept a local shape so `skills.ts` has no import edge back to the store — avoids a cycle). */
export type SkillTreeFile = { relPath: string; base64: string };

/** A custom skill resolved from the Skills store (Task 2.3): the stored version's top-level `directory`
 *  (re-sanitized on materialize) + its base64 file tree. `resolveCustom` returns this INSTEAD of a source
 *  dir path — a custom skill's content lives in the store, not on disk — and {@link materializeSkills}
 *  writes it through the SAME guards as the anthropic `cpSync` arm. */
export type ResolvedCustomSkill = { directory: string; files: SkillTreeFile[] };

/** Options for {@link materializeSkills}. */
export type MaterializeSkillsOpts = {
  /** The worker's `CLAUDE_CONFIG_DIR` (undefined in inherit mode). When set (a dedicated isolated/allowlist
   *  dir — ma-derived OR operator-supplied), skills materialize here, leak-free via the ma-managed manifest;
   *  undefined (inherit) never materializes (the operator's global `~/.claude/skills` is never mutated). */
  configDir: string | undefined;
  /** The classified refs (from {@link parseSkillRefs}). */
  refs: ParsedSkillRefs;
  /** anthropic `skill_id` → source dir (or undefined). */
  resolveAnthropic: (skill_id: string) => string | undefined;
  /** custom `(skill_id, version?)` → the stored version's tree (or undefined → honest-defer); `undefined`
   *  in Phase 1 (custom refs deferred). Returns an in-memory tree, NOT a dir — see {@link ResolvedCustomSkill}. */
  resolveCustom?: ((skill_id: string, version?: string) => ResolvedCustomSkill | undefined) | undefined;
  /** The honest-defer surface — called for every not-materialized / skipped ref (`never-swallow-errors`). */
  onNote: (reason: string, detail?: object) => void;
  /** True iff ANOTHER live session currently shares THIS `configDir` (the caller checks its live map). When
   *  true, the manifest stale-sweep is SKIPPED ENTIRELY — no prior ma-written dir is rm'd — so materializing
   *  this agent can NEVER delete a dir a concurrent live peer is loading. It is a COARSE "don't sweep while
   *  shared" guard, NOT a re-resolution of the peer's current skills, precisely BECAUSE a peer's custom
   *  `"latest"` ref can drift to a NEW `<directory>` after the peer materialized the OLD one — re-resolving now
   *  would miss (and delete) the peer's live OLD dir. Over-protecting (a stale dir lingers until the dir is
   *  unshared) is a bounded LEAK, never a live delete. Omitted/false (the ma-derived per-session dir, or an
   *  operator dir with no live peer) → sweep normally (leak-free cleanup). */
  sharedByLivePeer?: boolean;
  /** Copy-bound overrides (default: env `MA_SKILL_MAX_FILES` / `MA_SKILL_MAX_BYTES`, else the constants). */
  maxFiles?: number;
  maxBytes?: number;
};

/** A small summary of a materialization pass (the primary contract is the fs writes + `onNote` calls). */
export type MaterializeSkillsSummary = {
  /** The `<directory>` names successfully written this pass, in processed order. */
  materialized: string[];
  /** How many `onNote` calls this pass emitted. */
  notes: number;
};

/** Read the ma-managed manifest at `manifestPath` → the list of `<directory>` names ma previously wrote into
 *  this `<configDir>/skills/`. NEVER throws: an absent file (the normal first-spawn case) → `[]` SILENTLY (no
 *  note spam every spawn); any other read error OR a corrupt/non-array body → `[]` + an honest
 *  `skill-manifest-read-failed` note (`never-swallow-errors`). Only string elements survive. */
function readSkillsManifest(manifestPath: string, note: (reason: string, detail?: object) => void): string[] {
  let raw: string;
  try {
    raw = readFileSync(manifestPath, "utf8");
  } catch (e) {
    // ENOENT = the manifest simply isn't there yet (fresh dir / never ma-written) → normal, not an error.
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    note("skill-manifest-read-failed", { error: String(e) });
    return [];
  }
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.filter((x): x is string => typeof x === "string");
    note("skill-manifest-read-failed", { error: "manifest is not a JSON array" });
    return [];
  } catch (e) {
    note("skill-manifest-read-failed", { error: String(e) });
    return [];
  }
}

/** ATOMICALLY rewrite the ma-managed manifest = `names` (the `<directory>` set ma wrote this pass). Writes a
 *  temp sibling then `renameSync`s it over the real path (rename is atomic on a POSIX fs — a torn/concurrent
 *  write can't leave a half-written manifest). NEVER throws: any fs failure → an honest
 *  `skill-manifest-write-failed` note + best-effort temp cleanup + continue (the spawn must not abort). */
function writeSkillsManifest(manifestPath: string, names: string[], note: (reason: string, detail?: object) => void): void {
  const dir = dirname(manifestPath);
  const tmp = join(dir, `${MA_SKILLS_MANIFEST}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(tmp, JSON.stringify(names));
    renameSync(tmp, manifestPath);
  } catch (e) {
    note("skill-manifest-write-failed", { error: String(e) });
    // Best-effort temp cleanup. If BOTH the rename and this rm fail (e.g. skills/ became unwritable), a
    // `.ma-managed.json.tmp-*` dotfile may linger — harmless (the loader ignores non-SKILL.md dotfiles; a
    // later successful write mints a fresh temp) and never a skill, so it is left rather than retried.
    try { rmSync(tmp, { force: true }); } catch { /* best-effort temp cleanup */ }
  }
}

/** SYNCHRONOUSLY materialize the agent's declared skills into `<configDir>/skills/<directory>/`.
 *
 *  - Materializes into ANY dedicated `configDir` (isolated/allowlist — ma-derived OR operator-supplied);
 *    ONLY inherit mode (`configDir` undefined) writes nothing (a single blanket `skills-not-materialized`
 *    note — the operator's global `~/.claude/skills` is never mutated).
 *  - Leak-free reuse of a SHARED dir (an operator `config_dir` is shared across agents + never TTL-swept) via
 *    the ma-managed manifest (`<configDir>/skills/.ma-managed.json`): BEFORE materializing, any prior
 *    ma-written dir NOT re-declared this pass is swept (re-sanitized first, so nothing outside `skills/` is
 *    ever rm'd; a NON-manifest dir = the operator's own skill is never touched); AFTER, the manifest is
 *    rewritten to the set materialized this pass. The manifest read + each stale rm + the atomic rewrite are
 *    EACH never-throw (materialize runs BEFORE any await — the double-spawn guard; a bubbled fs throw would
 *    abort the whole spawn).
 *  - Per ref (anthropic first, then custom — a deterministic order; the buckets lose the interleaved declared
 *    order but each bucket is processed in declared order): resolve → target → collision → pre-scan bound →
 *    clear-before-write → `cpSync`/per-file write. Every skip surfaces an `onNote` reason; nothing is faked.
 *  - Malformed `refs.invalid` entries are NOT handled here — the caller (spawn wiring) surfaces those from
 *    the `parseSkillRefs` result, keeping this writer focused on resolvable refs.
 */
export function materializeSkills(opts: MaterializeSkillsOpts): MaterializeSkillsSummary {
  const { configDir, refs, resolveAnthropic, resolveCustom, sharedByLivePeer } = opts;
  const maxFiles = opts.maxFiles ?? intEnv(process.env.MA_SKILL_MAX_FILES, MA_SKILL_MAX_FILES_DEFAULT);
  const maxBytes = opts.maxBytes ?? intEnv(process.env.MA_SKILL_MAX_BYTES, MA_SKILL_MAX_BYTES_DEFAULT);

  let noteCount = 0;
  const note = (reason: string, detail?: object) => { noteCount++; opts.onNote(reason, detail); };

  // Only anthropic/custom refs are materializable; invalid refs are the caller's to surface.
  const declared = refs.anthropic.length + refs.custom.length;
  if (declared === 0) return { materialized: [], notes: 0 }; // empty skills → byte-equivalent no-op (SK6)

  // inherit (`!configDir`) → do NOT mutate the operator's global `~/.claude/skills`; emit ONE honest note.
  // A dedicated dir (ma-derived OR operator-supplied) DOES materialize (W3 un-defers the operator-dir case).
  if (!configDir) {
    note("skills-not-materialized", { reason: "inherit", count: declared });
    return { materialized: [], notes: noteCount };
  }

  const skillsDir = join(configDir, "skills");
  const manifestPath = join(skillsDir, MA_SKILLS_MANIFEST);

  const materialized: string[] = [];
  const claimed = new Set<string>(); // `<directory>` names successfully written THIS pass (first-wins)

  // A resolved skill's content is EITHER an on-disk source dir (anthropic → `cpSync`) OR an in-memory base64
  // tree from the Skills store (custom → per-file `writeFileSync`). BOTH flow through the SAME `writeContent`
  // below, so every guard (sanitize `<directory>` + per-relPath sanitize + size-bound + collision + clear-
  // before-write + never-throw try/catch) is applied UNIFORMLY — a custom tree gets no weaker checks than a
  // copied dir (Task 2.3: do NOT hack around the anthropic-arm hardening for the store path).
  type ResolvedContent = { kind: "dir"; source: string } | { kind: "tree"; files: SkillTreeFile[] };

  const writeContent = (directory: string, content: ResolvedContent | undefined, ref: unknown) => {
    // Path-traversal guard: `<directory>` is untrusted create-body / store input (anthropic = the raw
    // `skill_id`; custom = the stored version's `directory`, which could PREDATE the upload-parser sanitize) —
    // reject anything that isn't a single safe path segment BEFORE any rmSync/mkdirSync/write, else it escapes
    // `<configDir>/skills` and turns the clear-before-write `rmSync` into an arbitrary-path delete.
    if (sanitizeSkillDir(directory) === undefined) { note("skill-invalid-name", { directory }); return; }
    // Unresolved: no source dir / a store miss → honest-defer (never a faked dir).
    if (!content) { note("skill-unresolved", { ref }); return; }
    // A resolvable skill MUST carry a root SKILL.md (belt-and-suspenders vs a resolver returning a bad tree).
    const hasSkillMd = content.kind === "dir"
      ? existsSync(join(content.source, "SKILL.md"))
      : content.files.some((f) => f.relPath === "SKILL.md");
    if (!hasSkillMd) { note("skill-unresolved", { ref }); return; }
    // Collision: this `<directory>` was already written this pass → first-wins, surface + skip (SK7).
    if (claimed.has(directory)) { note("skill-collision", { directory }); return; }
    // Defense-in-depth (never-throw contract): materialize runs SYNCHRONOUSLY before session.start(), so a raw
    // fs throw here (EACCES/ENOSPC/ENOTDIR mid-copy, a residual bad path, …) would abort the WHOLE pass and
    // bubble into the spawn caller. Isolate it per-skill: any residual throw → a skill-write-failed note +
    // skip, so one bad skill never un-materializes its valid siblings.
    try {
      const target = join(configDir, "skills", directory);
      if (content.kind === "dir") {
        // Copy-bound pre-scan (the ONLY cap — cpSync has none). PER-SKILL, not cumulative (spec §8.e).
        const { files, bytes } = scanTree(content.source);
        if (files > maxFiles || bytes > maxBytes) { note("skill-too-large", { directory, files, bytes }); return; }
        // Clear-before-write: rm ONLY this target (idempotent re-materialization; never other dirs), then copy
        // the WHOLE tree (SKILL.md + supporting files).
        rmSync(target, { recursive: true, force: true });
        mkdirSync(target, { recursive: true });
        cpSync(content.source, target, { recursive: true });
      } else {
        // Custom in-memory tree: decode + VALIDATE every relPath segment BEFORE any write. A stored `relPath`
        // could carry `..` / a control char (a pre-parser-fix record); an unchecked one would let
        // `join(target, relPath)` escape the target or throw ERR_INVALID_ARG_VALUE mid-write. Validating the
        // WHOLE tree first ⇒ a poisoned tree is skipped ATOMICALLY — no partial write, and (crucially) the
        // clear-before-write `rmSync` never runs, so a bad incoming version can't clobber a prior good target.
        const decoded: { relPath: string; bytes: Buffer }[] = [];
        for (const f of content.files) {
          const segs = f.relPath.split("/");
          if (f.relPath.length === 0 || segs.some((s) => sanitizeSkillDir(s) === undefined)) {
            note("skill-invalid-name", { directory, relPath: f.relPath }); return;
          }
          decoded.push({ relPath: f.relPath, bytes: Buffer.from(f.base64, "base64") });
        }
        const totalBytes = decoded.reduce((n, d) => n + d.bytes.length, 0);
        if (decoded.length > maxFiles || totalBytes > maxBytes) {
          note("skill-too-large", { directory, files: decoded.length, bytes: totalBytes }); return;
        }
        rmSync(target, { recursive: true, force: true });
        mkdirSync(target, { recursive: true });
        for (const d of decoded) {
          const dest = join(target, d.relPath);
          mkdirSync(dirname(dest), { recursive: true }); // nested relPath dirs (scripts/, assets/, …)
          writeFileSync(dest, d.bytes);
        }
      }
      claimed.add(directory);
      materialized.push(directory);
    } catch (e) {
      note("skill-write-failed", { directory, error: String(e) });
    }
  };

  // Resolve every ref to its target `<directory>` + content FIRST (anthropic first, then custom — a
  // deterministic order; each bucket in declared order). Precomputing the write-list lets us know the set of
  // target `<directory>` names BEFORE the manifest stale-sweep, so a re-declared skill is left in place (its
  // own clear-before-write refreshes it) rather than swept-then-rewritten.
  type WriteItem = { directory: string; content: ResolvedContent | undefined; ref: unknown };
  const items: WriteItem[] = [];
  // anthropic arm — `<directory>` = `skill_id`; content = the resolved source dir (undefined → honest-defer).
  for (const ref of refs.anthropic) {
    const source = resolveAnthropic(ref.skill_id);
    items.push({ directory: ref.skill_id, content: source ? { kind: "dir", source } : undefined, ref });
  }
  // custom arm — Phase 1 has no `resolveCustom` → honest interim defer; Phase 2 wires a store-backed resolver
  // (see {@link makeCustomResolver}) returning the version's tree; `<directory>` = the stored (re-sanitized)
  // `directory`. A store miss (unknown skill / version / null latest) → skill-unresolved (never a faked dir).
  for (const ref of refs.custom) {
    if (!resolveCustom) { note("custom-skill-deferred-phase-2", { skill_id: ref.skill_id }); continue; }
    const resolved = resolveCustom(ref.skill_id, ref.version);
    if (!resolved) { note("skill-unresolved", { ref }); continue; }
    items.push({ directory: resolved.directory, content: { kind: "tree", files: resolved.files }, ref });
  }
  const targetNames = new Set(items.map((it) => it.directory));

  // ── ma-managed manifest, step 1 — read the dirs ma previously wrote here (absent/corrupt → [], never throw).
  const prevManaged = readSkillsManifest(manifestPath, note);

  // ── step 2 — sweep any prior ma-written dir NOT re-declared this pass (a genuinely-abandoned skill from a
  // no-longer-live / different agent). The sweep is SKIPPED ENTIRELY when a concurrent LIVE peer shares this
  // dir (`sharedByLivePeer`): while shared, we must NOT delete ANY prior ma dir, because a live peer may be
  // loading a dir whose name we can't reliably re-derive (its custom `"latest"` ref can have drifted to a NEW
  // `<directory>` after it materialized the OLD one — re-resolving now would miss the live OLD dir and delete
  // it). Over-protecting (a stale dir lingers until the dir is unshared) is a bounded LEAK, never a live delete.
  // When NOT shared (the ma-derived per-session dir, or an operator dir with no live peer): sweep normally. Each
  // rm re-sanitizes the name (never rm outside `<configDir>/skills/`); a dir NOT in the manifest (the operator's
  // OWN skill) is never listed here → never touched. Never-throw per rm.
  if (!sharedByLivePeer) {
    for (const name of prevManaged) {
      if (targetNames.has(name)) continue;                // still declared → its own clear-before-write refreshes it
      if (sanitizeSkillDir(name) === undefined) continue; // a corrupt/hostile manifest entry → refuse to rm it
      try {
        rmSync(join(skillsDir, name), { recursive: true, force: true });
      } catch (e) {
        note("skill-manifest-clean-failed", { directory: name, error: String(e) });
      }
    }
  }

  // ── step 3 — materialize the current set (every existing guard lives in writeContent).
  for (const it of items) writeContent(it.directory, it.content, it.ref);

  // ── step 4 — rewrite the manifest = the dirs ma wrote this pass, ATOMICALLY. Skip the write entirely when
  // nothing was written AND nothing was previously managed (a fresh dir stays untouched → byte-equivalent
  // no-op for the never-materialized case, e.g. all-unresolved / Phase-1 custom defer).
  //
  // RESIDUAL (non-destructive, documented — see ADR-040): the manifest records ONLY this pass's materialized
  // set, so a prior dir that survived a skipped sweep (shared by a live peer) drops out of the manifest → it
  // becomes untracked (leaks like an operator's own dir; it will be swept on a LATER pass once the dir is no
  // longer shared, since prevManaged is re-read each pass — so the leak is bounded to the shared window). This
  // is a LEAK, never a delete. Two agents writing the manifest at the exact same instant likewise race
  // last-writer-wins → at worst a dropped entry (a leak), never a destructive rm (the sweep is share-gated +
  // sanitized). Deferred as not needed for correctness (a bounded leak on a dir the operator chose to share).
  if (materialized.length > 0 || prevManaged.length > 0) {
    writeSkillsManifest(manifestPath, materialized, note);
  }

  return { materialized, notes: noteCount };
}

// ────────────────────────── Task 2.3 — the store-backed custom resolver ──────────────────────────
//
// A custom ref `{ type:"custom", skill_id, version? }` resolves against the Skills store (spec §4.3): look up
// the skill, resolve `version` ("latest"/omitted → the skill's `latest_version`, else the given opaque
// version-id string), fetch that version → its stored `{ directory, files }` tree. Any miss (unknown skill,
// unknown version, or a null `latest_version` = no versions yet) → `undefined`, which `materializeSkills`
// turns into an honest `skill-unresolved` note (never a faked dir).

/** The minimal structural view of the Skills store this resolver needs (a `SkillsStore` satisfies it
 *  structurally — so `skills.ts` keeps NO import edge to `skills-store.ts`, avoiding a cycle, and the resolver
 *  stays trivially unit-testable with a fake). Only `latest_version` off the skill + the version's
 *  `directory`/`files` are read; the full store objects carry more, harmlessly (`richest-context-flow`). */
export type SkillsLookup = {
  getSkill(id: string): { latest_version: string | null } | undefined;
  getSkillVersion(skillId: string, version: string): { directory: string; files: SkillTreeFile[] } | undefined;
};

/** Build the `resolveCustom` wired into `materializeSkills`: `(skill_id, version?) → ResolvedCustomSkill | undefined`.
 *  Resolution: unknown `skill_id` → undefined; `version` `undefined`/`"latest"` → the skill's `latest_version`
 *  (a null latest, i.e. no versions, → undefined); else the given version-id string; unknown resolved version
 *  → undefined. The returned tree is the stored version's `{ directory, files }` verbatim — `materializeSkills`
 *  re-sanitizes both `directory` and every nested `relPath` before writing (defense in depth). */
export function makeCustomResolver(
  skills: SkillsLookup,
): (skill_id: string, version?: string) => ResolvedCustomSkill | undefined {
  return (skill_id, version) => {
    const skill = skills.getSkill(skill_id);
    if (!skill) return undefined; // unknown skill_id
    const resolvedVersion = version === undefined || version === "latest" ? skill.latest_version : version;
    if (!resolvedVersion) return undefined; // null latest_version (no versions) → honest-defer
    const v = skills.getSkillVersion(skill_id, resolvedVersion);
    if (!v) return undefined; // unknown/removed version
    return { directory: v.directory, files: v.files };
  };
}
