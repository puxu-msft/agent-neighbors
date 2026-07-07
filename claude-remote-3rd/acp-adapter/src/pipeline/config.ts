/**
 * Telemetry configuration (§6): operator-locked + env-only (never client-overridable via
 * `_meta` — a tenant must not silence/redirect its own telemetry). Pure + unit-tested;
 * validated at startup by {@link telemetryConfigError} (fail-closed, `serverConfigError`-
 * style — a misconfigured operator learns immediately).
 */

export type TelemetryMode = "off" | "server" | "all";
export type TelemetrySinkKind = "otlp" | "http";

export interface TelemetryConfig {
  /** `off` = disabled; `server` = on in server mode only (default); `all` = on in stdio too. */
  mode: TelemetryMode;
  sink: TelemetrySinkKind;
  /** OTLP endpoint (metrics + logs) — required when `sink==="otlp"` and enabled. */
  otlpEndpoint: string | undefined;
  /** HTTP/NDJSON endpoint — required when `sink==="http"` and enabled. */
  httpEndpoint: string | undefined;
  /** Static headers (bearer/tenant) sent with every export. */
  headers: Record<string, string>;
  /** Allow a cleartext (http://) endpoint — off by default (HTTPS-required, §5/§6). */
  allowInsecure: boolean;
  /** Ring-buffer cap before drop-oldest-counted. */
  bufferMax: number;
}

type Env = Record<string, string | undefined>;

const DEFAULT_BUFFER_MAX = 1_000;

/** Parse the environment into a {@link TelemetryConfig}. Pure: no I/O, no validation that
 *  would open a socket (that is {@link telemetryConfigError}, enforced by the front-end). */
export function readTelemetryConfig(env: Env = process.env): TelemetryConfig {
  const rawMode = env.CLAUDE_ACP_TELEMETRY;
  const mode: TelemetryMode = rawMode === "off" || rawMode === "all" ? rawMode : "server";
  const sink: TelemetrySinkKind = env.CLAUDE_ACP_TELEMETRY_SINK === "http" ? "http" : "otlp";
  return {
    mode,
    sink,
    otlpEndpoint: env.CLAUDE_ACP_TELEMETRY_OTLP_ENDPOINT || undefined,
    httpEndpoint: env.CLAUDE_ACP_TELEMETRY_HTTP_ENDPOINT || undefined,
    headers: parseHeaders(env.CLAUDE_ACP_TELEMETRY_HEADERS),
    allowInsecure: env.CLAUDE_ACP_TELEMETRY_ALLOW_INSECURE === "1",
    bufferMax: parsePositiveInt(env.CLAUDE_ACP_TELEMETRY_BUFFER_MAX, DEFAULT_BUFFER_MAX),
  };
}

/** Whether telemetry should run on a given transport (§6): `off` never; `server` only on a
 *  server transport (ws/http); `all` everywhere including stdio. */
export function telemetryEnabledFor(cfg: TelemetryConfig, transport: "stdio" | "ws" | "http"): boolean {
  if (cfg.mode === "off") {
    return false;
  }
  if (cfg.mode === "all") {
    return true;
  }
  return transport !== "stdio"; // "server"
}

/** The reason a telemetry config is unusable, or undefined if OK. Enforced at startup
 *  (fail-closed) — a misconfigured operator learns immediately (§6). `off` is always OK. */
export function telemetryConfigError(cfg: TelemetryConfig): string | undefined {
  if (cfg.mode === "off") {
    return undefined;
  }
  const endpoint = cfg.sink === "http" ? cfg.httpEndpoint : cfg.otlpEndpoint;
  const envName =
    cfg.sink === "http" ? "CLAUDE_ACP_TELEMETRY_HTTP_ENDPOINT" : "CLAUDE_ACP_TELEMETRY_OTLP_ENDPOINT";
  if (!endpoint) {
    return `telemetry is enabled (CLAUDE_ACP_TELEMETRY=${cfg.mode}, sink=${cfg.sink}) but ${envName} is unset`;
  }
  const scheme = schemeOf(endpoint);
  if (scheme === undefined) {
    return `telemetry ${envName} is not a valid URL: ${endpoint}`;
  }
  if (scheme === "http" && !cfg.allowInsecure) {
    return `telemetry ${envName} must be https:// (got ${endpoint}); set CLAUDE_ACP_TELEMETRY_ALLOW_INSECURE=1 to permit cleartext on a trusted network`;
  }
  return undefined;
}

function schemeOf(url: string): "http" | "https" | undefined {
  try {
    const proto = new URL(url).protocol;
    if (proto === "http:") {
      return "http";
    }
    if (proto === "https:") {
      return "https";
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function parseHeaders(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) {
    return out;
  }
  for (const pair of raw.split(",")) {
    const eq = pair.indexOf("=");
    if (eq <= 0) {
      continue;
    }
    const key = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (key.length > 0) {
      out[key] = value;
    }
  }
  return out;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const n = raw !== undefined && raw !== "" ? Number(raw) : NaN;
  return Number.isInteger(n) && n > 0 ? n : fallback;
}
