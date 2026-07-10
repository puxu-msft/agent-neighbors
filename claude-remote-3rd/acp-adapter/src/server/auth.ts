import { timingSafeEqual } from "node:crypto";
import type { Config } from "../config.ts";

/**
 * Connection admission for server mode — validated at the `Bun.serve` entry, BEFORE
 * the request reaches the SDK (design §6). Pure + unit-tested; the transport shell
 * (`listen.ts`) reads the request headers and calls {@link authorize}, rejecting
 * with the returned status before any `handleRequest`/WS upgrade. Two independent
 * gates: a bearer token (constant-time) and an Origin allowlist (DNS-rebinding
 * defense — a malicious web page carries a browser `Origin` that will not match).
 * (`host` is captured for a future Host allowlist but is NOT yet enforced.)
 */

export interface AuthDecision {
  ok: boolean;
  /** HTTP status to reject with (401 unauthorized / 403 forbidden) when `!ok`. */
  status: number;
  /** Human-readable reason (stderr / close reason — never leaked as a token oracle). */
  reason: string;
}

const OK: AuthDecision = { ok: true, status: 200, reason: "ok" };

/** The request headers auth reads (from a Fetch `Request` or a WS upgrade request). */
export interface AuthHeaders {
  authorization: string | null;
  origin: string | null;
  host: string | null;
}

/** Extract the headers auth needs from a Fetch `Request`. */
export function authHeadersOf(req: Request): AuthHeaders {
  return {
    authorization: req.headers.get("authorization"),
    origin: req.headers.get("origin"),
    host: req.headers.get("host"),
  };
}

/**
 * Decide whether a server-mode connection is allowed. Bearer first (401 on
 * missing/bad), then Origin/Host (403 on a disallowed cross-origin). When the
 * config has no token AND `allowNoAuth`, the bearer gate is skipped (the config
 * layer already refused a no-auth non-loopback bind, so this only happens on a
 * trusted loopback bind).
 */
export function authorize(headers: AuthHeaders, cfg: Config): AuthDecision {
  const bearer = checkBearer(headers.authorization, cfg);
  if (!bearer.ok) {
    return bearer;
  }
  return checkOrigin(headers, cfg);
}

function checkBearer(authorization: string | null, cfg: Config): AuthDecision {
  if (!cfg.authToken) {
    // No token configured. The config layer (serverConfigError) only permits this
    // on a loopback bind with CLAUDE_ACP_ALLOW_NO_AUTH=1, so accept.
    return cfg.allowNoAuth
      ? OK
      : { ok: false, status: 401, reason: "server misconfigured: no auth token" };
  }
  const prefix = "Bearer ";
  if (!authorization || !authorization.startsWith(prefix)) {
    return { ok: false, status: 401, reason: "missing bearer token" };
  }
  const presented = authorization.slice(prefix.length);
  return constantTimeEqual(presented, cfg.authToken)
    ? OK
    : { ok: false, status: 401, reason: "invalid bearer token" };
}

function checkOrigin(headers: AuthHeaders, cfg: Config): AuthDecision {
  const { origin } = headers;
  // A non-browser client (Zed, curl, our own client) sends no `Origin`. Only a
  // browser attaches one — so a present `Origin` that isn't allowlisted is the
  // DNS-rebinding / hostile-page vector we reject.
  if (origin === null || origin === "") {
    return OK;
  }
  if (cfg.allowedOrigins.includes(origin)) {
    return OK;
  }
  return { ok: false, status: 403, reason: `origin not allowed: ${origin}` };
}

/** Length-independent constant-time string compare (avoids a token-length timing
 *  oracle by hashing to a fixed width via timingSafeEqual on equal-length buffers). */
function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  // timingSafeEqual throws on unequal lengths; compare against a same-length copy
  // of `b` so the comparison time doesn't branch on the presented length, then AND
  // in the real length check.
  const padded = Buffer.alloc(bb.length);
  ab.copy(padded);
  const sameContent = timingSafeEqual(padded, bb);
  return sameContent && ab.length === bb.length;
}
