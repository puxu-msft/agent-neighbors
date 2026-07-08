import { test, expect, beforeAll, afterAll } from "bun:test";
import { unzipSync, strFromU8 } from "fflate";
import Anthropic, { toFile } from "@anthropic-ai/sdk";
import { buildServer } from "../routes/server";

// Task 2.2 — the `/v1/skills` CRUD + versions routes (SDK `skills-2025-10-02` wire).
//
// The KEYSTONE oracle (SK4) is the REAL `@anthropic-ai/sdk` `beta.skills` client pointed at a live
// buildServer instance over loopback: it drives create → retrieve → add-version → retrieve-version →
// list → download → delete and DESERIALIZES each response through the SDK's OWN parser. Asserting on the
// SDK-parsed fields (`skill.latest_version`, `version.version`/`directory`/`name`) is a TRUE independent
// oracle — a wrong field name or a shape drift surfaces as an `undefined` the assertions catch, NOT a
// self-consistent hand-rolled encode↔decode. The ZIP download is verified by `fflate.unzipSync` back to the
// stored tree; 404s (unknown skill/version) and the 400s from `parseSkillUpload` are exercised through the
// same client + raw fetch.

const SKILL_MD_V1 = `---
name: myskill
description: A test skill for the SK4 oracle
---
# My Skill

Do the thing.
`;
const SKILL_MD_V2 = `---
name: myskill
description: A test skill, second revision
---
# My Skill v2
`;
const RUN_SH = "#!/bin/sh\necho hello\n";

// Build the SDK-blessed Uploadable list. stripFilenames is false for skills create/version create, so the
// in-tree path (`myskill/SKILL.md`, `myskill/scripts/run.sh`) is preserved as the multipart filename — the
// route re-derives `directory`/relPaths from exactly those names.
async function filesV1() {
  return [
    await toFile(Buffer.from(SKILL_MD_V1), "myskill/SKILL.md"),
    await toFile(Buffer.from(RUN_SH), "myskill/scripts/run.sh"),
  ];
}
async function filesV2() {
  return [await toFile(Buffer.from(SKILL_MD_V2), "myskill/SKILL.md")];
}

function client(base: string): Anthropic {
  return new Anthropic({ apiKey: "sk-dummy", baseURL: base, maxRetries: 0 });
}

// One shared loopback server for the whole file. A single Bun.serve avoids the global-fetch keep-alive pool
// re-dispatching onto a stopped-and-recreated port (which surfaces as spurious ConnectionRefused across
// tests); each test mints fresh skill ids so there is no cross-test state coupling.
let server: ReturnType<typeof Bun.serve>;
let base: string;
let c: Anthropic;
beforeAll(() => {
  const app = buildServer({ claudeArgv: [], salt: "skillsapi" });
  server = Bun.serve({ port: 0, fetch: app.fetch });
  base = `http://localhost:${server.port}`;
  c = client(base);
});
afterAll(() => server.stop(true));

// The SDK client returns an APIPromise (a Promise subclass); await + explicit try/catch is more robust here
// than `expect(promise).rejects` (which can observe the lazy APIPromise before its request settles). Returns
// the SDK error so the caller can assert its `.status`.
async function expectReject(p: Promise<unknown>): Promise<any> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected the SDK call to reject, but it resolved");
}

// ─────────────────────────── SK4: real SDK client as the oracle ───────────────────────────

test("SK4 — the real @anthropic-ai/sdk beta.skills client round-trips create→get→version→list→download→delete", async () => {
  // create → SkillCreateResponse (content-free skill metadata, latest_version minted to version 1)
  const skill = await c.beta.skills.create({ files: await filesV1(), display_title: "My Skill" });
  expect(skill.type).toBe("skill");
  expect(skill.source).toBe("custom");
  expect(skill.id).toBeTruthy();
  expect(skill.display_title).toBe("My Skill");
  expect(skill.latest_version).toBeTruthy(); // KEY: a version was minted and tracked
  const v1 = skill.latest_version!;

  // retrieve the skill → same id, same latest_version (SDK-parsed)
  const got = await c.beta.skills.retrieve(skill.id);
  expect(got.id).toBe(skill.id);
  expect(got.latest_version).toBe(v1);

  // add a second version → latest_version advances; name/description EXTRACTED from the uploaded SKILL.md
  const ver2 = await c.beta.skills.versions.create(skill.id, { files: await filesV2() });
  expect(ver2.type).toBe("skill_version");
  expect(ver2.skill_id).toBe(skill.id);
  expect(ver2.directory).toBe("myskill"); // extracted top-level dir
  expect(ver2.name).toBe("myskill"); // extracted from frontmatter
  expect(ver2.description).toBe("A test skill, second revision");
  expect(ver2.version).not.toBe(v1);

  const got2 = await c.beta.skills.retrieve(skill.id);
  expect(got2.latest_version).toBe(ver2.version); // latest advanced to v2

  // retrieve a specific version
  const vget = await c.beta.skills.versions.retrieve(v1, { skill_id: skill.id });
  expect(vget.version).toBe(v1);
  expect(vget.directory).toBe("myskill");
  expect(vget.description).toBe("A test skill for the SK4 oracle");

  // list versions → both present
  const versions: string[] = [];
  for await (const v of c.beta.skills.versions.list(skill.id)) versions.push(v.version);
  expect(versions.sort()).toEqual([v1, ver2.version].sort());

  // list skills → our skill present
  const skills: string[] = [];
  for await (const s of c.beta.skills.list()) skills.push(s.id);
  expect(skills).toContain(skill.id);

  // download v1 → a ZIP that unzips back to the stored tree (directory prefix re-applied)
  const dl = await c.beta.skills.versions.download(v1, { skill_id: skill.id });
  const zipBytes = new Uint8Array(await dl.arrayBuffer());
  const unzipped = unzipSync(zipBytes);
  expect(Object.keys(unzipped).sort()).toEqual(["myskill/SKILL.md", "myskill/scripts/run.sh"]);
  expect(strFromU8(unzipped["myskill/SKILL.md"]!)).toBe(SKILL_MD_V1);
  expect(strFromU8(unzipped["myskill/scripts/run.sh"]!)).toBe(RUN_SH);

  // delete version → then delete skill
  const delVer = await c.beta.skills.versions.delete(ver2.version, { skill_id: skill.id });
  expect(delVer.type).toBe("skill_version_deleted");
  const delSkill = await c.beta.skills.delete(skill.id);
  expect(delSkill.type).toBe("skill_deleted");
  // retrieve after delete → 404
  const err = await expectReject(c.beta.skills.retrieve(skill.id));
  expect(err.status).toBe(404);
});

