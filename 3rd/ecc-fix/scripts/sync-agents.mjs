#!/usr/bin/env node
// sync-agents.mjs — Robustly sync ecc-fix's agents from the upstream `ecc` plugin.
//
// 为什么存在 / Why this exists:
//   上游 `ecc` 插件的 plugin.json 只声明了 skills/commands，没有列出 agents，
//   导致它自带的 64 个 agent 不会被 Claude Code 加载。ecc-fix 通过「显式枚举每个
//   agent 文件」来补救。本脚本让这种补救可以随上游更新而健壮地重新同步。
//
//   The upstream `ecc` plugin ships 64 agents but never declares them in its
//   plugin.json, so Claude Code never loads them. `ecc-fix` re-exposes them by
//   enumerating each agent file explicitly. This script keeps that mirror in
//   sync with upstream as the upstream evolves.
//
// 做什么 / What it does:
//   1. Locate the upstream ecc agents directory (latest cached version, or --from).
//   2. Mirror agents/*.md into this plugin (add new, update changed, prune removed).
//   3. Normalize each agent's `tools:` frontmatter from YAML flow-array form
//      (`tools: [Read, Grep]`) to the canonical comma-separated string form
//      (`tools: Read, Grep`) that Claude Code's reference agents use.
//   4. Regenerate `.claude-plugin/plugin.json` so `agents` lists every file
//      explicitly (the validator rejects directory paths for `agents`).
//   5. Validate the manifest with `claude plugin validate`.
//   6. Optionally `claude plugin install --force` to refresh the install cache.
//
// 用法 / Usage:
//   node scripts/sync-agents.mjs [options]
//
// Options:
//   --from <dir>     Upstream agents dir (default: newest ~/.claude/plugins/cache/ecc/ecc/*/agents)
//   --no-normalize   Keep `tools:` exactly as upstream wrote it (skip array→string)
//   --no-delete      Do not remove local agents that disappeared upstream
//   --reinstall      Run `claude plugin install --force ecc-fix@<marketplace>` after sync
//   --marketplace <name>  Marketplace name for --reinstall (default: my-marketplace)
//   --dry-run        Print what would change, write nothing
//   --help           Show this help

import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const AGENTS_DIR = path.join(PLUGIN_ROOT, 'agents');
const MANIFEST = path.join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json');

// ---- arg parsing -----------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    from: null,
    normalize: true,
    del: true,
    reinstall: false,
    marketplace: 'my-marketplace',
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--help': case '-h': opts.help = true; break;
      case '--from': opts.from = argv[++i]; break;
      case '--no-normalize': opts.normalize = false; break;
      case '--no-delete': opts.del = false; break;
      case '--reinstall': opts.reinstall = true; break;
      case '--marketplace': opts.marketplace = argv[++i]; break;
      case '--dry-run': opts.dryRun = true; break;
      default:
        die(`Unknown option: ${a}\nRun with --help for usage.`);
    }
  }
  return opts;
}

const HELP = `sync-agents.mjs — sync ecc-fix agents from upstream ecc plugin

  node scripts/sync-agents.mjs [--from <dir>] [--no-normalize] [--no-delete]
                               [--reinstall] [--marketplace <name>] [--dry-run]

See the header comment in this file for full documentation.`;

// ---- helpers ---------------------------------------------------------------

function log(msg) { process.stdout.write(`${msg}\n`); }
function die(msg) { process.stderr.write(`[sync-agents] ERROR: ${msg}\n`); process.exit(1); }

async function exists(p) {
  try { await fs.access(p); return true; } catch { return false; }
}

// Find the newest upstream ecc agents directory under the plugin cache.
async function resolveUpstream(explicit) {
  if (explicit) {
    const dir = path.resolve(explicit);
    if (!(await exists(dir))) die(`--from directory does not exist: ${dir}`);
    return dir;
  }
  const base = path.join(os.homedir(), '.claude', 'plugins', 'cache', 'ecc', 'ecc');
  if (!(await exists(base))) {
    die(`Upstream ecc plugin cache not found at ${base}.\n` +
        `Install the ecc plugin, or pass --from <agents-dir> explicitly.`);
  }
  const entries = await fs.readdir(base, { withFileTypes: true });
  const versions = entries.filter((e) => e.isDirectory()).map((e) => e.name);
  if (versions.length === 0) die(`No version directories under ${base}.`);
  // Sort newest-first using numeric-aware comparison (handles 2.0.0, 2.10.0, sha tags).
  versions.sort((a, b) => b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' }));
  for (const v of versions) {
    const agentsDir = path.join(base, v, 'agents');
    if (await exists(agentsDir)) return agentsDir;
  }
  die(`No agents/ directory found in any ecc version under ${base}.`);
}

// Convert a frontmatter `tools: [A, B]` flow-sequence into `tools: A, B`.
// Only touches the line inside the first frontmatter block; leaves everything else byte-identical.
function normalizeTools(content) {
  if (!content.startsWith('---')) return content;
  const end = content.indexOf('\n---', 3);
  if (end === -1) return content;
  const fmEnd = end + 4; // include closing '---'
  const fm = content.slice(0, fmEnd);
  const body = content.slice(fmEnd);
  const newFm = fm.replace(/^(tools:\s*)\[([^\]]*)\]\s*$/m, (_, key, inner) => {
    const items = inner
      .split(',')
      .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean);
    return `${key}${items.join(', ')}`;
  });
  return newFm + body;
}

