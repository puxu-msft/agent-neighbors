// extract-ma-docs.mjs — recover the embedded Managed Agents docs from the claude binary's bundle.
//
// Anthropic ships its `/claude-api` skill docs as plain markdown inside JS string/template-literal
// vars in the binary's bundle. This walks those vars and writes each "# Managed Agents — …" doc to
// an `MA-<slug>.md` file. Faithful within a run; lossy at run boundaries (some docs need both the
// `"`-quoted and the backtick-quoted passes — we run both and dedupe).
//
// Input is the local-only binary extraction (proprietary Anthropic material, git-ignored):
//   refs/claude-code-2.1.92/bundle.js   (see refs/claude-code-2.1.92/README.md for how it's made)
// NOTE: the dir name "2.1.92" is a stale binary filename; the actual content is Claude Code 2.1.175.
// Output goes next to it (also git-ignored). This script is committed; its inputs/outputs are not.
//
// Usage:
//   node extract-ma-docs.mjs [bundle.js path] [output dir]
// Defaults resolve the refs tree relative to this repo.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..", ".."); // exp/managed-agents/reverse-engineering -> repo root
const BUNDLE = process.argv[2] ?? path.join(repoRoot, "refs/claude-code-2.1.92/bundle.js");
const OUTDIR = process.argv[3] ?? path.join(repoRoot, "refs/claude-code-2.1.92/managed-agents-docs");

const src = fs.readFileSync(BUNDLE, "utf8");

function decode(buf) {
  // JSON.parse can't handle \xNN; pre-convert to \u00NN, then fall back to manual unescaping.
  const s = buf.replace(/\\x([0-9A-Fa-f]{2})/g, (_, h) => "\\u00" + h);
  try {
    return JSON.parse('"' + s.replace(/\n/g, "\\n") + '"');
  } catch {
    return buf
      .replace(/\\u([0-9A-Fa-f]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
      .replace(/\\x([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
      .replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\`/g, "`")
      .replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
}

function walk(open) {
  const out = [];
  const re = new RegExp("var ([A-Za-z0-9_$]+)=" + (open === "`" ? "`" : '"'), "g");
  let m;
  while ((m = re.exec(src))) {
    const start = re.lastIndex;
    if (src[start] !== "#") continue; // markdown docs begin with '#'
    let i = start, buf = "";
    while (i < src.length) {
      const c = src[i];
      if (c === "\\") { buf += src[i] + src[i + 1]; i += 2; continue; }
      if (c === open) break;
      buf += c; i++;
    }
    if (i >= src.length) continue;
    const text = decode(buf);
    if (text.length < 200) continue;
    out.push({ id: m[1], len: text.length, first: text.split("\n")[0].slice(0, 80), text });
  }
  return out;
}

const seen = new Set(), uniq = [];
for (const d of [...walk('"'), ...walk("`")]) {
  if (seen.has(d.text)) continue;
  seen.add(d.text);
  uniq.push(d);
}

fs.mkdirSync(OUTDIR, { recursive: true });
const ma = uniq.filter((d) => /Managed Agents/.test(d.first));
console.log(`Managed Agents docs found: ${ma.length} -> ${OUTDIR}`);
for (const d of ma) {
  const slug =
    d.first.replace(/^#+\s*/, "").replace(/Managed Agents.*?[—-]\s*/, "")
      .replace(/[^A-Za-z0-9]+/g, "-").toLowerCase().replace(/^-|-$/g, "").slice(0, 50) || d.id;
  fs.writeFileSync(path.join(OUTDIR, `MA-${slug}.md`), d.text);
  console.log(`${d.id}\t${d.len}\t${d.first}`);
}