// ─────────────────────────── 404s (unknown skill / version) ───────────────────────────

test("GET unknown skill / version 404s through the SDK client", async () => {
  expect((await expectReject(c.beta.skills.retrieve("skill_nope"))).status).toBe(404);
  expect((await expectReject(c.beta.skills.versions.retrieve("v_nope", { skill_id: "skill_nope" }))).status).toBe(404);
  // a version create against an unknown skill → 404 (addSkillVersion throws ApiError 404 → ERR)
  expect((await expectReject(c.beta.skills.versions.create("skill_nope", { files: await filesV1() }))).status).toBe(404);
});

// ─────────────────────────── 400s from parseSkillUpload flowing through the route ───────────────────────────

async function rawUpload(files: { path: string; body: string }[]): Promise<Response> {
  const form = new FormData();
  for (const f of files) form.append("files[]", new File([f.body], f.path));
  return fetch(`${base}/v1/skills`, { method: "POST", body: form });
}

test("malformed uploads 400 with the ApiError envelope (never swallowed)", async () => {
  // no top-level directory (a bare root SKILL.md)
  let r = await rawUpload([{ path: "SKILL.md", body: SKILL_MD_V1 }]);
  expect(r.status).toBe(400);
  const body = (await r.json()) as { type: string; error: { type: string } };
  expect(body.type).toBe("error");
  expect(body.error.type).toBe("invalid_request_error");

  // missing SKILL.md at the directory root
  r = await rawUpload([{ path: "myskill/notes.txt", body: "x" }]);
  expect(r.status).toBe(400);

  // multiple top-level directories
  r = await rawUpload([
    { path: "a/SKILL.md", body: SKILL_MD_V1 },
    { path: "b/SKILL.md", body: SKILL_MD_V1 },
  ]);
  expect(r.status).toBe(400);

  // frontmatter missing `name`
  r = await rawUpload([{ path: "myskill/SKILL.md", body: "# no frontmatter\n" }]);
  expect(r.status).toBe(400);

  // no files at all
  r = await fetch(`${base}/v1/skills`, { method: "POST", body: new FormData() });
  expect(r.status).toBe(400);
});

// ─────────────────────── skills-specific body cap + malformed-multipart 400 ───────────────────────

test("a >1 MiB skill upload succeeds (skills-specific body cap, not the 1 MiB /v1 default)", async () => {
  // A 1.5 MiB binary asset would 413 under the 1 MiB /v1 default; the skills cap (25 MiB) admits it.
  const big = new Uint8Array(1_500_000);
  for (let i = 0; i < big.length; i++) big[i] = i & 0xff;
  const skill = await c.beta.skills.create({
    files: [
      await toFile(Buffer.from(SKILL_MD_V1), "bigskill/SKILL.md"),
      await toFile(Buffer.from(big), "bigskill/assets/blob.bin"),
    ],
  });
  expect(skill.latest_version).toBeTruthy();
  // and the big asset round-trips through the ZIP download unchanged
  const dl = await c.beta.skills.versions.download(skill.latest_version!, { skill_id: skill.id });
  const unzipped = unzipSync(new Uint8Array(await dl.arrayBuffer()));
  expect(unzipped["bigskill/assets/blob.bin"]!.length).toBe(big.length);
});

test("a malformed multipart body → 400 (ApiError), not a 500", async () => {
  const r = await fetch(`${base}/v1/skills`, {
    method: "POST",
    headers: { "content-type": "multipart/form-data; boundary=----bad" },
    body: "this is not a valid multipart body\r\n",
  });
  expect(r.status).toBe(400);
  const body = (await r.json()) as { type: string; error: { type: string } };
  expect(body.type).toBe("error");
  expect(body.error.type).toBe("invalid_request_error");
});
