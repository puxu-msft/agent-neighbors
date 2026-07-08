import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../core/store";
import { parseSkillUpload, type SkillObj, type UploadFile } from "../core/skills-store";
import { ApiError } from "../core/errors";

// Task 2.1 — the Skills-API persistence surface (`store.skills`) + the pure multipart-upload parser.
// Oracles are REAL: the store round-trip asserts persisted fields + the stored file tree survives a restart
// (not a self-consistent encode↔decode); the parser asserts EXTRACTED name/description/directory + the
// loud 400 rejections of every malformed upload. `:memory:` for the store default, a temp dataDir for the
// durable round-trip.

const mkSkill = (id: string, over: Partial<SkillObj> = {}): SkillObj => ({
  type: "skill",
  id,
  display_title: "My Skill",
  source: "custom",
  latest_version: null,
  created_at: "t0",
  updated_at: "t0",
  ...over,
});

const b64 = (s: string) => Buffer.from(s).toString("base64");

// ─────────────────────────── SkillsStore round-trip (:memory:) ───────────────────────────

test("putSkill/getSkill round-trips; getSkill(missing) is undefined", () => {
  const s = new Store();
  s.skills.putSkill(mkSkill("skill_1"));
  expect(s.skills.getSkill("skill_1")?.display_title).toBe("My Skill");
  expect(s.skills.getSkill("skill_1")?.source).toBe("custom");
  expect(s.skills.getSkill("skill_1")?.latest_version).toBeNull();
  expect(s.skills.getSkill("missing")).toBeUndefined();
});

test("addSkillVersion mints a version, records the tree, and advances latest_version", () => {
  const s = new Store();
  s.skills.putSkill(mkSkill("skill_1"));

  const v1 = s.skills.addSkillVersion("skill_1", {
    directory: "myskill",
    name: "myskill",
    description: "first",
    files: [{ relPath: "SKILL.md", base64: b64("# v1") }],
  });
  expect(v1.type).toBe("skill_version");
  expect(v1.skill_id).toBe("skill_1");
  expect(v1.id).toBe(`skv_${v1.version}`); // default id derives from the minted version
  expect(s.skills.getSkill("skill_1")?.latest_version).toBe(v1.version); // latest advances to v1
  expect(s.skills.getSkillVersion("skill_1", v1.version)?.name).toBe("myskill");
  expect(s.skills.getSkillVersion("skill_1", v1.version)?.description).toBe("first");

  const v2 = s.skills.addSkillVersion("skill_1", {
    directory: "myskill",
    name: "myskill",
    description: "second",
    files: [{ relPath: "SKILL.md", base64: b64("# v2") }],
  });
  expect(BigInt(v2.version) > BigInt(v1.version)).toBe(true); // monotonic, strictly increasing
  expect(v2.version).not.toBe(v1.version);
  expect(s.skills.getSkill("skill_1")?.latest_version).toBe(v2.version); // latest advances to v2
  expect(s.skills.listSkillVersions("skill_1").map((v) => v.version)).toEqual([v1.version, v2.version]); // newest last
});

