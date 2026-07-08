import { test, expect, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  materializeSkills,
  resolveAnthropic,
  anthropicSkillLibs,
  parseSkillRefs,
  makeCustomResolver,
  type ParsedSkillRefs,
} from "../core/skills";
import { Store } from "../core/store";

// Task 1.2 — the SYNCHRONOUS materialization resolver + writer (anthropic arm) and the resolveAnthropic
// probe chain. Every oracle is REAL: it asserts on-disk file contents / paths + the honest-defer note
// reasons, never a self-consistent encode↔decode. A FAKE source skills library is built per-test in a
// temp dir; no test depends on the real filesystem / the operator's anthropic-agent-skills plugin.

// ─────────────────────────── temp-dir harness ───────────────────────────

const tmps: string[] = [];
function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tmps.push(d);
  return d;
}
afterEach(() => {
  while (tmps.length) {
    try { rmSync(tmps.pop()!, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
  }
});

/** Build a fake skill definition tree `<lib>/<id>/` with a SKILL.md + a supporting `scripts/foo.py`. */
function fakeSkill(lib: string, id: string, opts: { body?: string; script?: string; extra?: Record<string, string> } = {}): string {
  const dir = join(lib, id);
  mkdirSync(join(dir, "scripts"), { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), opts.body ?? `---\nname: ${id}\ndescription: fake ${id}\n---\n# ${id}\n`);
  writeFileSync(join(dir, "scripts", "foo.py"), opts.script ?? `print("hello from ${id}")\n`);
  for (const [rel, content] of Object.entries(opts.extra ?? {})) {
    const p = join(dir, rel);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, content);
  }
  return dir;
}

/** A note collector: onNote → an inspectable array (the honest-defer oracle). */
function noteSink() {
  const notes: { reason: string; detail?: any }[] = [];
  return { notes, onNote: (reason: string, detail?: object) => notes.push({ reason, detail }) };
}

const anthro = (...ids: string[]): ParsedSkillRefs => parseSkillRefs(ids.map((skill_id) => ({ type: "anthropic", skill_id })));

/** base64-encode a UTF-8 string (a stored skill file's `base64` field). */
const b64 = (s: string): string => Buffer.from(s).toString("base64");
/** Build a stored custom-skill file tree `{ relPath, base64 }[]` from a `{ relPath: content }` map. */
const treeFiles = (files: Record<string, string>): { relPath: string; base64: string }[] =>
  Object.entries(files).map(([relPath, content]) => ({ relPath, base64: b64(content) }));
/** A single custom ref parsed from a wire entry (mirrors what the spawn wire feeds `materializeSkills`). */
const customRefs = (skill_id: string, version?: string): ParsedSkillRefs =>
  parseSkillRefs([{ type: "custom", skill_id, ...(version !== undefined ? { version } : {}) }]);

// ─────────────────────────── resolveAnthropic (probe chain) ───────────────────────────

test("resolveAnthropic returns <lib>/<id> iff the dir AND its SKILL.md exist", () => {
  const lib = tmp("ma-lib-");
  fakeSkill(lib, "xlsx");
  // dir with NO SKILL.md → unresolved
  mkdirSync(join(lib, "empty"), { recursive: true });

  expect(resolveAnthropic("xlsx", [lib])).toBe(join(lib, "xlsx"));
  expect(resolveAnthropic("empty", [lib])).toBeUndefined(); // dir exists but no SKILL.md
  expect(resolveAnthropic("nope", [lib])).toBeUndefined(); // dir absent
});

test("resolveAnthropic walks the probe chain in order (first hit wins)", () => {
  const lib1 = tmp("ma-lib1-");
  const lib2 = tmp("ma-lib2-");
  fakeSkill(lib2, "pdf"); // only in the second lib
  fakeSkill(lib1, "docx", { body: "FROM-LIB1" });
  fakeSkill(lib2, "docx", { body: "FROM-LIB2" }); // present in BOTH → lib1 wins

  expect(resolveAnthropic("pdf", [lib1, lib2])).toBe(join(lib2, "pdf"));
  expect(resolveAnthropic("docx", [lib1, lib2])).toBe(join(lib1, "docx"));
});

test("anthropicSkillLibs puts MA_ANTHROPIC_SKILLS_DIR first, then the two default probe paths", () => {
  const libs = anthropicSkillLibs({ MA_ANTHROPIC_SKILLS_DIR: "/custom/skills" }, "/home/u");
  expect(libs[0]).toBe("/custom/skills");
  expect(libs).toContain("/home/u/.claude/plugins/marketplaces/anthropic-agent-skills/skills");
  expect(libs).toContain("/home/u/refs/claude-skills/skills");
  // no env override → the default chain only
  const dflt = anthropicSkillLibs({}, "/home/u");
  expect(dflt[0]).toBe("/home/u/.claude/plugins/marketplaces/anthropic-agent-skills/skills");
});

// ─────────────────────────── happy path — whole-tree copy ───────────────────────────

test("anthropic ref materializes the WHOLE tree (SKILL.md + supporting scripts/foo.py) into <configDir>/skills/<id>/", () => {
  const lib = tmp("ma-lib-");
  fakeSkill(lib, "xlsx", { body: "XLSX-BODY", script: "SCRIPT-BODY" });
  const cfg = tmp("ma-cfg-");
  const { notes, onNote } = noteSink();

  const summary = materializeSkills({
    configDir: cfg, refs: anthro("xlsx"),
    resolveAnthropic: (id) => resolveAnthropic(id, [lib]), resolveCustom: undefined, onNote,
  });

  const target = join(cfg, "skills", "xlsx");
  expect(readFileSync(join(target, "SKILL.md"), "utf8")).toContain("XLSX-BODY");
  expect(readFileSync(join(target, "scripts", "foo.py"), "utf8")).toContain("SCRIPT-BODY"); // supporting file copied
  expect(summary.materialized).toEqual(["xlsx"]);
  expect(notes).toEqual([]); // clean happy path — no notes
});

// ─────────────────────────── SK7 — collision (first-wins) ───────────────────────────

test("SK7: two refs resolving to the SAME <directory> → first-wins + a skill-collision note, first tree intact", () => {
  const lib = tmp("ma-lib-");
  fakeSkill(lib, "xlsx", { body: "THE-ONE-TRUE-XLSX" });
  const cfg = tmp("ma-cfg-");
  const { notes, onNote } = noteSink();

  const summary = materializeSkills({
    configDir: cfg, refs: anthro("xlsx", "xlsx"), // duplicate → same directory
    resolveAnthropic: (id) => resolveAnthropic(id, [lib]), resolveCustom: undefined, onNote,
  });

  expect(summary.materialized).toEqual(["xlsx"]); // materialized exactly once
  const collisions = notes.filter((n) => n.reason === "skill-collision");
  expect(collisions.length).toBe(1);
  expect(collisions[0].detail?.directory).toBe("xlsx");
  // first skill's tree is intact (not clobbered / not doubled)
  expect(readFileSync(join(cfg, "skills", "xlsx", "SKILL.md"), "utf8")).toContain("THE-ONE-TRUE-XLSX");
});

// ─────────────────────────── SK3 — honest-defer, others still materialize ───────────────────────────

test("SK3: an unresolvable id → skill-unresolved note + skip; OTHER valid skills still materialize", () => {
  const lib = tmp("ma-lib-");
  fakeSkill(lib, "pdf");
  const cfg = tmp("ma-cfg-");
  const { notes, onNote } = noteSink();

  const summary = materializeSkills({
    configDir: cfg, refs: anthro("ghost", "pdf"), // ghost has no source
    resolveAnthropic: (id) => resolveAnthropic(id, [lib]), resolveCustom: undefined, onNote,
  });

  expect(existsSync(join(cfg, "skills", "ghost"))).toBe(false); // NO faked dir for the unresolvable ref
  expect(existsSync(join(cfg, "skills", "pdf", "SKILL.md"))).toBe(true); // the valid one still landed
  expect(summary.materialized).toEqual(["pdf"]);
  const unresolved = notes.filter((n) => n.reason === "skill-unresolved");
  expect(unresolved.length).toBe(1);
  expect((unresolved[0].detail as any)?.ref?.skill_id).toBe("ghost");
});

// ─────────────────────────── W3 — a dedicated dir (ma-derived OR operator) materializes ───────────────────────────

test("operator-supplied config_dir (≠ the ma-derived path) NOW materializes the agent's skills + writes an ma-managed manifest", () => {
  const lib = tmp("ma-lib-");
  fakeSkill(lib, "xlsx", { body: "OP-XLSX" });
  const cfg = tmp("ma-op-"); // an operator-supplied dedicated dir (not the ma-derived per-session path)
  const { notes, onNote } = noteSink();

  const summary = materializeSkills({
    configDir: cfg, refs: anthro("xlsx"),
    resolveAnthropic: (id) => resolveAnthropic(id, [lib]), resolveCustom: undefined, onNote,
  });

  // W3: the operator dir arm FLIPPED from "not written" to "written" (leak-free via the manifest).
  expect(readFileSync(join(cfg, "skills", "xlsx", "SKILL.md"), "utf8")).toContain("OP-XLSX");
  expect(summary.materialized).toEqual(["xlsx"]);
  expect(JSON.parse(readFileSync(join(cfg, "skills", ".ma-managed.json"), "utf8"))).toEqual(["xlsx"]);
  expect(notes).toEqual([]); // no operator-config-dir skip note anymore — a dedicated dir gets its skills
});

test("inherit (configDir undefined) → NO writes, a skills-not-materialized note with reason 'inherit'", () => {
  const lib = tmp("ma-lib-");
  fakeSkill(lib, "xlsx");
  const { notes, onNote } = noteSink();

  const summary = materializeSkills({
    configDir: undefined, refs: anthro("xlsx", "pdf"),
    resolveAnthropic: (id) => resolveAnthropic(id, [lib]), resolveCustom: undefined, onNote,
  });

  expect(summary.materialized).toEqual([]);
  expect(notes).toEqual([{ reason: "skills-not-materialized", detail: { reason: "inherit", count: 2 } }]);
});

// ─────────────────────────── W3 — leak-free reuse of a SHARED dir via the ma-managed manifest ───────────────────────────
// The keystone: an operator `config_dir` is SHARED across agents + never TTL-swept. Agent A's skills must NOT
// leak to agent B. The manifest tracks ma-written dirs so a re-used dir is swept of prior ma skills NOT
// re-declared — while the operator's OWN (never-manifest-listed) skills survive untouched.

test("leak-free reuse: agent B into agent A's SAME dir sweeps A's ma-written skill; the operator's OWN dir survives", () => {
  const lib = tmp("ma-lib-");
  fakeSkill(lib, "skillX", { body: "X-BODY" });
  fakeSkill(lib, "skillY", { body: "Y-BODY" });
  const cfg = tmp("ma-op-"); // ONE shared operator config_dir reused by both agents
  // the operator's OWN pre-existing skill (never ma-managed) — must SURVIVE both passes
  mkdirSync(join(cfg, "skills", "operator-own"), { recursive: true });
  writeFileSync(join(cfg, "skills", "operator-own", "SKILL.md"), "OPERATOR-OWN");
  const resolve = (id: string) => resolveAnthropic(id, [lib]);

  // agent A → skillX
  materializeSkills({ configDir: cfg, refs: anthro("skillX"), resolveAnthropic: resolve, resolveCustom: undefined, onNote: noteSink().onNote });
  expect(existsSync(join(cfg, "skills", "skillX", "SKILL.md"))).toBe(true);
  expect(JSON.parse(readFileSync(join(cfg, "skills", ".ma-managed.json"), "utf8"))).toEqual(["skillX"]);

  // agent B → skillY into the SAME dir
  const summary = materializeSkills({ configDir: cfg, refs: anthro("skillY"), resolveAnthropic: resolve, resolveCustom: undefined, onNote: noteSink().onNote });

  expect(summary.materialized).toEqual(["skillY"]);
  expect(existsSync(join(cfg, "skills", "skillY", "SKILL.md"))).toBe(true);
  expect(existsSync(join(cfg, "skills", "skillX"))).toBe(false); // A's skill SWEPT (ma-managed, not in B's set)
  expect(JSON.parse(readFileSync(join(cfg, "skills", ".ma-managed.json"), "utf8"))).toEqual(["skillY"]);
  // the operator's OWN dir survives — never manifest-listed → never rm'd
  expect(readFileSync(join(cfg, "skills", "operator-own", "SKILL.md"), "utf8")).toBe("OPERATOR-OWN");
});

// ─────────────────────────── W3 — manifest never-throw (corrupt read + write failure) ───────────────────────────

test("corrupt .ma-managed.json → treated as empty, no throw, materialization proceeds + an honest read-failed note; manifest recovered", () => {
  const lib = tmp("ma-lib-");
  fakeSkill(lib, "xlsx");
  const cfg = tmp("ma-cfg-");
  mkdirSync(join(cfg, "skills"), { recursive: true });
  writeFileSync(join(cfg, "skills", ".ma-managed.json"), "{ not json [["); // corrupt body
  const { notes, onNote } = noteSink();

  let summary: any;
  expect(() => {
    summary = materializeSkills({
      configDir: cfg, refs: anthro("xlsx"),
      resolveAnthropic: (id) => resolveAnthropic(id, [lib]), resolveCustom: undefined, onNote,
    });
  }).not.toThrow(); // a corrupt manifest must NOT bubble a throw out of the pre-session.start() region

  expect(summary.materialized).toEqual(["xlsx"]); // proceeded despite the corrupt manifest
  expect(existsSync(join(cfg, "skills", "xlsx", "SKILL.md"))).toBe(true);
  expect(notes.some((n) => n.reason === "skill-manifest-read-failed")).toBe(true); // surfaced, not swallowed
  expect(JSON.parse(readFileSync(join(cfg, "skills", ".ma-managed.json"), "utf8"))).toEqual(["xlsx"]); // recovered
});

test("manifest write failure → skill-manifest-write-failed note, spawn continues (the skill still materializes)", () => {
  const lib = tmp("ma-lib-");
  fakeSkill(lib, "xlsx");
  const cfg = tmp("ma-cfg-");
  // Force the atomic rewrite's renameSync to throw: make the manifest PATH a NON-EMPTY directory.
  mkdirSync(join(cfg, "skills", ".ma-managed.json"), { recursive: true });
  writeFileSync(join(cfg, "skills", ".ma-managed.json", "block.txt"), "x");
  const { notes, onNote } = noteSink();

  let summary: any;
  expect(() => {
    summary = materializeSkills({
      configDir: cfg, refs: anthro("xlsx"),
      resolveAnthropic: (id) => resolveAnthropic(id, [lib]), resolveCustom: undefined, onNote,
    });
  }).not.toThrow(); // a manifest-write throw must NOT abort the spawn

  expect(summary.materialized).toEqual(["xlsx"]); // the skill still landed
  expect(existsSync(join(cfg, "skills", "xlsx", "SKILL.md"))).toBe(true);
  expect(notes.some((n) => n.reason === "skill-manifest-write-failed")).toBe(true);
});

// ─────────────────────────── W3 — manifest entry path-safety (never rm outside <configDir>/skills/) ───────────────────────────

test("manifest safety: a traversal / control-char manifest entry is sanitize-skipped (never rm'd); a legit stale entry IS swept; nothing outside touched", () => {
  const lib = tmp("ma-lib-");
  fakeSkill(lib, "skillY");
  const cfg = tmp("ma-cfg-");
  mkdirSync(join(cfg, "skills"), { recursive: true });
  // a canary OUTSIDE skills/ that a naive rm(join(skillsDir, "../evil")) would destroy
  writeFileSync(join(cfg, "evil-canary.txt"), "OUTSIDE");
  // a legit stale ma-managed skill (safe single segment) that SHOULD be swept
  mkdirSync(join(cfg, "skills", "staleSkill"), { recursive: true });
  writeFileSync(join(cfg, "skills", "staleSkill", "SKILL.md"), "STALE");
  // a poisoned manifest: a traversal name + a control-char name + the legit stale name
  writeFileSync(join(cfg, "skills", ".ma-managed.json"), JSON.stringify(["../evil-canary.txt", "ctrl" + String.fromCharCode(1) + "x", "staleSkill"]));
  const { notes, onNote } = noteSink();

  let summary: any;
  expect(() => {
    summary = materializeSkills({
      configDir: cfg, refs: anthro("skillY"),
      resolveAnthropic: (id) => resolveAnthropic(id, [lib]), resolveCustom: undefined, onNote,
    });
  }).not.toThrow();

  expect(summary.materialized).toEqual(["skillY"]);
  // the traversal manifest entry was sanitize-skipped → the outside canary SURVIVES (rm never escaped skills/)
  expect(readFileSync(join(cfg, "evil-canary.txt"), "utf8")).toBe("OUTSIDE");
  // the legit stale skill (safe segment, ma-managed, not re-declared) WAS swept
  expect(existsSync(join(cfg, "skills", "staleSkill"))).toBe(false);
  expect(JSON.parse(readFileSync(join(cfg, "skills", ".ma-managed.json"), "utf8"))).toEqual(["skillY"]);
  void notes;
});

// ─────────────────────────── W3 — live-peer-aware sweep (never delete a concurrent peer's live skill) ───────────────────────────
// The destructive hazard W3 would introduce for a SHARED operator config_dir: agent B's manifest sweep must
// NOT rm a skill dir a concurrently-LIVE agent A is loading. The guard is COARSE (`sharedByLivePeer`): while a
// live peer shares this dir, the WHOLE stale-sweep is skipped (over-protect → bounded leak, never a delete),
// because a peer's actual on-disk dir can't be reliably re-derived (custom `"latest"` drift). Not shared → sweep.

test("live-peer sweep guard: sharedByLivePeer=true → NO prior ma dir is swept (over-protect); the new skill still lands", () => {
  const lib = tmp("ma-lib-");
  fakeSkill(lib, "skillQ", { body: "Q-NEW" });
  const cfg = tmp("ma-op-"); // a SHARED operator config_dir
  // prior ma-managed state: skillP (a live peer's) + oldDrift (a dir whose name a peer's "latest" has drifted from)
  mkdirSync(join(cfg, "skills", "skillP"), { recursive: true });
  writeFileSync(join(cfg, "skills", "skillP", "SKILL.md"), "P-LIVE-ONDISK");
  mkdirSync(join(cfg, "skills", "oldDrift"), { recursive: true });
  writeFileSync(join(cfg, "skills", "oldDrift", "SKILL.md"), "OLD-DRIFT-LIVE");
  writeFileSync(join(cfg, "skills", ".ma-managed.json"), JSON.stringify(["skillP", "oldDrift"]));
  const { onNote } = noteSink();

  const summary = materializeSkills({
    configDir: cfg, refs: anthro("skillQ"),
    resolveAnthropic: (id) => resolveAnthropic(id, [lib]), resolveCustom: undefined,
    sharedByLivePeer: true, // a concurrent live peer shares this dir → protect ALL prior ma dirs
    onNote,
  });

  expect(summary.materialized).toEqual(["skillQ"]);
  expect(existsSync(join(cfg, "skills", "skillQ", "SKILL.md"))).toBe(true); // the new skill landed
  // NEITHER prior dir is swept while shared — even one not re-declared and not name-derivable survives (no delete)
  expect(readFileSync(join(cfg, "skills", "skillP", "SKILL.md"), "utf8")).toBe("P-LIVE-ONDISK");
  expect(readFileSync(join(cfg, "skills", "oldDrift", "SKILL.md"), "utf8")).toBe("OLD-DRIFT-LIVE");
});

test("live-peer sweep guard: sharedByLivePeer false/omitted → a genuinely-stale ma dir IS swept (leak-free cleanup unchanged)", () => {
  const lib = tmp("ma-lib-");
  fakeSkill(lib, "skillQ", { body: "Q-NEW" });
  const cfg = tmp("ma-op-");
  mkdirSync(join(cfg, "skills", "deadSkill"), { recursive: true });
  writeFileSync(join(cfg, "skills", "deadSkill", "SKILL.md"), "DEAD");
  writeFileSync(join(cfg, "skills", ".ma-managed.json"), JSON.stringify(["deadSkill"]));
  const { onNote } = noteSink();

  const summary = materializeSkills({
    configDir: cfg, refs: anthro("skillQ"),
    resolveAnthropic: (id) => resolveAnthropic(id, [lib]), resolveCustom: undefined,
    // sharedByLivePeer omitted → false → normal sweep
    onNote,
  });

  expect(summary.materialized).toEqual(["skillQ"]);
  expect(existsSync(join(cfg, "skills", "deadSkill"))).toBe(false); // no live peer → SWEPT
  expect(JSON.parse(readFileSync(join(cfg, "skills", ".ma-managed.json"), "utf8"))).toEqual(["skillQ"]);
});

// ─────────────────────────── SK6-ish — empty skills → byte-equivalent no-op ───────────────────────────

test("empty skills → no dir, no note-of-substance (byte-equivalent spawn)", () => {
  const cfg = tmp("ma-cfg-");
  const { notes, onNote } = noteSink();

  const summary = materializeSkills({
    configDir: cfg, refs: parseSkillRefs([]),
    resolveAnthropic: () => undefined, resolveCustom: undefined, onNote,
  });

  expect(existsSync(join(cfg, "skills"))).toBe(false);
  expect(summary).toEqual({ materialized: [], notes: 0 });
  expect(notes).toEqual([]);
});

// ─────────────────────────── pre-scan bound breach → skip + note ───────────────────────────

test("pre-scan file-count breach → skill-too-large note + skip (no partial copy)", () => {
  const lib = tmp("ma-lib-");
  fakeSkill(lib, "xlsx"); // SKILL.md + scripts/foo.py = 2 files
  const cfg = tmp("ma-cfg-");
  const { notes, onNote } = noteSink();

  const summary = materializeSkills({
    configDir: cfg, refs: anthro("xlsx"),
    resolveAnthropic: (id) => resolveAnthropic(id, [lib]), resolveCustom: undefined, onNote,
    maxFiles: 1, // 2 > 1 → breach
  });

  expect(existsSync(join(cfg, "skills", "xlsx"))).toBe(false); // skipped, nothing written
  expect(summary.materialized).toEqual([]);
  const tooLarge = notes.filter((n) => n.reason === "skill-too-large");
  expect(tooLarge.length).toBe(1);
  expect(tooLarge[0].detail).toMatchObject({ directory: "xlsx", files: 2 });
});

test("pre-scan byte-size breach → skill-too-large note + skip", () => {
  const lib = tmp("ma-lib-");
  fakeSkill(lib, "big", { body: "x".repeat(1000) });
  const cfg = tmp("ma-cfg-");
  const { notes, onNote } = noteSink();

  const summary = materializeSkills({
    configDir: cfg, refs: anthro("big"),
    resolveAnthropic: (id) => resolveAnthropic(id, [lib]), resolveCustom: undefined, onNote,
    maxBytes: 100, // 1000 > 100 → breach
  });

  expect(existsSync(join(cfg, "skills", "big"))).toBe(false);
  expect(summary.materialized).toEqual([]);
  expect(notes.some((n) => n.reason === "skill-too-large" && (n.detail as any)?.bytes > 100)).toBe(true);
});

// ─────────────────────────── clear-before-write — idempotent re-materialization ───────────────────────────

test("clear-before-write: re-materializing a SHRUNK source leaves NO stale files in the target", () => {
  const lib = tmp("ma-lib-");
  fakeSkill(lib, "xlsx", { extra: { "stale.txt": "STALE" } });
  const cfg = tmp("ma-cfg-");
  const { onNote } = noteSink();

  // pass 1 — source has stale.txt
  materializeSkills({
    configDir: cfg, refs: anthro("xlsx"),
    resolveAnthropic: (id) => resolveAnthropic(id, [lib]), resolveCustom: undefined, onNote,
  });
  expect(existsSync(join(cfg, "skills", "xlsx", "stale.txt"))).toBe(true);

  // shrink the source, then re-materialize (mirrors SK2 reawaken finding the dir present)
  rmSync(join(lib, "xlsx", "stale.txt"));
  materializeSkills({
    configDir: cfg, refs: anthro("xlsx"),
    resolveAnthropic: (id) => resolveAnthropic(id, [lib]), resolveCustom: undefined, onNote,
  });

  expect(existsSync(join(cfg, "skills", "xlsx", "stale.txt"))).toBe(false); // stale file gone (rm-before-copy)
  expect(existsSync(join(cfg, "skills", "xlsx", "SKILL.md"))).toBe(true); // fresh tree present
});

// ─────────────────────────── custom refs deferred in Phase 1 ───────────────────────────

test("custom ref with no resolveCustom (Phase 1) → custom-skill-deferred-phase-2 note + skip", () => {
  const cfg = tmp("ma-cfg-");
  const { notes, onNote } = noteSink();

  const summary = materializeSkills({
    configDir: cfg,
    refs: parseSkillRefs([{ type: "custom", skill_id: "skill_abc", version: "latest" }]),
    resolveAnthropic: () => undefined, resolveCustom: undefined, onNote,
  });

  expect(summary.materialized).toEqual([]);
  expect(existsSync(join(cfg, "skills"))).toBe(false);
  const deferred = notes.filter((n) => n.reason === "custom-skill-deferred-phase-2");
  expect(deferred.length).toBe(1);
  expect(deferred[0].detail).toMatchObject({ skill_id: "skill_abc" });
});

// ─────────────────────────── path-traversal safety (BLOCKER fix) ───────────────────────────
// `<directory>` is derived from UNTRUSTED create-body input (anthropic = raw skill_id; custom = basename of
// the resolved source). Without sanitization a ref like `"../../../x"` / `"."` / `".."` normalizes OUTSIDE
// `<configDir>/skills`, turning the clear-before-write `rmSync({recursive,force})` into an arbitrary-path
// delete. These oracles assert canaries OUTSIDE the skill target SURVIVE + an honest `skill-invalid-name`
// note fires + nothing is materialized. A `resolveAnthropic` that returns a REAL source for any id is used
// so the write path is genuinely reached (the exploit is live absent the sanitize).

test("path-traversal / non-segment skill directory names are rejected (skill-invalid-name), nothing outside touched", () => {
  const lib = tmp("ma-lib-");
  fakeSkill(lib, "src"); // a real resolvable source for EVERY id
  const evil = ["../../../x", ".", "..", "a/b", "a\\b", ""];

  for (const name of evil) {
    const cfg = tmp("ma-cfg-");
    // canaries the exploit would destroy: a sibling skill (`.` targets <cfg>/skills), a config-root file
    // (`..` targets <cfg>), both of which the buggy rmSync would recursively delete.
    mkdirSync(join(cfg, "skills", "keep"), { recursive: true });
    writeFileSync(join(cfg, "skills", "keep", "canary.txt"), "KEEP");
    writeFileSync(join(cfg, "canary-root.txt"), "ROOT");
    const { notes, onNote } = noteSink();

    const summary = materializeSkills({
      configDir: cfg,
      refs: { anthropic: [{ skill_id: name }], custom: [], invalid: [] },
      resolveAnthropic: () => join(lib, "src"), resolveCustom: undefined, onNote,
    });

    expect(summary.materialized).toEqual([]); // nothing written for a malformed name
    expect(notes.some((n) => n.reason === "skill-invalid-name" && (n.detail as any)?.directory === name)).toBe(true);
    // the exploit's targets survived — rmSync never escaped `<configDir>/skills/<safe-segment>`
    expect(readFileSync(join(cfg, "skills", "keep", "canary.txt"), "utf8")).toBe("KEEP");
    expect(readFileSync(join(cfg, "canary-root.txt"), "utf8")).toBe("ROOT");
  }
});

test("custom arm: a stored version whose `directory` is '..' is rejected by sanitize (skill-invalid-name)", () => {
  const cfg = tmp("ma-cfg-");
  writeFileSync(join(cfg, "canary-root.txt"), "ROOT");
  const { notes, onNote } = noteSink();

  const summary = materializeSkills({
    configDir: cfg,
    refs: { anthropic: [], custom: [{ skill_id: "x" }], invalid: [] },
    resolveAnthropic: () => undefined,
    // A pre-parser-fix stored record whose top-level `directory` is `..` — must be re-rejected on materialize.
    resolveCustom: () => ({ directory: "..", files: treeFiles({ "SKILL.md": "x" }) }),
    onNote,
  });

  expect(summary.materialized).toEqual([]);
  expect(notes.some((n) => n.reason === "skill-invalid-name" && (n.detail as any)?.directory === "..")).toBe(true);
  expect(existsSync(join(cfg, "canary-root.txt"))).toBe(true);
});

test("a normal single-segment skill_id still materializes after the sanitize gate", () => {
  const lib = tmp("ma-lib-");
  fakeSkill(lib, "xlsx", { body: "GOOD" });
  const cfg = tmp("ma-cfg-");
  const { notes, onNote } = noteSink();

  const summary = materializeSkills({
    configDir: cfg, refs: anthro("xlsx"),
    resolveAnthropic: (id) => resolveAnthropic(id, [lib]), resolveCustom: undefined, onNote,
  });

  expect(summary.materialized).toEqual(["xlsx"]);
  expect(readFileSync(join(cfg, "skills", "xlsx", "SKILL.md"), "utf8")).toContain("GOOD");
  expect(notes).toEqual([]);
});

// ─────────────────────────── never-throw contract (control chars + fs-failure isolation) ───────────────────────────
// materialize runs SYNCHRONOUSLY before session.start() (the double-spawn-guard region), so a raw throw from
// ONE bad skill would abort the ENTIRE pass (all sibling skills un-materialized) and bubble into the spawn
// caller. The contract is "never throws / every skip surfaces an onNote" — these oracles enforce it.

test("control-char / null-byte skill names are rejected (skill-invalid-name), no throw, sibling still materializes", () => {
  const lib = tmp("ma-lib-");
  fakeSkill(lib, "src"); // resolvable source for the bad names
  fakeSkill(lib, "good", { body: "SIBLING-OK" });
  const cfg = tmp("ma-cfg-");
  const { notes, onNote } = noteSink();

  // a null byte and a C0 control char both pass the old sanitize (no `/`,`\`, not `.`/`..`, non-empty)
  // but throw ERR_INVALID_ARG_VALUE inside mkdirSync/cpSync — must be caught as skill-invalid-name.
  const refs: ParsedSkillRefs = {
    anthropic: [{ skill_id: "foo\0bar" }, { skill_id: "ctrl\x01x" }, { skill_id: "good" }],
    custom: [], invalid: [],
  };

  let summary: any;
  expect(() => {
    summary = materializeSkills({
      configDir: cfg, refs,
      resolveAnthropic: (id) => (id === "good" ? join(lib, "good") : join(lib, "src")),
      resolveCustom: undefined, onNote,
    });
  }).not.toThrow(); // the whole pass must NOT bubble a throw

  expect(summary.materialized).toEqual(["good"]); // the valid sibling still landed
  expect(readFileSync(join(cfg, "skills", "good", "SKILL.md"), "utf8")).toContain("SIBLING-OK");
  const bad = notes.filter((n) => n.reason === "skill-invalid-name");
  expect(bad.map((n) => (n.detail as any)?.directory)).toEqual(["foo\0bar", "ctrl\x01x"]);
});

test("a residual fs throw inside writeOne → skill-write-failed note, pass continues (per-skill isolation)", () => {
  const lib = tmp("ma-lib-");
  fakeSkill(lib, "boom");
  fakeSkill(lib, "good", { body: "STILL-HERE" });
  const cfg = tmp("ma-cfg-");
  const { notes, onNote } = noteSink();

  // Force a residual fs throw for the skill: make `<cfg>/skills` a FILE, so mkdirSync(`<cfg>/skills/boom`)
  // (and the rmSync before it) throw ENOTDIR from inside writeOne — the try/catch must convert that into a
  // skill-write-failed note rather than letting it bubble out of materializeSkills.
  mkdirSync(cfg, { recursive: true });
  writeFileSync(join(cfg, "skills"), "i am a file, not a dir");

  const summary = materializeSkills({
    configDir: cfg, refs: anthro("boom"),
    resolveAnthropic: (id) => join(lib, id), resolveCustom: undefined, onNote,
  });

  expect(summary.materialized).toEqual([]); // boom failed to write
  const failed = notes.filter((n) => n.reason === "skill-write-failed");
  expect(failed.length).toBe(1);
  expect((failed[0].detail as any)?.directory).toBe("boom");
  expect(typeof (failed[0].detail as any)?.error).toBe("string"); // the error is surfaced, not swallowed
});

// ════════════════════════════ Task 2.3 — custom-ref materialization (store tree → fs) ════════════════════════════
// A custom ref's content lives in the skills STORE as a base64 file tree (NOT a source directory). The
// generalized writer resolves it to an in-memory tree and writes each `{relPath, base64→bytes}` through the
// SAME guards as the anthropic cpSync arm: sanitizeSkillDir(directory) + per-relPath-segment sanitize +
// pre-scan size-bound + collision(first-wins) + clear-before-write + never-throw try/catch → note. Every
// oracle is REAL (on-disk bytes / honest-defer notes), never a self-consistent encode↔decode.

// ─────────────────────────── makeCustomResolver — version resolution logic ───────────────────────────

test("makeCustomResolver: omitted/'latest' → newest; specific version-id → that version; unknown skill/version/null-latest → undefined", () => {
  // A structural SkillsLookup fake: skill "s" has latest "200"; versions "100"→v1, "200"→v2; "empty" has null latest.
  const v1 = treeFiles({ "SKILL.md": "v1" });
  const v2 = treeFiles({ "SKILL.md": "v2" });
  const lookup = {
    getSkill: (id: string) =>
      id === "s" ? { latest_version: "200" } : id === "empty" ? { latest_version: null } : undefined,
    getSkillVersion: (id: string, ver: string) => {
      if (id !== "s") return undefined;
      if (ver === "100") return { directory: "d", files: v1 };
      if (ver === "200") return { directory: "d", files: v2 };
      return undefined;
    },
  };
  const resolve = makeCustomResolver(lookup);

  expect(resolve("s")?.files[0]!.base64).toBe(b64("v2")); // omitted → latest (200)
  expect(resolve("s", "latest")?.files[0]!.base64).toBe(b64("v2")); // "latest" → latest
  expect(resolve("s", "100")?.files[0]!.base64).toBe(b64("v1")); // specific version-id → that exact version
  expect(resolve("s", "999")).toBeUndefined(); // unknown version-id
  expect(resolve("ghost")).toBeUndefined(); // unknown skill_id
  expect(resolve("empty")).toBeUndefined(); // skill exists but latest_version is null (no versions)
  expect(resolve("empty", "latest")).toBeUndefined();
});

test("makeCustomResolver over a REAL SkillsStore: two versions uploaded → 'latest' newest, explicit id → that tree", () => {
  const store = new Store(); // :memory:
  store.skills.putSkill({ type: "skill", id: "skill_1", display_title: "t", source: "custom", latest_version: null, created_at: "t0", updated_at: "t0" });
  store.skills.addSkillVersion("skill_1", { directory: "dir1", name: "n", description: "d", files: treeFiles({ "SKILL.md": "VER-ONE" }) });
  const v2 = store.skills.addSkillVersion("skill_1", { directory: "dir1", name: "n", description: "d", files: treeFiles({ "SKILL.md": "VER-TWO" }) });

  const resolve = makeCustomResolver(store.skills);
  const md = (r: ReturnType<typeof resolve>) => r?.files.find((f) => f.relPath === "SKILL.md")?.base64;

  expect(md(resolve("skill_1", "latest"))).toBe(b64("VER-TWO")); // latest tracks the newest version
  expect(md(resolve("skill_1", v2.version))).toBe(b64("VER-TWO")); // explicit newest version-id
  const older = store.skills.listSkillVersions("skill_1")[0]!.version;
  expect(md(resolve("skill_1", older))).toBe(b64("VER-ONE")); // explicit OLD version-id → the old tree
  expect(resolve("skill_1", "nope")).toBeUndefined();
  expect(resolve("skill_nope")).toBeUndefined();
});

// ─────────────────────────── happy path — store tree written with byte fidelity ───────────────────────────

test("custom ref → the stored version's WHOLE tree materializes at <configDir>/skills/<directory>/ with byte fidelity", () => {
  const cfg = tmp("ma-cfg-");
  const { notes, onNote } = noteSink();
  const files = treeFiles({
    "SKILL.md": "---\nname: notes\ndescription: d\n---\n# NOTES-BODY\n",
    "scripts/run.py": "print('CUSTOM-SCRIPT')\n",
    "assets/data.bin": "\x00\x01\x02BIN\xff", // binary/NUL bytes prove base64 round-trips, not text corruption
  });

  const summary = materializeSkills({
    configDir: cfg,
    refs: customRefs("skill_x", "latest"),
    resolveAnthropic: () => undefined,
    resolveCustom: () => ({ directory: "my-notes", files }),
    onNote,
  });

  const target = join(cfg, "skills", "my-notes");
  expect(readFileSync(join(target, "SKILL.md"), "utf8")).toContain("NOTES-BODY");
  expect(readFileSync(join(target, "scripts", "run.py"), "utf8")).toContain("CUSTOM-SCRIPT"); // nested supporting file
  expect(readFileSync(join(target, "assets", "data.bin"))).toEqual(Buffer.from("\x00\x01\x02BIN\xff")); // exact bytes
  expect(summary.materialized).toEqual(["my-notes"]);
  expect(notes).toEqual([]);
});

// ─────────────────────────── honest-defer — unknown skill/version, sibling anthropic still lands ───────────────────────────

test("custom ref that resolveCustom can't resolve (unknown skill/version) → skill-unresolved note + skip; a sibling anthropic still materializes", () => {
  const lib = tmp("ma-lib-");
  fakeSkill(lib, "pdf", { body: "PDF-OK" });
  const cfg = tmp("ma-cfg-");
  const { notes, onNote } = noteSink();

  const summary = materializeSkills({
    configDir: cfg,
    refs: parseSkillRefs([
      { type: "anthropic", skill_id: "pdf" },
      { type: "custom", skill_id: "ghost", version: "latest" },
    ]),
    resolveAnthropic: (id) => resolveAnthropic(id, [lib]),
    resolveCustom: () => undefined, // store lookup miss (unknown skill or version)
    onNote,
  });

  expect(existsSync(join(cfg, "skills", "pdf", "SKILL.md"))).toBe(true); // sibling anthropic landed
  expect(summary.materialized).toEqual(["pdf"]);
  const unresolved = notes.filter((n) => n.reason === "skill-unresolved");
  expect(unresolved.length).toBe(1);
  expect((unresolved[0].detail as any)?.ref?.skill_id).toBe("ghost"); // the custom ref surfaced, not swallowed
});

test("custom tree lacking a root SKILL.md → skill-unresolved note + skip (belt-and-suspenders vs a malformed stored record)", () => {
  const cfg = tmp("ma-cfg-");
  const { notes, onNote } = noteSink();

  const summary = materializeSkills({
    configDir: cfg,
    refs: customRefs("c"),
    resolveAnthropic: () => undefined,
    resolveCustom: () => ({ directory: "nomd", files: treeFiles({ "notes.txt": "no skill md here" }) }),
    onNote,
  });

  expect(existsSync(join(cfg, "skills", "nomd"))).toBe(false); // no faked dir
  expect(summary.materialized).toEqual([]);
  expect(notes.some((n) => n.reason === "skill-unresolved")).toBe(true);
});

// ─────────────────────────── SECURITY REGRESSION — traversal / control-char in a STORED relPath ───────────────────────────
// The upload parser now sanitizes, but a stored record could PREDATE the parser fix. The materialize side must
// NOT trust the store blindly: every nested relPath is re-checked (each segment) BEFORE any write, and the
// whole skill is skipped on a bad segment (no partial write, no throw, canaries outside the target survive).

test("SECURITY: a stored version with a traversal / control-char relPath is rejected (skill-invalid-name), nothing outside touched, no throw, no partial write", () => {
  for (const badRel of ["../escape.txt", "a/../../x", "scripts/foo\0.py", "ok/\x01ctrl", "/abs.txt"]) {
    const cfg = tmp("ma-cfg-");
    mkdirSync(join(cfg, "skills"), { recursive: true });
    writeFileSync(join(cfg, "canary-root.txt"), "ROOT");
    writeFileSync(join(cfg, "escape.txt"), "ESCAPE-CANARY"); // the `../escape.txt` exploit target
    const { notes, onNote } = noteSink();

    let summary: any;
    expect(() => {
      summary = materializeSkills({
        configDir: cfg,
        refs: customRefs("s"),
        resolveAnthropic: () => undefined,
        resolveCustom: () => ({ directory: "safe", files: treeFiles({ "SKILL.md": "ok", [badRel]: "PWN" }) }),
        onNote,
      });
    }).not.toThrow(); // a bad relPath must NEVER bubble a throw out of the pre-session.start() region

    expect(summary.materialized).toEqual([]); // whole skill skipped on a bad relPath
    expect(existsSync(join(cfg, "skills", "safe"))).toBe(false); // nothing partially written (validate-before-write)
    expect(notes.some((n) => n.reason === "skill-invalid-name")).toBe(true);
    // canaries survive — the write never escaped `<configDir>/skills/<safe>`
    expect(readFileSync(join(cfg, "escape.txt"), "utf8")).toBe("ESCAPE-CANARY");
    expect(readFileSync(join(cfg, "canary-root.txt"), "utf8")).toBe("ROOT");
  }
});

test("SECURITY: a bad relPath does NOT clobber a previously-materialized good tree (validate before clear-before-write)", () => {
  const cfg = tmp("ma-cfg-");
  const { onNote } = noteSink();
  // pass 1 — a clean tree lands
  materializeSkills({
    configDir: cfg, refs: customRefs("c"),
    resolveAnthropic: () => undefined,
    resolveCustom: () => ({ directory: "keep", files: treeFiles({ "SKILL.md": "GOOD-V1" }) }),
    onNote,
  });
  expect(readFileSync(join(cfg, "skills", "keep", "SKILL.md"), "utf8")).toBe("GOOD-V1");
  // pass 2 — same directory but a poisoned relPath → skipped; the existing good tree must be untouched.
  const summary = materializeSkills({
    configDir: cfg, refs: customRefs("c"),
    resolveAnthropic: () => undefined,
    resolveCustom: () => ({ directory: "keep", files: treeFiles({ "SKILL.md": "ok", "../evil": "PWN" }) }),
    onNote,
  });
  expect(summary.materialized).toEqual([]);
  expect(readFileSync(join(cfg, "skills", "keep", "SKILL.md"), "utf8")).toBe("GOOD-V1"); // NOT clobbered
});

// ─────────────────────────── size-bound + collision for the custom tree ───────────────────────────

test("custom pre-scan byte breach → skill-too-large note + skip (no partial write)", () => {
  const cfg = tmp("ma-cfg-");
  const { notes, onNote } = noteSink();

  const summary = materializeSkills({
    configDir: cfg,
    refs: customRefs("c"),
    resolveAnthropic: () => undefined,
    resolveCustom: () => ({ directory: "big", files: treeFiles({ "SKILL.md": "x".repeat(1000) }) }),
    onNote, maxBytes: 100, // 1000 decoded bytes > 100 → breach
  });

  expect(existsSync(join(cfg, "skills", "big"))).toBe(false);
  expect(summary.materialized).toEqual([]);
  expect(notes.some((n) => n.reason === "skill-too-large" && (n.detail as any)?.bytes > 100)).toBe(true);
});

test("custom pre-scan file-count breach → skill-too-large note + skip", () => {
  const cfg = tmp("ma-cfg-");
  const { notes, onNote } = noteSink();

  const summary = materializeSkills({
    configDir: cfg,
    refs: customRefs("c"),
    resolveAnthropic: () => undefined,
    resolveCustom: () => ({ directory: "many", files: treeFiles({ "SKILL.md": "a", "b.txt": "b", "c.txt": "c" }) }),
    onNote, maxFiles: 2, // 3 files > 2 → breach
  });

  expect(existsSync(join(cfg, "skills", "many"))).toBe(false);
  expect(summary.materialized).toEqual([]);
  expect(notes.some((n) => n.reason === "skill-too-large" && (n.detail as any)?.files === 3)).toBe(true);
});

test("collision: an anthropic skill and a custom skill resolving to the SAME <directory> → first-wins (anthropic first) + skill-collision note", () => {
  const lib = tmp("ma-lib-");
  fakeSkill(lib, "dup", { body: "ANTHROPIC-WON" });
  const cfg = tmp("ma-cfg-");
  const { notes, onNote } = noteSink();

  const summary = materializeSkills({
    configDir: cfg,
    refs: parseSkillRefs([
      { type: "anthropic", skill_id: "dup" },
      { type: "custom", skill_id: "c" },
    ]),
    resolveAnthropic: (id) => resolveAnthropic(id, [lib]),
    resolveCustom: () => ({ directory: "dup", files: treeFiles({ "SKILL.md": "CUSTOM-LOST" }) }),
    onNote,
  });

  expect(summary.materialized).toEqual(["dup"]); // materialized exactly once
  expect(readFileSync(join(cfg, "skills", "dup", "SKILL.md"), "utf8")).toContain("ANTHROPIC-WON"); // first-wins
  expect(notes.some((n) => n.reason === "skill-collision" && (n.detail as any)?.directory === "dup")).toBe(true);
});

// ─────────────────────────── clear-before-write (custom) — idempotent re-materialization (SK2-style) ───────────────────────────

test("clear-before-write (custom): re-materializing a SHRUNK custom tree leaves NO stale files (mirrors SK2 reawaken for custom)", () => {
  const cfg = tmp("ma-cfg-");
  const { onNote } = noteSink();
  const pass = (files: { relPath: string; base64: string }[]) =>
    materializeSkills({
      configDir: cfg, refs: customRefs("c"),
      resolveAnthropic: () => undefined,
      resolveCustom: () => ({ directory: "cust", files }),
      onNote,
    });

  pass(treeFiles({ "SKILL.md": "v1", "extra/stale.txt": "STALE" }));
  expect(existsSync(join(cfg, "skills", "cust", "extra", "stale.txt"))).toBe(true);

  // shrink then re-materialize (mirrors reawaken re-running materialize over a present dir)
  pass(treeFiles({ "SKILL.md": "v2" }));
  expect(existsSync(join(cfg, "skills", "cust", "extra", "stale.txt"))).toBe(false); // stale gone (rm-before-write)
  expect(readFileSync(join(cfg, "skills", "cust", "SKILL.md"), "utf8")).toBe("v2"); // fresh tree present
});


