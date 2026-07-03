import { buildServer } from "./routes/server";
import { DEFAULT_ARGV } from "./core/argv";
import { createLogger } from "../shared/log.mjs";
import { installLifecycle } from "../shared/lifecycle.mjs";
import { homedir } from "node:os";
import { join } from "node:path";

const log = createLogger("managed-agents-api");

function parseClaudeArgv(raw: string | undefined): string[] {
  if (!raw) return DEFAULT_ARGV;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.error('CCM_CLAUDE_ARGV must be a JSON array of strings, e.g. ["claude","--print"]');
    process.exit(1);
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((x) => typeof x === "string")) {
    console.error('CCM_CLAUDE_ARGV must be a JSON array of strings, e.g. ["claude","--print"]');
    process.exit(1);
  }
  return parsed as string[];
}

const claudeArgv = parseClaudeArgv(process.env.CCM_CLAUDE_ARGV);

// Persistence is on by default (ADR-013 durability bar): the MA catalog + events survive a
// restart via the SQLite store (ADR-023). MA_DATA_DIR overrides the default location;
// MA_EPHEMERAL=1 opts out to a pure in-memory store (tests/CI / throwaway runs).
const dataDir = process.env.MA_EPHEMERAL === "1"
  ? undefined
  : (process.env.MA_DATA_DIR ?? join(homedir(), ".managed-agents"));

const app = buildServer({ claudeArgv, dataDir });
const port = Number(process.env.PORT ?? "8787");
// Bind loopback by default (Bun.serve defaults to all interfaces); set MA_BIND=0.0.0.0 to expose.
const hostname = process.env.MA_BIND ?? "127.0.0.1";
const server = Bun.serve({ port, hostname, fetch: app.fetch });
installLifecycle({ logger: log, shutdown: async () => { server.stop(true); await app.shutdown(); } });
console.log(`managed-agents local backend on http://${hostname}:${port}  (claude: ${claudeArgv[0]})`);
