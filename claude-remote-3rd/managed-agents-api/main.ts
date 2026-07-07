import { buildServer } from "./routes/server";
import { DEFAULT_ARGV } from "./core/argv";
import { createLogger } from "../shared/log.mjs";
import { installLifecycle } from "../shared/lifecycle.mjs";
import { connectCodex } from "../codex-broker/src/codex/transport.mjs";
import { CodexConnection } from "../codex-broker/src/codex/connection.mjs";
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

// Codex backend (#3): spawn ONE shared app-server connection when opted in
// (MA_CODEX=1). All codex-type sessions multiplex it; buildServer owns its
// death-observation, auto-restart, and shutdown-close. Off by default so a plain
// MA run needs no codex CLI. cwd for the app-server: MA_CODEX_CWD ?? process cwd.
const codexCwd = process.env.MA_CODEX_CWD ?? process.cwd();
// The respawn factory buildServer calls to AUTO-RESTART the connection after a
// live app-server death (bounds the initialize handshake + kills a wedged child).
const codexConnect = async (): Promise<CodexConnection> => {
  const client = await connectCodex(codexCwd, {});
  return new CodexConnection(client, { logger: log });
};

let codexConnection: CodexConnection | undefined;
if (process.env.MA_CODEX === "1") {
  try {
    codexConnection = await codexConnect();
    log.info("codex backend enabled", { cwd: codexCwd, pid: codexConnection.pid });
  } catch (err) {
    log.error("codex backend failed to start (MA_CODEX=1); exiting", { cwd: codexCwd, err: String(err) });
    process.exit(1);
  }
}

const port = Number(process.env.PORT ?? "8787");
// Bind loopback by default (Bun.serve defaults to all interfaces); set MA_BIND=0.0.0.0 to expose.
const hostname = process.env.MA_BIND ?? "127.0.0.1";
// S5 P2 — the callback base URL injected as MA_MCP_URL into callback-capable peers. ALWAYS loopback (the
// worker is co-resident and reaches ma-api on 127.0.0.1 regardless of MA_BIND); pass the REAL bound port
// so a non-default PORT is honored (buildServer's own default mirrors PORT ?? 8787).
const app = buildServer({ claudeArgv, dataDir, mcpBaseUrl: `http://127.0.0.1:${port}`, codexConnection, codexConnect: codexConnection ? codexConnect : undefined });
const server = Bun.serve({ port, hostname, fetch: app.fetch });
installLifecycle({ logger: log, shutdown: async () => { server.stop(true); await app.shutdown(); } });
console.log(`managed-agents local backend on http://${hostname}:${port}  (claude: ${claudeArgv[0]})`);
