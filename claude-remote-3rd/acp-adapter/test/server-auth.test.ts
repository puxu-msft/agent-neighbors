import { describe, expect, it } from "bun:test";
import { authorize, authHeadersOf, type AuthHeaders } from "../src/server/auth.ts";
import type { Config } from "../src/config.ts";

function cfg(overrides: Partial<Config> = {}): Config {
  return {
    mode: "server",
    host: "127.0.0.1",
    port: 8788,
    authToken: "s3cr3t",
    allowedOrigins: [],
    allowNoAuth: false,
    sessionConfigDirBase: undefined,
    sessionNamespacePrefix: undefined,
    maxSessions: 8,
    sessionIdleTtlMs: 0, // idle eviction off — not under test here
    ...overrides,
  };
}
function hdr(overrides: Partial<AuthHeaders> = {}): AuthHeaders {
  return { authorization: null, origin: null, host: null, ...overrides };
}

describe("authorize — bearer", () => {
  it("accepts the correct bearer token", () => {
    expect(authorize(hdr({ authorization: "Bearer s3cr3t" }), cfg()).ok).toBe(true);
  });
  it("rejects a missing Authorization header with 401", () => {
    const d = authorize(hdr(), cfg());
    expect(d.ok).toBe(false);
    expect(d.status).toBe(401);
  });
  it("rejects a wrong token with 401", () => {
    const d = authorize(hdr({ authorization: "Bearer nope" }), cfg());
    expect(d.ok).toBe(false);
    expect(d.status).toBe(401);
  });
  it("rejects a non-Bearer scheme", () => {
    expect(authorize(hdr({ authorization: "Basic s3cr3t" }), cfg()).ok).toBe(false);
  });
  it("rejects a token that is a prefix of the real token (length guard)", () => {
    expect(authorize(hdr({ authorization: "Bearer s3cr3" }), cfg()).ok).toBe(false);
    expect(authorize(hdr({ authorization: "Bearer s3cr3tX" }), cfg()).ok).toBe(false);
  });
  it("skips the bearer gate only when no token AND allowNoAuth", () => {
    expect(authorize(hdr(), cfg({ authToken: undefined, allowNoAuth: true })).ok).toBe(true);
    // no token but not allowed → misconfigured, refuse
    const d = authorize(hdr(), cfg({ authToken: undefined, allowNoAuth: false }));
    expect(d.ok).toBe(false);
    expect(d.status).toBe(401);
  });
});

describe("authorize — Origin (DNS-rebinding defense)", () => {
  it("allows a request with no Origin (non-browser client)", () => {
    expect(authorize(hdr({ authorization: "Bearer s3cr3t" }), cfg()).ok).toBe(true);
  });
  it("rejects a present, non-allowlisted Origin with 403", () => {
    const d = authorize(
      hdr({ authorization: "Bearer s3cr3t", origin: "http://evil.example" }),
      cfg(),
    );
    expect(d.ok).toBe(false);
    expect(d.status).toBe(403);
  });
  it("allows an allowlisted Origin", () => {
    const c = cfg({ allowedOrigins: ["https://zed.dev"] });
    expect(
      authorize(hdr({ authorization: "Bearer s3cr3t", origin: "https://zed.dev" }), c).ok,
    ).toBe(true);
  });
  it("checks bearer BEFORE origin (a bad token on an allowed origin still 401s)", () => {
    const c = cfg({ allowedOrigins: ["https://zed.dev"] });
    const d = authorize(hdr({ authorization: "Bearer wrong", origin: "https://zed.dev" }), c);
    expect(d.status).toBe(401);
  });
});

describe("authHeadersOf", () => {
  it("extracts authorization/origin/host from a Request", () => {
    const req = new Request("http://127.0.0.1:8788/acp", {
      headers: { authorization: "Bearer t", origin: "http://x", host: "127.0.0.1:8788" },
    });
    const h = authHeadersOf(req);
    expect(h.authorization).toBe("Bearer t");
    expect(h.origin).toBe("http://x");
  });
});
