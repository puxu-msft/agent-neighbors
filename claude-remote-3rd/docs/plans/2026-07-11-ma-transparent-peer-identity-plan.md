# Transparent Peer Identity — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace ma-api's `/mcp` secret-face worker identity (crypto-random token registry) with the worker's own real ma session id, carried in a non-secret `X-MA-Peer-Session` header and resolved against the authoritative `ma:runtime`.

**Architecture:** Identity resolution moves off the in-memory token registry onto a `runtimeOf(id)` ctx seam that reads the server's own session store (depth/tree_id from `ma:runtime`, status from the top-level `SessionObj`). The callback credential env flips from `MA_MCP_WORKER_TOKEN` (random) to `MA_MCP_SESSION` (the worker's ma id). The operator gate exempts loopback-origin callbacks (judged by the real transport peer, fail-closed). Bridge identity gains an explicit `callbackCapable` wire field to replace the `workerToken`-presence peer discriminator across three repos. The secret face is then deleted wholesale.

**Tech Stack:** TypeScript (ma-api, Bun runtime + `bun test`), `.mjs` (rc-bridge, ccr-ingress), `@modelcontextprotocol/sdk`, Bun.serve.

**Spec:** [`../specs/2026-07-11-ma-transparent-peer-identity.md`](../specs/2026-07-11-ma-transparent-peer-identity.md) (Draft, two adversarial reviews consensus-passed).

## Global Constraints

