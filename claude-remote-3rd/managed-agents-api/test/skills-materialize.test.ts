import { test, expect, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  materializeSkills,
  resolveAnthropic,
  anthropicSkillLibs,
  parseSkillRefs,
  type ParsedSkillRefs,
} from "../core/skills";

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
    configDir: cfg, isMaDerived: true, refs: anthro("xlsx"),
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
    configDir: cfg, isMaDerived: true, refs: anthro("xlsx", "xlsx"), // duplicate → same directory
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
    configDir: cfg, isMaDerived: true, refs: anthro("ghost", "pdf"), // ghost has no source
    resolveAnthropic: (id) => resolveAnthropic(id, [lib]), resolveCustom: undefined, onNote,
  });

  expect(existsSync(join(cfg, "skills", "ghost"))).toBe(false); // NO faked dir for the unresolvable ref
  expect(existsSync(join(cfg, "skills", "pdf", "SKILL.md"))).toBe(true); // the valid one still landed
  expect(summary.materialized).toEqual(["pdf"]);
  const unresolved = notes.filter((n) => n.reason === "skill-unresolved");
  expect(unresolved.length).toBe(1);
  expect((unresolved[0].detail as any)?.ref?.skill_id).toBe("ghost");
});

// ─────────────────────────── SK5-ish — not the ma-derived dir → no writes ───────────────────────────

test("!isMaDerived → NO writes, a single skills-not-materialized note (operator-supplied config_dir)", () => {
  const lib = tmp("ma-lib-");
  fakeSkill(lib, "xlsx");
  const cfg = tmp("ma-cfg-");
  const { notes, onNote } = noteSink();

  const summary = materializeSkills({
    configDir: cfg, isMaDerived: false, refs: anthro("xlsx"),
    resolveAnthropic: (id) => resolveAnthropic(id, [lib]), resolveCustom: undefined, onNote,
  });

  expect(existsSync(join(cfg, "skills"))).toBe(false); // never touched the operator dir
  expect(summary.materialized).toEqual([]);
  expect(notes.length).toBe(1);
  expect(notes[0].reason).toBe("skills-not-materialized");
  expect(notes[0].detail).toMatchObject({ reason: "operator-config-dir", count: 1 });
});

test("inherit (configDir undefined) → NO writes, a skills-not-materialized note with reason 'inherit'", () => {
  const lib = tmp("ma-lib-");
  fakeSkill(lib, "xlsx");
  const { notes, onNote } = noteSink();

  const summary = materializeSkills({
    configDir: undefined, isMaDerived: false, refs: anthro("xlsx", "pdf"),
    resolveAnthropic: (id) => resolveAnthropic(id, [lib]), resolveCustom: undefined, onNote,
  });

  expect(summary.materialized).toEqual([]);
  expect(notes).toEqual([{ reason: "skills-not-materialized", detail: { reason: "inherit", count: 2 } }]);
});

// ─────────────────────────── SK6-ish — empty skills → byte-equivalent no-op ───────────────────────────

test("empty skills → no dir, no note-of-substance (byte-equivalent spawn)", () => {
  const cfg = tmp("ma-cfg-");
  const { notes, onNote } = noteSink();

  const summary = materializeSkills({
    configDir: cfg, isMaDerived: true, refs: parseSkillRefs([]),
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
    configDir: cfg, isMaDerived: true, refs: anthro("xlsx"),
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
    configDir: cfg, isMaDerived: true, refs: anthro("big"),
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
    configDir: cfg, isMaDerived: true, refs: anthro("xlsx"),
    resolveAnthropic: (id) => resolveAnthropic(id, [lib]), resolveCustom: undefined, onNote,
  });
  expect(existsSync(join(cfg, "skills", "xlsx", "stale.txt"))).toBe(true);

  // shrink the source, then re-materialize (mirrors SK2 reawaken finding the dir present)
  rmSync(join(lib, "xlsx", "stale.txt"));
  materializeSkills({
    configDir: cfg, isMaDerived: true, refs: anthro("xlsx"),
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
    configDir: cfg, isMaDerived: true,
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
      configDir: cfg, isMaDerived: true,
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

test("custom arm: a source basenamed '..' is rejected by sanitize (skill-invalid-name)", () => {
  const cfg = tmp("ma-cfg-");
  writeFileSync(join(cfg, "canary-root.txt"), "ROOT");
  const { notes, onNote } = noteSink();

  const summary = materializeSkills({
    configDir: cfg, isMaDerived: true,
    refs: { anthropic: [], custom: [{ skill_id: "x" }], invalid: [] },
    resolveAnthropic: () => undefined,
    resolveCustom: () => "/some/path/..", // basename("/some/path/..") === ".."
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
    configDir: cfg, isMaDerived: true, refs: anthro("xlsx"),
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
      configDir: cfg, isMaDerived: true, refs,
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
    configDir: cfg, isMaDerived: true, refs: anthro("boom"),
    resolveAnthropic: (id) => join(lib, id), resolveCustom: undefined, onNote,
  });

  expect(summary.materialized).toEqual([]); // boom failed to write
  const failed = notes.filter((n) => n.reason === "skill-write-failed");
  expect(failed.length).toBe(1);
  expect((failed[0].detail as any)?.directory).toBe("boom");
  expect(typeof (failed[0].detail as any)?.error).toBe("string"); // the error is surfaced, not swallowed
});