// ---- main ------------------------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { log(HELP); return; }

  const upstream = await resolveUpstream(opts.from);
  log(`[sync-agents] upstream: ${upstream}`);
  log(`[sync-agents] target:   ${AGENTS_DIR}`);
  if (opts.dryRun) log('[sync-agents] DRY RUN — no files will be written');

  const srcEntries = (await fs.readdir(upstream)).filter((f) => f.endsWith('.md')).sort();
  if (srcEntries.length === 0) die(`No *.md agents found in upstream: ${upstream}`);

  await fs.mkdir(AGENTS_DIR, { recursive: true });
  const dstEntries = (await exists(AGENTS_DIR))
    ? (await fs.readdir(AGENTS_DIR)).filter((f) => f.endsWith('.md'))
    : [];

  let added = 0, updated = 0, unchanged = 0, removed = 0;

  // Add / update.
  for (const name of srcEntries) {
    const raw = await fs.readFile(path.join(upstream, name), 'utf8');
    const next = opts.normalize ? normalizeTools(raw) : raw;
    const dstPath = path.join(AGENTS_DIR, name);
    const prev = (await exists(dstPath)) ? await fs.readFile(dstPath, 'utf8') : null;
    if (prev === null) {
      if (!opts.dryRun) await fs.writeFile(dstPath, next);
      added++; log(`  + ${name}`);
    } else if (prev !== next) {
      if (!opts.dryRun) await fs.writeFile(dstPath, next);
      updated++; log(`  ~ ${name}`);
    } else {
      unchanged++;
    }
  }

  // Prune local agents no longer present upstream.
  if (opts.del) {
    const srcSet = new Set(srcEntries);
    for (const name of dstEntries) {
      if (!srcSet.has(name)) {
        if (!opts.dryRun) await fs.rm(path.join(AGENTS_DIR, name));
        removed++; log(`  - ${name}`);
      }
    }
  }

  log(`[sync-agents] agents: +${added} ~${updated} -${removed} (=${unchanged} unchanged)`);

  // Regenerate manifest agents[] from the synced directory.
  const finalAgents = (await fs.readdir(AGENTS_DIR))
    .filter((f) => f.endsWith('.md')).sort()
    .map((f) => `./agents/${f}`);

  const manifest = JSON.parse(await fs.readFile(MANIFEST, 'utf8'));
  const before = JSON.stringify(manifest.agents || []);
  manifest.agents = finalAgents;
  const after = JSON.stringify(finalAgents);
  if (before !== after) {
    if (!opts.dryRun) await fs.writeFile(MANIFEST, JSON.stringify(manifest, null, 2) + '\n');
    log(`[sync-agents] manifest agents[] updated: ${finalAgents.length} entries`);
  } else {
    log(`[sync-agents] manifest already lists ${finalAgents.length} agents`);
  }

  if (opts.dryRun) { log('[sync-agents] dry run complete.'); return; }

  // Validate the manifest (best-effort: warn if claude CLI is unavailable).
  try {
    const out = execFileSync('claude', ['plugin', 'validate', MANIFEST], { encoding: 'utf8' });
    log(out.trim());
  } catch (e) {
    log(`[sync-agents] WARN: manifest validation skipped/failed: ${e.message}`);
  }

  if (opts.reinstall) {
    const ref = `ecc-fix@${opts.marketplace}`;
    // `claude plugin install` has no --force, so refresh a same-version install by
    // re-reading the marketplace and reinstalling over the top (uninstall first to
    // guarantee the install cache is rebuilt from the freshly-synced source).
    log(`[sync-agents] refreshing install cache for ${ref}`);
    try {
      execFileSync('claude', ['plugin', 'marketplace', 'update', opts.marketplace], { stdio: 'inherit' });
      try {
        execFileSync('claude', ['plugin', 'uninstall', ref], { stdio: 'inherit' });
      } catch {
        // not installed yet — fine, the install below will create it
      }
      execFileSync('claude', ['plugin', 'install', ref], { stdio: 'inherit' });
    } catch (e) {
      die(`reinstall failed: ${e.message}`);
    }
  }

  log('[sync-agents] done. Restart Claude Code for agent changes to take effect.');
}

main().catch((e) => die(e.stack || String(e)));