- **Shared worktree:** stage with precise pathspec ONLY (`git add -- <paths>` / `git commit -- <paths>`); NEVER `git add -A`/`-am`/`.`. Verify `git diff --cached --name-status` before each commit.
- **Bun test:** `bun test <file>` from the repo it lives in (`managed-agents-api/`, `rc-bridge/`, `ccr-ingress/`). `bun test` is node:test-compatible.
- **Non-vacuous tests:** every regression/fix test MUST be shown to fail without the fix (revert-red / restore-green). Wire/format correctness judged by an INDEPENDENT oracle, never a self-consistent encode↔decode.
- **No secret reintroduction:** the §3.6 authz seam and everything else must NOT bring back any registry, mint/revoke lifecycle, `randomBytes`, or secret-hygiene rule.
- **Header name:** `X-MA-Peer-Session` (identity). Env name: `MA_MCP_SESSION` (the worker's own ma id). Authz seam header (no-op): `X-MA-Peer-Authz`.
- **Loopback fail-closed:** a peer NOT provably loopback → treat as non-loopback → require the gate token. `null`/unresolvable peer → non-loopback.

---

## File Structure

**ma-api (`managed-agents-api/`):**
- `mcp/auth.ts` — `resolveCaller(req, runtimeOf)` (was `,registry`); `mcpAuthGuard(req, peerIsLoopback)`; new `X-MA-Peer-Session` reader; loopback match helper covering IPv6-mapped.
- `mcp/server.ts` — `buildMcpFace` builds+wires the `runtimeOf` seam; `handleMcpRequest` threads the peer-loopback verdict; drop `workerTokens` from the face; `onSessionTerminal` drops `revoke`.
- `mcp/worker-tokens.ts` — **DELETED** (Phase D).
- `core/mcp-config.ts` — `ma-peers` entry header `X-MA-Peer-Session: ${MA_MCP_SESSION}` (was `Authorization: Bearer ${MA_MCP_WORKER_TOKEN}`).
- `cloud-driver/session.ts` — weld `callbackCapable ⟹ maPeerSession && mcpUrl`; inject `MA_MCP_SESSION`; drop `MA_MCP_WORKER_TOKEN` + `MA_MCP_SPAWN_DEPTH`.
- `routes/server.ts` — create chokepoint: stop `mint`, pass the ma id as `maPeerSession`; reawaken: no re-mint; `handle(req, server)` threads Bun `server.requestIP`; gate-exemption plumbing; audit enrichment (Phase E).
- `bridge-driver/index.ts` — `BridgeWorkIdentity`: drop `workerToken`, add `callbackCapable` + keep `sessionId` as the callback id.

**rc-bridge (`rc-bridge/`):**
- `engine/work.mjs` — `IDENTITY_FIELDS`: remove `workerToken`, add `callbackCapable`.
- `broker/orchestrator.mjs` — `isPeer = callbackCapable === true`; write `X-MA-Peer-Session` header into the scratch mcp-config (was `Authorization`).

**ccr-ingress (`ccr-ingress/`):**
- `src/spawn.mjs` — `env.MA_MCP_SESSION = <sid>` (was `env.MA_MCP_WORKER_TOKEN = workerToken`).

---

## Phase A — ma-api cloud identity resolution

### Task A1: `runtimeOf` seam + `resolveCaller` via authoritative runtime + status gate

**Files:**
- Modify: `managed-agents-api/mcp/auth.ts` (resolveCaller signature + header reader + status gate)
- Modify: `managed-agents-api/mcp/server.ts:307,342` (build+wire `runtimeOf`, drop `workerTokens` arg to resolveCaller)
- Modify: `managed-agents-api/routes/server.ts` (near `treeIdOf` at :333 — build `runtimeOf`)
- Test: `managed-agents-api/test/mcp-resolve-caller.test.ts` (rewrite)

**Interfaces:**
- Produces: `type CallerRuntime = { depth: number; tree_id: string; status: string; callbackCapable: boolean }`; `runtimeOf(id: string) => CallerRuntime | undefined`; `resolveCaller(req: Request, runtimeOf: (id: string) => CallerRuntime | undefined) => Caller`.
- Consumes: `Caller` (unchanged discriminated union from `mcp/auth.ts`), `readRuntime` (`core/runtime.ts`), `store.getSession` (`core/store.ts:128`).

- [ ] **Step 1: Write the failing test** — rewrite `test/mcp-resolve-caller.test.ts` to drive the header + a fake `runtimeOf`:

```ts
import { test, expect } from "bun:test";
import { resolveCaller, type CallerRuntime } from "../mcp/auth";

const req = (headers: Record<string, string>) => new Request("http://x/mcp", { headers });
const fakeRuntime = (map: Record<string, CallerRuntime>) => (id: string) => map[id];

test("a live callback session id → worker identity from authoritative runtime", () => {
  const rt = fakeRuntime({ session_A: { depth: 2, tree_id: "T", status: "running", callbackCapable: true } });
  const c = resolveCaller(req({ "x-ma-peer-session": "session_A" }), rt);
  expect(c).toEqual({ kind: "worker", sessionId: "session_A", depth: 2, treeId: "T" });
});

test("absent header → operator", () => {
  expect(resolveCaller(req({}), fakeRuntime({}))).toEqual({ kind: "operator" });
});

test("unknown id → operator (no existence oracle)", () => {
  expect(resolveCaller(req({ "x-ma-peer-session": "session_ghost" }), fakeRuntime({}))).toEqual({ kind: "operator" });
});

test("terminated session id → operator (status gate rebuilds terminal-revoke)", () => {
  const rt = fakeRuntime({ session_dead: { depth: 1, tree_id: "T", status: "terminated", callbackCapable: true } });
  expect(resolveCaller(req({ "x-ma-peer-session": "session_dead" }), rt)).toEqual({ kind: "operator" });
});

test("non-callback session id → operator", () => {
  const rt = fakeRuntime({ session_v1: { depth: 0, tree_id: "T", status: "running", callbackCapable: false } });
  expect(resolveCaller(req({ "x-ma-peer-session": "session_v1" }), rt)).toEqual({ kind: "operator" });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd managed-agents-api && bun test test/mcp-resolve-caller.test.ts`
Expected: FAIL (`resolveCaller` still takes a registry; `CallerRuntime` not exported).

- [ ] **Step 3: Implement in `mcp/auth.ts`** — replace the registry-based `resolveCaller`. Remove `import type { WorkerTokenRegistry }`. Add:

```ts
/** The authoritative runtime facts a presented ma session id resolves to (read from the server's own
 *  store: depth/tree_id from ma:runtime, status from the top-level SessionObj). Undefined for an absent id. */
export type CallerRuntime = { depth: number; tree_id: string; status: string; callbackCapable: boolean };

/** Extract the X-MA-Peer-Session identity header ("" when absent). Non-secret; distinct from the Authorization gate. */
function peerSessionOf(req: Request): string {
  return req.headers.get("x-ma-peer-session") ?? "";
}

/**
 * resolveCaller — classify the caller by the NON-SECRET X-MA-Peer-Session id, resolved against the server's
 * OWN authoritative runtime. Resolution: present a live (status !== "terminated"; archive forces terminated,
 * so there is no separate "archived" status) callback-capable session carrying a tree_id → that worker's
 * identity; absent / unknown / non-callback / terminated → operator (uniform, no existence oracle). Identity
 * is NEVER derived from the transport mcp-session-id. depth/tree_id are the SERVER's, of the PRESENTED id.
 */
export function resolveCaller(req: Request, runtimeOf: (id: string) => CallerRuntime | undefined): Caller {
  const id = peerSessionOf(req);
  if (!id) return { kind: "operator" };
  const rt = runtimeOf(id);
  if (rt && rt.callbackCapable && rt.tree_id && rt.status !== "terminated") {
    return { kind: "worker", sessionId: id, depth: rt.depth, treeId: rt.tree_id };
  }
  return { kind: "operator" };
}
```

- [ ] **Step 4: Run the resolve-caller test to verify it passes**

Run: `cd managed-agents-api && bun test test/mcp-resolve-caller.test.ts`
Expected: PASS (all 5).

- [ ] **Step 5: Wire the seam** — in `routes/server.ts` near the existing `treeIdOf` (~:333), add the superset seam:

```ts
// Transparent-id (spec §3.1): the authoritative runtime a presented callback sid resolves to — depth/tree_id
// from ma:runtime + status from the top-level SessionObj (archive forces status="terminated"). A superset of
// treeIdOf, read live from the store at REQUEST time. Callback-capability = the presence of a tree_id in
// ma:runtime (only a callback-capable spawn persists one).
const runtimeOf = (sid: string) => {
  const s = store.getSession(sid);
  if (!s) return undefined;
  const rt = readRuntime(s);
  if (rt.tree_id === undefined) return undefined;
  return { depth: rt.depth ?? 0, tree_id: rt.tree_id, status: s.status, callbackCapable: true };
};
```

Pass `runtimeOf` into `buildMcpFace` (add it to the face's ctx/args object where `treeIdOf` is already threaded).

- [ ] **Step 6: Update `mcp/server.ts`** — change the call site at :307 and drop `workerTokens` from the returned face at :342. The face now receives `runtimeOf` (from buildMcpFace args):

```ts
const authInfo = callerToAuthInfo(resolveCaller(req, runtimeOf));
```
Remove `workerTokens` from the `return { ... }` object and from `import`. (The `onSessionTerminal` `revoke` line is removed in Phase D — leave a `// TODO(Phase D): drop revoke` marker for now, or remove here if `workerTokens` construction is already gone. If `workerTokens` is still constructed for the mint sites in routes/server.ts until A2, keep it constructed but unused by resolveCaller.)

- [ ] **Step 7: Run the mcp server + resolve tests**

Run: `cd managed-agents-api && bun test test/mcp-resolve-caller.test.ts test/mcp-auth.test.ts`
Expected: resolve-caller PASS; mcp-auth may still pass (gate untouched here).

- [ ] **Step 8: Commit**

```bash
cd managed-agents-api
git add -- mcp/auth.ts mcp/server.ts routes/server.ts test/mcp-resolve-caller.test.ts
git commit -- mcp/auth.ts mcp/server.ts routes/server.ts test/mcp-resolve-caller.test.ts \
  -m "feat(ma-api): resolve caller identity from authoritative runtime via X-MA-Peer-Session"
```

### Task A2: swap the callback wire credential (token → ma session id) + no-re-mint reawaken

**Files:**
- Modify: `managed-agents-api/core/mcp-config.ts:37-38` (header)
- Modify: `managed-agents-api/cloud-driver/session.ts:118-124,142-154` (weld + env)
- Modify: `managed-agents-api/routes/server.ts:680,735,799,986,1141` (stop mint; pass ma id; reawaken no re-mint)
- Test: `managed-agents-api/test/mcp-config.test.ts`, `test/session.test.ts:225-304`, `test/s5-callback-injection.test.ts`

**Interfaces:**
- Consumes: `Session` opts gain `maPeerSession?: string` (replaces `workerToken?: string`); `mcpUrl?: string` unchanged.
- Produces: `ma-peers` config header `{ "X-MA-Peer-Session": "${MA_MCP_SESSION}" }`; child env `MA_MCP_SESSION`.

- [ ] **Step 1: Write the failing test** — `test/mcp-config.test.ts`, assert the transparent header (independent oracle: the literal expected object, NOT a re-derivation of the builder):

```ts
test("ma-peers callback entry carries the non-secret X-MA-Peer-Session header, no Authorization", () => {
  const cfg = buildMcpConfig({ callbackCapable: true, /* ...existing args... */ });
  const entry = cfg.mcpServers["ma-peers"];
  expect(entry.url).toBe("${MA_MCP_URL}/mcp");
  expect(entry.headers).toEqual({ "X-MA-Peer-Session": "${MA_MCP_SESSION}" });
  expect(entry.headers.Authorization).toBeUndefined();
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd managed-agents-api && bun test test/mcp-config.test.ts`
Expected: FAIL (still emits `Authorization: Bearer ${MA_MCP_WORKER_TOKEN}`).

- [ ] **Step 3: Implement `core/mcp-config.ts`** — change the entry:

```ts
export const MA_PEERS_SERVER_NAME = "ma-peers";
// ... entry:
url: "${MA_MCP_URL}/mcp",
headers: { "X-MA-Peer-Session": "${MA_MCP_SESSION}" }, // non-secret transparent identity (was Authorization: Bearer <token>)
```

- [ ] **Step 4: Implement `cloud-driver/session.ts`** — rename the weld + env var:

```ts
// constructor weld (was workerToken):
if (opts.callbackCapable && (!opts.maPeerSession || !opts.mcpUrl)) {
  throw new Error(
    `Session ${opts.id}: callbackCapable requires both maPeerSession and mcpUrl (F3 atomic gate) — ` +
    `got maPeerSession=${opts.maPeerSession ? "set" : "MISSING"}, mcpUrl=${opts.mcpUrl ? "set" : "MISSING"}`,
  );
}
// start(): drop the MA_MCP_SPAWN_DEPTH line entirely (dead — never read back). Then:
if (this.opts.callbackCapable) {
  env.CLAUDE_CODE_REMOTE_SESSION_ID = this.opts.id;
  env.MA_MCP_SESSION = this.opts.maPeerSession!;   // the worker's own ma id (was MA_MCP_WORKER_TOKEN = random)
  env.MA_MCP_URL = this.opts.mcpUrl!;
  // MA_PARENT_SESSION_ID unchanged
}
```
Update the `SessionOpts` type: `workerToken?: string` → `maPeerSession?: string`.

- [ ] **Step 5: Implement `routes/server.ts` create chokepoint** — at ~:986 stop minting; bind the ma id:

```ts
// Transparent-id: the callback credential is the peer's OWN ma id (non-secret), not a minted token.
const maPeerSession = callbackCapable ? id : undefined;
// (delete: workerToken = mcpFace.workerTokens.mint(id, peerDepth, treeId))
```
Thread `maPeerSession` where `workerToken` was passed (`spawnCloudWorker({... maPeerSession ...})` at ~:1141, the `args.workerToken` field at ~:680/:735, the `Session` construction). At reawaken (~:799 `cbFields()`), replace the re-mint with the stable id:

```ts
// reawaken: the id is stable — no re-mint. Just re-thread it.
maPeerSession: id,
```
Remove `spawnDepth` injection call-sites' reliance on `MA_MCP_SPAWN_DEPTH` (the env is gone; the create-chokepoint `peerDepth` derivation is unchanged and does NOT read it back).

- [ ] **Step 6: Update `test/session.test.ts:225-304`** — the F3 weld throw tests + env assertion: `callbackCapable ⟹ maPeerSession && mcpUrl`; assert `env.MA_MCP_SESSION === opts.id` and `env.MA_MCP_WORKER_TOKEN === undefined`. Update `s5-callback-injection.test.ts` similarly.

- [ ] **Step 7: Run the affected tests**

Run: `cd managed-agents-api && bun test test/mcp-config.test.ts test/session.test.ts test/s5-callback-injection.test.ts`
Expected: PASS.

- [ ] **Step 8: Non-vacuous check** — temporarily revert the `core/mcp-config.ts` header back to `Authorization`; rerun `mcp-config.test.ts` → must FAIL; restore → PASS.

- [ ] **Step 9: Commit**

```bash
cd managed-agents-api
git add -- core/mcp-config.ts cloud-driver/session.ts routes/server.ts test/mcp-config.test.ts test/session.test.ts test/s5-callback-injection.test.ts
git commit -- core/mcp-config.ts cloud-driver/session.ts routes/server.ts test/mcp-config.test.ts test/session.test.ts test/s5-callback-injection.test.ts \
  -m "feat(ma-api): callback credential is the worker's own ma id (MA_MCP_SESSION), not a minted token"
```

---

## Phase B — loopback-callback gate exemption

### Task B1: `mcpAuthGuard` exempts a loopback-origin request (fail-closed, IPv6-mapped)

**Files:**
- Modify: `managed-agents-api/mcp/auth.ts` (`mcpAuthGuard` signature + loopback helper)
- Modify: `managed-agents-api/mcp/server.ts:302` + `routes/server.ts` (`handle(req, server)` → peer verdict)
- Modify: `managed-agents-api/main.ts:67` (Bun.serve already passes `(req, server)`; ensure `app.fetch` accepts+forwards `server`)
- Test: `managed-agents-api/test/mcp-auth.test.ts`

**Interfaces:**
- Produces: `mcpAuthGuard(req: Request, peerIsLoopback: boolean) => Response | undefined`; `isLoopbackPeer(addr: string | null) => boolean`.
- Consumes: Bun `server.requestIP(req) => { address: string } | null`.

- [ ] **Step 1: Write the failing test** — `test/mcp-auth.test.ts`, add gate-exemption cases (independent oracle: explicit expected status):

```ts
import { mcpAuthGuard, isLoopbackPeer } from "../mcp/auth";
const mcpReq = (h: Record<string,string> = {}) => new Request("http://x/mcp", { method: "POST", headers: h });

test("gated backend: loopback peer without token is EXEMPT (no 401)", () => {
  process.env.MA_MCP_TOKEN = "shhh";
  expect(mcpAuthGuard(mcpReq(), /*peerIsLoopback*/ true)).toBeUndefined();
  delete process.env.MA_MCP_TOKEN;
});

test("gated backend: non-loopback peer without token → 401", () => {
  process.env.MA_MCP_TOKEN = "shhh";
  const r = mcpAuthGuard(mcpReq(), false);
  expect(r?.status).toBe(401);
  delete process.env.MA_MCP_TOKEN;
});

test("isLoopbackPeer: null (unresolvable) is NOT loopback (fail-closed)", () => {
  expect(isLoopbackPeer(null)).toBe(false);
});

test("isLoopbackPeer accepts IPv6-mapped and ::1", () => {
  expect(isLoopbackPeer("127.0.0.1")).toBe(true);
  expect(isLoopbackPeer("::1")).toBe(true);
  expect(isLoopbackPeer("::ffff:127.0.0.1")).toBe(true);
  expect(isLoopbackPeer("10.0.0.5")).toBe(false);
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd managed-agents-api && bun test test/mcp-auth.test.ts`
Expected: FAIL (`mcpAuthGuard` takes 1 arg; `isLoopbackPeer` undefined).

- [ ] **Step 3: Implement in `mcp/auth.ts`**:

```ts
/** Whether a transport PEER address is loopback. Covers IPv4, IPv6 (::1) and IPv6-mapped IPv4
 *  (::ffff:127.0.0.1). Distinct from isLoopback() (that judges a configured bind STRING). null/unknown
 *  peer → false (FAIL-CLOSED: an unresolvable peer must not be trusted as local). */
export function isLoopbackPeer(addr: string | null): boolean {
  if (!addr) return false;
  if (addr === "127.0.0.1" || addr === "::1") return true;
  if (addr.startsWith("::ffff:")) return isLoopbackPeer(addr.slice("::ffff:".length));
  return addr.startsWith("127."); // 127.0.0.0/8 loopback range
}

export function mcpAuthGuard(req: Request, peerIsLoopback: boolean): Response | undefined {
  const token = process.env.MA_MCP_TOKEN;
  if (!token && !isLoopback(bindHost())) {
    return authError(403, -32003, "/mcp is refused: MA_BIND is non-loopback but MA_MCP_TOKEN is unset. Set MA_MCP_TOKEN to expose /mcp to the network.");
  }
  if (!token) return undefined; // permissive: no gate configured
  // Gate configured. A loopback-ORIGIN request is exempt (transparent-id callbacks always loopback, spec §3.2 m4):
  // the worker never needs the shared admin token. A non-loopback (or unresolvable) peer still must present it.
  if (peerIsLoopback) return undefined;
  const presented = bearerOf(req);
  if (!constantTimeEqual(presented, token)) {
    return authError(401, -32001, "unauthorized: missing or invalid bearer token");
  }
  return undefined;
}
```

- [ ] **Step 4: Thread the peer verdict** — `main.ts` Bun.serve calls `app.fetch(req, server)`. Make `handle` accept `server` and compute the verdict, passing it into `handleMcpRequest` → `mcpAuthGuard`:

```ts
// routes/server.ts handle():
const handle = async (req: Request, server?: { requestIP(r: Request): { address: string } | null }) => {
  // ... for the /mcp route:
  const peerIsLoopback = isLoopbackPeer(server?.requestIP(req)?.address ?? null);
  return mcpFace.handleMcpRequest(req, peerIsLoopback);
};
```
`mcp/server.ts` `handleMcpRequest(req, peerIsLoopback)` forwards it: `const denied = mcpAuthGuard(req, peerIsLoopback); if (denied) return denied;`.

- [ ] **Step 5: Run the auth tests**

Run: `cd managed-agents-api && bun test test/mcp-auth.test.ts`
Expected: PASS.

- [ ] **Step 6: Non-vacuous check** — flip `isLoopbackPeer` to `return true` for null; the "null fail-closed" test must FAIL; restore → PASS.

- [ ] **Step 7: Commit**

```bash
cd managed-agents-api
git add -- mcp/auth.ts mcp/server.ts routes/server.ts test/mcp-auth.test.ts
git commit -- mcp/auth.ts mcp/server.ts routes/server.ts test/mcp-auth.test.ts \
  -m "feat(ma-api): exempt loopback-origin /mcp callbacks from the operator gate (fail-closed peer check)"
```

---

## Phase C — bridge cross-repo peer-flag migration

### Task C1: `callbackCapable` becomes an explicit bridge identity field across all three repos

**Files:**
- Modify: `managed-agents-api/bridge-driver/index.ts:19-22` (`BridgeWorkIdentity`)
- Modify: `managed-agents-api/routes/server.ts:1089-1099` (payload)
- Modify: `rc-bridge/engine/work.mjs:12` (`IDENTITY_FIELDS`)
- Modify: `rc-bridge/broker/orchestrator.mjs:49,51,56,61-63` (destructure, `isPeer`, header)
- Modify: `ccr-ingress/src/spawn.mjs:74,77` (env)
- Test: `managed-agents-api/test/bridge-peer.test.ts:163` (drift guard), `rc-bridge/broker/orchestrator.test.mjs`, `ccr-ingress/src/spawn.test.mjs`

**Interfaces:**
- Produces: `BridgeWorkIdentity` = `{ sessionId, mcpUrl, parent, treeId, depth, callbackCapable, mcpConfig }` (removed `workerToken`, added `callbackCapable`).
- Consumes (rc-bridge): `IDENTITY_FIELDS` includes `'callbackCapable'`, excludes `'workerToken'`; orchestrator `isPeer = identity.callbackCapable === true`; the callback sid is the existing `remoteSessionId`/`sessionId`.

- [ ] **Step 1: Write the failing drift-guard test** — `managed-agents-api/test/bridge-peer.test.ts` around :163, update the expected field set (independent oracle: an explicit hard-coded array, NOT `[...IDENTITY_FIELDS]`):

```ts
// The ma-api-enqueued identity keys must match rc-bridge's IDENTITY_FIELDS EXACTLY (cross-repo contract).
// Transparent-id: workerToken REMOVED, callbackCapable ADDED; the callback sid reuses sessionId.
const EXPECTED_IDENTITY_KEYS = ["callbackCapable", "depth", "mcpConfig", "mcpUrl", "parent", "sessionId", "treeId"].sort();
expect(identityKeys).toEqual(EXPECTED_IDENTITY_KEYS);
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd managed-agents-api && bun test test/bridge-peer.test.ts`
Expected: FAIL (payload still has `workerToken`, no `callbackCapable`).

- [ ] **Step 3: Implement `bridge-driver/index.ts`** — `BridgeWorkIdentity`: remove `workerToken?: string`, add `callbackCapable?: boolean`. Keep `sessionId` (the callback id).

- [ ] **Step 4: Implement `routes/server.ts:1089`** — the bridge branch payload:

```ts
const identity = callbackCapable ? {
  sessionId: id,            // the callback id (X-MA-Peer-Session), reuses the ma id
  mcpUrl, parent, treeId, depth,
  callbackCapable: true,    // explicit peer flag (was implicit via workerToken presence)
  mcpConfig,                // buildMcpConfig output (now carries X-MA-Peer-Session header)
} : undefined;
```
(Drop the `workerToken` field.)

- [ ] **Step 5: Implement `rc-bridge/engine/work.mjs:12`**:

```js
export const IDENTITY_FIELDS = ['callbackCapable', 'depth', 'mcpConfig', 'mcpUrl', 'parent', 'sessionId', 'treeId'];
```

- [ ] **Step 6: Implement `rc-bridge/broker/orchestrator.mjs`** — destructure `callbackCapable` + `sessionId` (drop `workerToken`); peer discriminator + downstream identity:

```js
const { sessionId, mcpUrl, parent, spawnDepth, callbackCapable } = /* work item identity */;
const isPeer = callbackCapable === true;
// ... identity forwarded to ccr-ingress:
const identity = { remoteSessionId: sessionId, mcpUrl, parent, spawnDepth, callbackCapable };
// scratch mcp-config header (was Authorization: Bearer ${MA_MCP_WORKER_TOKEN}):
//   already produced by buildMcpConfig on the ma-api side (mcpConfig field) → written verbatim.
```
If the orchestrator hand-builds the header, change it to `{ "X-MA-Peer-Session": "${MA_MCP_SESSION}" }`.

- [ ] **Step 7: Implement `ccr-ingress/src/spawn.mjs:74,77`**:

```js
const { remoteSessionId, mcpUrl } = identity;
// ...
env.MA_MCP_SESSION = remoteSessionId;   // was env.MA_MCP_WORKER_TOKEN = workerToken
```
(`remoteSessionId` is already injected as `CLAUDE_CODE_REMOTE_SESSION_ID` at :75 — reuse it; no new field.)

- [ ] **Step 8: Update rc-bridge + ccr-ingress tests** — `rc-bridge/broker/orchestrator.test.mjs:33,66,106,139` (assert `X-MA-Peer-Session` + no `MA_MCP_WORKER_TOKEN`; `isPeer` via `callbackCapable`); `rc-bridge/engine/work.test.mjs:11-30` (IDENTITY_FIELDS); `ccr-ingress/src/spawn.test.mjs:32,42,51` (`env.MA_MCP_SESSION`).

- [ ] **Step 9: Run all three suites' affected tests**

Run:
```
cd managed-agents-api && bun test test/bridge-peer.test.ts
cd ../rc-bridge && bun test broker/orchestrator.test.mjs engine/work.test.mjs
cd ../ccr-ingress && bun test src/spawn.test.mjs
```
Expected: PASS in all three.

- [ ] **Step 10: Commit** (three repos share one worktree; stage each repo's paths precisely)

```bash
cd /home/xp/src/neighbors/claude-remote-3rd
git add -- managed-agents-api/bridge-driver/index.ts managed-agents-api/routes/server.ts managed-agents-api/test/bridge-peer.test.ts \
  rc-bridge/engine/work.mjs rc-bridge/broker/orchestrator.mjs rc-bridge/engine/work.test.mjs rc-bridge/broker/orchestrator.test.mjs \
  ccr-ingress/src/spawn.mjs ccr-ingress/src/spawn.test.mjs
git commit -- managed-agents-api/bridge-driver/index.ts managed-agents-api/routes/server.ts managed-agents-api/test/bridge-peer.test.ts \
  rc-bridge/engine/work.mjs rc-bridge/broker/orchestrator.mjs rc-bridge/engine/work.test.mjs rc-bridge/broker/orchestrator.test.mjs \
  ccr-ingress/src/spawn.mjs ccr-ingress/src/spawn.test.mjs \
  -m "feat(bridge): explicit callbackCapable peer flag + X-MA-Peer-Session across ma-api/rc-bridge/ccr-ingress"
```

---

## Phase D — delete the secret face

### Task D1: remove `worker-tokens.ts`, revoke wiring, Role-4 assertions, `MA_MCP_SPAWN_DEPTH`

**Files:**
- Delete: `managed-agents-api/mcp/worker-tokens.ts`, `managed-agents-api/test/mcp-worker-tokens.test.ts`
- Modify: `managed-agents-api/mcp/server.ts:329-335` (`onSessionTerminal` drop `revoke`; drop `workerTokens` construction), `routes/server.ts` (drop remaining `workerTokens`/mint imports; drop `MA_MCP_SPAWN_DEPTH` re-inject at ~:801), `cloud-driver/session.ts` (`MA_MCP_SPAWN_DEPTH` line already dropped in A2 — verify none remain)
- Modify: `managed-agents-api/test/mcp-audit.test.ts` (keep the non-secret projection assert; the "never a token" case is now trivially true — keep as a guard)

**Interfaces:**
- Produces: nothing new. Removes `WorkerTokenRegistry`, `createWorkerTokenRegistry`, `.workerTokens` from the face.

- [ ] **Step 1: Grep the blast radius (verify zero live consumers before deleting)**

Run: `cd managed-agents-api && grep -rn "worker-tokens\|workerTokens\|WorkerToken\|MA_MCP_WORKER_TOKEN\|MA_MCP_SPAWN_DEPTH\|\.mint(\|\.revoke(" --include="*.ts" . | grep -v node_modules`
Expected: only the sites this task removes. Triage every hit.

- [ ] **Step 2: Delete the files**

```bash
cd managed-agents-api
git rm mcp/worker-tokens.ts test/mcp-worker-tokens.test.ts
```

- [ ] **Step 3: Remove `onSessionTerminal` revoke + `workerTokens` from `mcp/server.ts`** — the terminal hook becomes:

```ts
const onSessionTerminal = (maSessionId: string): void => {
  quota.release(maSessionId);
  ownership.delete(maSessionId);
  // terminal-revoke is now the resolveCaller status gate (spec §3.1) — no token to revoke.
};
```
Remove `workerTokens` construction, the `import`, and its key from the returned face object.

- [ ] **Step 4: Remove the last mint/spawn-depth remnants in `routes/server.ts`** — delete the reawaken `MA_MCP_SPAWN_DEPTH` re-inject (~:801) and any leftover `mcpFace.workerTokens` reference. `resolveMaxDepth`/`depthCheck` stay (depth still enforced for the benign case).

- [ ] **Step 5: Run the full ma-api suite**

Run: `cd managed-agents-api && bun test`
Expected: PASS (deleted tests gone; no dangling references).

- [ ] **Step 6: Commit**

```bash
cd managed-agents-api
git add -- mcp/server.ts routes/server.ts cloud-driver/session.ts test/mcp-audit.test.ts
git commit -- mcp/worker-tokens.ts test/mcp-worker-tokens.test.ts mcp/server.ts routes/server.ts cloud-driver/session.ts test/mcp-audit.test.ts \
  -m "refactor(ma-api): delete the /mcp secret face (worker-token registry, revoke, MA_MCP_SPAWN_DEPTH)"
```

---

## Phase E — observability enrichment + honest-posture oracle tests

### Task E1: spawn-chain structured audit line + capability-posture white-box tests

**Files:**
- Modify: `managed-agents-api/routes/server.ts:362` (audit consumer — optional structured spawn line)
- Test: `managed-agents-api/test/transparent-id-posture.test.ts` (new)

**Interfaces:**
- Consumes: the existing `observeToolCalls` seam + `runtimeOf`.

- [ ] **Step 1: Write the honest-posture oracle tests** (new file `test/transparent-id-posture.test.ts`) — these prove the SPEC's real posture (§3.3), NOT a false invariant:

```ts
import { test, expect } from "bun:test";
import { resolveCaller, type CallerRuntime } from "../mcp/auth";
const req = (id: string) => new Request("http://x/mcp", { headers: { "x-ma-peer-session": id } });
const rt = (m: Record<string, CallerRuntime>) => (id: string) => m[id];

test("GIVE-UP 1: presenting a shallower sibling sid resets the derived depth (documented, accepted)", () => {
  const runtime = rt({
    root: { depth: 0, tree_id: "T", status: "running", callbackCapable: true },
    leaf: { depth: 3, tree_id: "T", status: "running", callbackCapable: true },
  });
  // A depth-3 worker presenting the depth-0 root's sid resolves to depth 0 — the ceiling is bypassable.
  expect(resolveCaller(req("root"), runtime)).toMatchObject({ depth: 0 });
  // The HARD bound is quota (connection-keyed), asserted in quota tests — not depth. This test documents the give-up.
});

test("status gate: a terminated sid does NOT resolve as a worker (terminal-revoke rebuilt)", () => {
  const runtime = rt({ dead: { depth: 1, tree_id: "T", status: "terminated", callbackCapable: true } });
  expect(resolveCaller(req("dead"), runtime)).toEqual({ kind: "operator" });
});
```

- [ ] **Step 2: Run to verify (they should PASS against the A1 implementation — they encode the accepted posture, not a regression)**

Run: `cd managed-agents-api && bun test test/transparent-id-posture.test.ts`
Expected: PASS.

- [ ] **Step 3: (Optional) enrich the spawn-chain audit** — in the `observeToolCalls` consumer, when the tool is `spawn_peer`, log a structured `{ parent_session, child_session, tree_id, depth }` line. Trust level is "claimed/forgeable" (comment it, per §3.5).

- [ ] **Step 4: Commit**

```bash
cd managed-agents-api
git add -- test/transparent-id-posture.test.ts routes/server.ts
git commit -- test/transparent-id-posture.test.ts routes/server.ts \
  -m "test(ma-api): white-box oracle for the transparent-id honest posture (depth give-up, status gate)"
```

---

## Phase F — docs + ADR

### Task F1: new ADR, ADR-039/041 + bridge-spec annotations, README rewrite, S5 spec status

**Files:**
- Create: `docs/decisions/2026-07-11-ma-transparent-peer-identity.md` (new ADR)
- Modify: `docs/decisions/2026-07-08-ma-native-s5-worker-identity-peer-comms.md` (superseded-in-part note on the D2 machine-secret paragraphs)
- Modify: `docs/decisions/2026-07-08-ma-native-b-rc-bridge-peer.md` (ADR-041, superseded-in-part), `docs/specs/2026-07-08-ma-native-b-rc-bridge-peer.md` (bridge spec)
- Modify: `docs/specs/2026-07-05-ma-native-worker-identity-peer-comms.md` (S5 spec status pointer), `docs/specs/2026-07-11-ma-transparent-peer-identity.md` (Draft → Accepted)
- Modify: `managed-agents-api/README.md:59,73,75,100,101,104` (rewrite token-derived identity narrative + env table)

- [ ] **Step 1: Write the new ADR** — record the decision, the two user rulings (B1 depth-bypass accepted → quota bound; m4 loopback-exempt gate), cite the ADR-039 memo, supersede ADR-039 §D2 while preserving D1. Bilingual, English first (match `docs/decisions/` convention).

- [ ] **Step 2: Annotate the superseded records** — add a top-of-file "**Superseded in part** by [new ADR]" note to ADR-039 (the D2 machine-secret paragraphs) + ADR-041 + the bridge spec. Do NOT delete content (`dont-lose-history`).

- [ ] **Step 3: Rewrite `managed-agents-api/README.md`** — lines :59/:73/:75 (token-derived identity prose → transparent-id), env table :100 ("derived from the worker's token identity" → "the worker's own ma id"), :101 (`MA_MCP_WORKER_TOKEN` → `MA_MCP_SESSION`), :104 ("never a token" → the non-secret note). Check `rc-bridge/README.md` / `ccr-ingress/README.md` for `MA_MCP_WORKER_TOKEN`.

- [ ] **Step 4: Flip the spec status** — `docs/specs/2026-07-11-ma-transparent-peer-identity.md` Draft → **Accepted ✓ implemented**; add the S5-spec status pointer.

- [ ] **Step 5: Commit**

```bash
cd /home/xp/src/neighbors/claude-remote-3rd
git add -- docs/decisions/2026-07-11-ma-transparent-peer-identity.md docs/decisions/2026-07-08-ma-native-s5-worker-identity-peer-comms.md docs/decisions/2026-07-08-ma-native-b-rc-bridge-peer.md docs/specs/2026-07-08-ma-native-b-rc-bridge-peer.md docs/specs/2026-07-05-ma-native-worker-identity-peer-comms.md docs/specs/2026-07-11-ma-transparent-peer-identity.md managed-agents-api/README.md
git commit -- <same paths> -m "docs(ma-api): ADR + supersede notes + README for transparent peer identity"
```

---

## Phase G — live E2E acceptance (billed, real claude)

### Task G1: real-claude callback with the transparent id + custom-header interpolation probe

**Files:**
- Modify: `managed-agents-api/test/s5-callback-xagent.live.test.ts`, `test/bridge-peer-callback.live.test.ts`, `test/reawaken.live.test.ts`, `test/s5-meshjoin.live.test.ts` (assert `MA_MCP_SESSION` + transparent callback works)
- Create/Modify: a billed probe asserting `X-MA-Peer-Session: ${MA_MCP_SESSION}` actually interpolates + arrives (MINOR-10 — only `Authorization` `${VAR}` was ever probed)

**Isolation:** run with an independent `CLAUDE_CONFIG_DIR` + a test intercom namespace; billed real-backend E2E is pre-authorized (repo CLAUDE.md) — run judiciously, don't re-burn budget.

- [ ] **Step 1: Update the live tests** — the live callback harness MUST use a real `Bun.serve({fetch: app.fetch})` so `server.requestIP` is non-null (a bare `app.fetch(req)` harness yields peer=null and defeats the gate exemption — see `bridge-peer-callback.live.test.ts:108`). Assert a real worker calls back `spawn_peer` in its own tree presenting `X-MA-Peer-Session`, and reawaken survives with the stable id.

- [ ] **Step 2: The custom-header interpolation probe** — assert claude actually interpolates `${MA_MCP_SESSION}` inside a NON-`Authorization` header value and the server receives it. Do NOT assume header-name-independence.

- [ ] **Step 3: Run the live suite (billed, isolated)**

Run: `cd managed-agents-api && MA_INJECT_REMOTE_IDENTITY=1 CLAUDE_CONFIG_DIR=<test-dir> bun test test/*.live.test.ts`
Expected: PASS — real worker reachable, callback drives its tree, header arrives.

- [ ] **Step 4: Commit**

```bash
cd managed-agents-api
git add -- test/s5-callback-xagent.live.test.ts test/bridge-peer-callback.live.test.ts test/reawaken.live.test.ts test/s5-meshjoin.live.test.ts
git commit -- <same paths> -m "test(ma-api): live acceptance for transparent-id callback + custom-header interpolation probe"
```

---

## Self-Review (completed inline)

- **Spec coverage:** §3.1 → A1; §3.2 → A2 (header) + B1 (gate); §3.3 give-ups → E1 posture tests + F1 ADR; §3.4 deletion → D1; §3.5 audit → E1; §3.6 authz seam → **see note below**; §4a bridge → C1; §5 tests → threaded per task + G1; §6 docs → F1; §7 roadmap → F1 ADR. §8 record-not-adopted → F1 ADR.
- **§3.6 no-op authz seam:** deliberately NOT its own task — per §3.6's anti-dead-code clause, the implementer decides during A1/B1 whether the thin `checkAdditionalAuthz(req)` always-pass seam earns its keep vs. a pure doc reservation of the header name; if in doubt, surface to the user (do NOT silently add dead code). Flagged here so it is a conscious call, not a silent drop.
- **Placeholder scan:** no TBD/TODO left except the deliberate §3.6 decision-point above.
- **Type consistency:** `maPeerSession` (opts) / `MA_MCP_SESSION` (env) / `X-MA-Peer-Session` (header) / `callbackCapable` (bridge field) / `runtimeOf`+`CallerRuntime` (seam) used consistently across A1/A2/B1/C1/D1.