test("addSkillVersion on an unknown skill throws a loud ApiError(404)", () => {
  const s = new Store();
  let caught: unknown;
  try {
    s.skills.addSkillVersion("nope", { directory: "d", name: "n", description: "", files: [] });
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(ApiError);
  expect((caught as ApiError).status).toBe(404);
});

test("deleteSkillVersion recomputes latest_version when the newest is removed", () => {
  const s = new Store();
  s.skills.putSkill(mkSkill("skill_1"));
  const v1 = s.skills.addSkillVersion("skill_1", { directory: "d", name: "n", description: "", files: [] });
  const v2 = s.skills.addSkillVersion("skill_1", { directory: "d", name: "n", description: "", files: [] });
  expect(s.skills.getSkill("skill_1")?.latest_version).toBe(v2.version);

  expect(s.skills.deleteSkillVersion("skill_1", v2.version)).toBe(true);
  expect(s.skills.getSkillVersion("skill_1", v2.version)).toBeUndefined();
  expect(s.skills.getSkill("skill_1")?.latest_version).toBe(v1.version); // fell back to the now-newest

  // deleting a non-latest version leaves latest_version alone
  const v3 = s.skills.addSkillVersion("skill_1", { directory: "d", name: "n", description: "", files: [] });
  expect(s.skills.deleteSkillVersion("skill_1", v1.version)).toBe(true);
  expect(s.skills.getSkill("skill_1")?.latest_version).toBe(v3.version);
  expect(s.skills.deleteSkillVersion("skill_1", "no-such-version")).toBe(false);
});

test("deleteSkill cascades its versions", () => {
  const s = new Store();
  s.skills.putSkill(mkSkill("skill_1"));
  s.skills.addSkillVersion("skill_1", { directory: "d", name: "n", description: "", files: [] });
  expect(s.skills.deleteSkill("skill_1")).toBe(true);
  expect(s.skills.getSkill("skill_1")).toBeUndefined();
  expect(s.skills.listSkillVersions("skill_1")).toEqual([]); // versions gone with the skill
  expect(s.skills.deleteSkill("skill_1")).toBe(false); // idempotent — already gone
});

test("listSkills paginates by the id cursor in insertion order", () => {
  const s = new Store();
  s.skills.putSkill(mkSkill("skill_a"));
  s.skills.putSkill(mkSkill("skill_b"));
  s.skills.putSkill(mkSkill("skill_c"));
  expect(s.skills.listSkills({ limit: 10 }).map((x) => x.id)).toEqual(["skill_a", "skill_b", "skill_c"]);
  expect(s.skills.listSkills({ limit: 2, afterId: "skill_b" }).map((x) => x.id)).toEqual(["skill_c"]);
});

// ─────────────────────────── durable round-trip (real dataDir) ───────────────────────────

test("skills + versions (with the file tree) persist across a fresh Store over the same dataDir", () => {
  const dir = mkdtempSync(join(tmpdir(), "ma-skills-"));
  const a = new Store(dir);
  a.skills.putSkill(mkSkill("skill_p", { display_title: "Doc Writer" }));
  const v = a.skills.addSkillVersion("skill_p", {
    directory: "docwriter",
    name: "docwriter",
    description: "writes docs",
    files: [
      { relPath: "SKILL.md", base64: b64("# Doc Writer") },
      { relPath: "scripts/x.py", base64: b64("print('materialize me')") },
    ],
  });

  const b = new Store(dir); // restart
  const rs = b.skills.getSkill("skill_p");
  expect(rs?.display_title).toBe("Doc Writer");
  expect(rs?.latest_version).toBe(v.version);

  const rv = b.skills.getSkillVersion("skill_p", v.version);
  expect(rv?.directory).toBe("docwriter");
  expect(rv?.name).toBe("docwriter");
  expect(rv?.files.map((f) => f.relPath).sort()).toEqual(["SKILL.md", "scripts/x.py"]);
  // the WHOLE tree survives verbatim (Task 2.3 materializes exactly these bytes)
  const py = rv?.files.find((f) => f.relPath === "scripts/x.py")!;
  expect(Buffer.from(py.base64, "base64").toString()).toBe("print('materialize me')");

  // version-id minting stays monotonic across the restart (a new version out-ranks the reloaded one)
  const v2 = b.skills.addSkillVersion("skill_p", { directory: "docwriter", name: "docwriter", description: "v2", files: [] });
  expect(BigInt(v2.version) > BigInt(v.version)).toBe(true);
  expect(b.skills.getSkill("skill_p")?.latest_version).toBe(v2.version);
});

// ─────────────────────────── parseSkillUpload — extraction ───────────────────────────

test("parseSkillUpload extracts name/description/directory and records the tree (relPaths within the dir)", () => {
  const files: UploadFile[] = [
    { path: "myskill/SKILL.md", content: "---\nname: myskill\ndescription: A test skill\n---\n# Body\n" },
    { path: "myskill/scripts/x.py", content: "print('x')" },
  ];
  const p = parseSkillUpload(files);
  expect(p.directory).toBe("myskill");
  expect(p.name).toBe("myskill");
  expect(p.description).toBe("A test skill");
  expect(p.files.map((f) => f.relPath).sort()).toEqual(["SKILL.md", "scripts/x.py"]);
  expect(Buffer.from(p.files.find((f) => f.relPath === "scripts/x.py")!.base64, "base64").toString()).toBe("print('x')");
});

test("parseSkillUpload unquotes YAML scalar values and tolerates CRLF frontmatter", () => {
  const files: UploadFile[] = [
    { path: "toolkit/SKILL.md", content: '---\r\nname: "toolkit"\r\ndescription: \'Does things: safely\'\r\n---\r\nbody' },
  ];
  const p = parseSkillUpload(files);
  expect(p.name).toBe("toolkit"); // double-quotes stripped
  expect(p.description).toBe("Does things: safely"); // single-quotes stripped, inner colon preserved
});

// binary bytes (not valid UTF-8) round-trip through base64 storage unharmed
test("parseSkillUpload preserves raw binary bytes of supporting files", () => {
  const raw = new Uint8Array([0x00, 0xff, 0x10, 0x80, 0x7f]);
  const files: UploadFile[] = [
    { path: "bin/SKILL.md", content: "---\nname: bin\n---" },
    { path: "bin/asset.dat", content: raw },
  ];
  const p = parseSkillUpload(files);
  const asset = p.files.find((f) => f.relPath === "asset.dat")!;
  expect([...Buffer.from(asset.base64, "base64")]).toEqual([...raw]);
});

// ─────────────────────────── parseSkillUpload — rejections (all 400 ApiError) ───────────────────────────

function expect400(fn: () => unknown) {
  let caught: unknown;
  try { fn(); } catch (e) { caught = e; }
  expect(caught).toBeInstanceOf(ApiError);
  expect((caught as ApiError).status).toBe(400);
  expect((caught as ApiError).type).toBe("invalid_request_error");
}

test("parseSkillUpload rejects an empty upload", () => {
  expect400(() => parseSkillUpload([]));
});

test("parseSkillUpload rejects a tree with no SKILL.md at the directory root", () => {
  // a SKILL.md exists but nested one level deeper → not at the top-level dir root
  expect400(() => parseSkillUpload([{ path: "myskill/docs/SKILL.md", content: "---\nname: x\n---" }]));
});

test("parseSkillUpload rejects multiple top-level directories", () => {
  expect400(() => parseSkillUpload([
    { path: "a/SKILL.md", content: "---\nname: a\n---" },
    { path: "b/extra.txt", content: "stray" },
  ]));
});

test("parseSkillUpload rejects a bare root file (not inside a top-level directory)", () => {
  expect400(() => parseSkillUpload([{ path: "SKILL.md", content: "---\nname: x\n---" }]));
});

test("parseSkillUpload rejects a SKILL.md whose frontmatter is missing `name`", () => {
  expect400(() => parseSkillUpload([{ path: "myskill/SKILL.md", content: "---\ndescription: no name here\n---" }]));
});

test("parseSkillUpload rejects a SKILL.md with no YAML frontmatter block at all", () => {
  expect400(() => parseSkillUpload([{ path: "myskill/SKILL.md", content: "# just a heading, no frontmatter" }]));
});

test("parseSkillUpload rejects path traversal segments", () => {
  expect400(() => parseSkillUpload([
    { path: "myskill/SKILL.md", content: "---\nname: x\n---" },
    { path: "myskill/../evil.sh", content: "rm -rf" },
  ]));
});

test("parseSkillUpload rejects NUL/control chars in a NESTED segment (loud at parse, not throw-at-materialize)", () => {
  // A nested segment carrying a NUL byte passes the traversal checks but detonates ERR_INVALID_ARG_VALUE
  // deep inside writeFile/join when Task 2.3 materializes — inside the synchronous pre-session.start() spawn
  // region (the throw-in-double-spawn-guard vector). parseSkillUpload must reject it LOUDLY here.
  expect400(() => parseSkillUpload([
    { path: "myskill/SKILL.md", content: "---\nname: x\n---" },
    { path: "myskill/scripts/foo\0.py", content: "print(1)" },
  ]));
  // a \x01 control char in a nested segment is rejected the same way
  expect400(() => parseSkillUpload([
    { path: "myskill/SKILL.md", content: "---\nname: x\n---" },
    { path: "myskill/scripts/ba\x01r.py", content: "print(1)" },
  ]));
  // a normal nested segment is still accepted
  const p = parseSkillUpload([
    { path: "myskill/SKILL.md", content: "---\nname: x\n---" },
    { path: "myskill/scripts/x.py", content: "print(1)" },
  ]);
  expect(p.files.map((f) => f.relPath).sort()).toEqual(["SKILL.md", "scripts/x.py"]);
});
