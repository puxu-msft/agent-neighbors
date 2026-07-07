/**
 * Layered runtime configuration (env < flag) for the two front-ends: the stdio
 * `agent` (default) and the `server` (WS/HTTP). Pure + unit-tested — the front-ends
 * read it and wire transports; nothing here touches I/O. See
 * docs/ws-http-server-plan.md §6.
 */

export type Mode = "agent" | "server";

export interface Config {
  /** `agent` = stdio subprocess (default); `server` = a WS/HTTP listener. */
  mode: Mode;
  /** Bind address for server mode. Loopback by default — a non-loopback bind is a
   *  browser-reachable surface that drives real `claude` tool execution, so it is
   *  an explicit opt-in that requires a reverse proxy + `wss://` (design §6). */
  host: string;
  /** TCP port for server mode (undefined = must be supplied; validated below). */
  port: number | undefined;
  /** Bearer token required on every server-mode connection (undefined = none). */
  authToken: string | undefined;
  /** Origin allowlist (defeats DNS-rebinding); empty = no cross-origin allowed. */
  allowedOrigins: string[];
  /** Escape hatch to run server mode with NO bearer token — fail-safe OFF by
   *  default (an unauthenticated port is a local-privilege-escalation surface). */
  allowNoAuth: boolean;
  /** Base dir the manager suffixes with the sessionId to isolate `CLAUDE_CONFIG_DIR`
   *  per session (undefined = no per-session config-dir isolation, e.g. stdio). */
  sessionConfigDirBase: string | undefined;
  /** Prefix the manager suffixes with the sessionId for a per-session intercom
   *  namespace (undefined = inherit the ambient namespace). */
  sessionNamespacePrefix: string | undefined;
  /** Global ceiling on concurrent `claude` subprocesses across all connections
   *  (bounds the WSL orphan-accumulation crash vector). */
  maxSessions: number;
  /** Tear down a spawned session after it is idle (no turn) this many ms — reclaims the
   *  subprocess of a vanished/long-idle client (design §8; the reconnect path re-loads
   *  state via `session/load`). `0` disables idle eviction. */
  sessionIdleTtlMs: number;
}

type Env = Record<string, string | undefined>;

/** Parse the environment into a {@link Config}. Pure: no defaults are applied that
 *  would silently open a port; validation of a server config is separate
 *  ({@link serverConfigError}) so callers decide when to enforce it. */
export function readConfig(env: Env = process.env): Config {
  const mode: Mode = env.CLAUDE_ACP_MODE === "server" ? "server" : "agent";
  const rawPort = env.CLAUDE_ACP_PORT;
  const port = rawPort !== undefined && rawPort !== "" ? Number(rawPort) : undefined;
  return {
    mode,
    host: env.CLAUDE_ACP_HOST ?? "127.0.0.1",
    port,
    authToken: env.CLAUDE_ACP_AUTH_TOKEN || undefined,
    allowedOrigins: splitList(env.CLAUDE_ACP_ALLOWED_ORIGINS),
    allowNoAuth: env.CLAUDE_ACP_ALLOW_NO_AUTH === "1",
    sessionConfigDirBase: env.CLAUDE_ACP_SESSION_CONFIG_DIR_BASE || undefined,
    sessionNamespacePrefix: env.CLAUDE_ACP_SESSION_NAMESPACE_PREFIX || undefined,
    maxSessions: parsePositiveInt(env.CLAUDE_ACP_MAX_SESSIONS, 8),
    sessionIdleTtlMs: parseNonNegativeInt(env.CLAUDE_ACP_SESSION_IDLE_TTL_MS, 30 * 60_000),
  };
}

/** The reason a server-mode config is unsafe/unusable, or undefined if it is OK.
 *  Enforced by the server front-end at startup (fail closed) — never in `agent`
 *  mode. The no-auth case is a hard stop unless explicitly acknowledged. */
export function serverConfigError(cfg: Config): string | undefined {
  if (cfg.mode !== "server") {
    return undefined;
  }
  if (cfg.port === undefined || !Number.isInteger(cfg.port) || cfg.port <= 0 || cfg.port > 65535) {
    return `server mode requires a valid CLAUDE_ACP_PORT (got ${cfg.port ?? "unset"})`;
  }
  if (!cfg.authToken && !cfg.allowNoAuth) {
    return "server mode requires CLAUDE_ACP_AUTH_TOKEN (an unauthenticated port drives real claude tool execution); set the token, or CLAUDE_ACP_ALLOW_NO_AUTH=1 to bypass on a trusted network";
  }
  if (
    cfg.host !== "127.0.0.1" &&
    cfg.host !== "localhost" &&
    cfg.host !== "::1" &&
    !cfg.authToken
  ) {
    return "a non-loopback bind without a bearer token is a browser-reachable code-execution surface; set CLAUDE_ACP_AUTH_TOKEN (and front with a reverse proxy + wss://)";
  }
  return undefined;
}

function splitList(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const n = raw !== undefined && raw !== "" ? Number(raw) : NaN;
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/** Like {@link parsePositiveInt} but accepts `0` (a meaningful "disabled" value, e.g.
 *  idle eviction off); a negative or non-integer input falls back. */
function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  const n = raw !== undefined && raw !== "" ? Number(raw) : NaN;
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}
