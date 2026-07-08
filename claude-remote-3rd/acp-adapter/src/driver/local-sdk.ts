import {
  query,
  forkSession,
  getSessionMessages,
  type CanUseTool,
  type McpServerConfig,
  type ModelInfo,
  type Options,
} from "@anthropic-ai/claude-agent-sdk";
import { RequestError } from "@agentclientprotocol/sdk";
import type { SdkMessage } from "../reducer/types.ts";
import type { CreateQueryParams, LongLivedQuery, QueryFactory } from "../consumer.ts";
import { claudeBuildFromInit, driftWarning, isBuildDrift } from "../version.ts";
import { readShimConfig, type ShimConfig } from "../shim/config.ts";
import { createJsonlSink } from "../shim/emit.ts";
import { createMemorySink, type ShimFrameSink } from "../shim/sink.ts";
import { shimQueryOptions } from "../shim/wire.ts";
import type { Driver, RunTurnParams } from "./types.ts";

/** The SDK functions the local driver depends on — injectable so tests can spy/stub. */
export interface AgentSdk {
  query: typeof query;
  forkSession: typeof forkSession;
  getSessionMessages: typeof getSessionMessages;
}

export const defaultAgentSdk: AgentSdk = { query, forkSession, getSessionMessages };

/** The resolved Form-B hybrid tap context, built ONCE per factory when (and only when) the
 *  master switch `CLAUDE_ACP_SHIM=on`. `undefined` = off = zero cost, byte-identical. */
interface ShimContext {
  cfg: ShimConfig;
  sink: ShimFrameSink;
  log: (m: string) => void;
}

/** Open Form-B capture sinks awaiting a final flush/close at process exit (A2, durability).
 *  A single `exit` listener drains ALL of them (regardless of how many factories were
 *  built), so we never accumulate one listener per factory. `createJsonlSink.close()` does
 *  its `fsyncSync`+`closeSync` synchronously, so it is safe to invoke from the sync-only
 *  `exit` handler; the returned promise is intentionally not awaited there. */
const openShimSinks = new Set<ShimFrameSink>();
let shimExitHookInstalled = false;
function closeSinkAtExit(sink: ShimFrameSink): void {
  openShimSinks.add(sink);
  if (shimExitHookInstalled) {
    return;
  }
  shimExitHookInstalled = true;
  process.once("exit", () => {
    for (const s of openShimSinks) {
      void s.close(); // sync fsync+close under the hood — final durability at teardown
    }
  });
}

/**
 * Resolve the Form-B hybrid tap context from the process env — but ONLY when the master
 * switch is on. This gate is load-bearing: `readShimConfig` FAIL-CLOSES on a stale
 * `CLAUDE_ACP_SHIM_CAPTURE=frames` with no `OUT`, so an off run must not parse config at
 * all (else a leftover capture env would crash a SHIM=off session). Off ⇒ `undefined`,
 * and the query options pass through untouched (identity).
 */
function resolveShimContext(): ShimContext | undefined {
  if (process.env.CLAUDE_ACP_SHIM !== "on") {
    return undefined;
  }
  const cfg = readShimConfig(process.env);
  // Diagnostics go to the engine log (stderr) — NEVER the ACP wire, and never frame `raw`.
  const log = (m: string): void => {
    console.error(m);
  };
  const sink: ShimFrameSink =
    cfg.out !== undefined
      ? createJsonlSink({ out: cfg.out, rotateBytes: cfg.rotateBytes, retain: cfg.retain })
      : createMemorySink();
  // The sink is factory-lifetime (shared across this factory's sessions); nothing else
  // closes it, so register the final flush/close at process exit (A2 — the capture file's
  // last fsync would otherwise never run in the long-lived hybrid daemon).
  closeSinkAtExit(sink);
  return { cfg, sink, log };
}

/**
 * The LONG-LIVED local backend factory (Phase C): builds ONE `sdk.query({ prompt:
 * <the streaming input>, options })` per session and adapts the SDK `Query` to the
 * {@link LongLivedQuery} the consumer drains. The `prompt` is an async-iterable (the
 * session's `Pushable`), which is what makes the control methods (`interrupt`/`close`)
 * exist. `extraArgs:{"replay-user-messages":""}` echoes each pushed user message so
 * the consumer can correlate output to its turn; `includePartialMessages` streams
 * deltas. `initializationResult()` is awaited so a resume-not-found surfaces as
 * `resourceNotFound` at query creation (not mid-stream). The `next()` wrapper taps the
 * first `system:init` for the build-drift warning + forwards the SDK-reported
 * `session_id` (reconciliation, so recreation resumes the right transcript).
 *
 * `mcpServers` (optional) is the operator-locked web-search server(s), env-derived at
 * front-end startup and threaded via `ServerHooks`; when set it is spread into the query
 * options so the model can call `mcp__websearch__web_search`. `undefined` (the default,
 * and the managed-agents path) = byte-identical to before this feature.
 */
export function createLocalQueryFactory(
  sdk: AgentSdk = defaultAgentSdk,
  mcpServers?: Record<string, McpServerConfig>,
): QueryFactory {
  // Form-B hybrid tap context — resolved ONCE, and ONLY when CLAUDE_ACP_SHIM=on (off = zero
  // cost, and config is not even parsed so a stale capture env can't fail-close an off run).
  const shim = resolveShimContext();
  return async (params: CreateQueryParams): Promise<LongLivedQuery> => {
    // Escape hatch: honor CLAUDE_CODE_EXECUTABLE by threading it into
    // `pathToClaudeCodeExecutable`. The SDK never reads CLAUDE_CODE_EXECUTABLE or PATH itself; it
    // resolves its native `claude` via `require.resolve(import.meta.url)` of its own
    // `@anthropic-ai/claude-agent-sdk-<platform>` optional dep (under bun that also consults bun's
    // global install cache / auto-install, so a copied bundle usually resolves claude on its own).
    // Unset ⇒ that default resolution is untouched (zero behavior change); set ⇒ the SDK's
    // `if(!pathToClaudeCodeExecutable)` guard is skipped and our path wins — an override to pin a
    // specific claude, run offline, or serve a plain-node run that lacks the bun-cache fallback.
    // Orthogonal to the hybrid tap: when CLAUDE_ACP_SHIM=on, `shimQueryOptions` installs
    // `spawnClaudeCodeProcess` (D7 seam) and composes with — does not delete — this field;
    // the shim's own child-env sanitize strips CLAUDE_CODE_EXECUTABLE in the SPAWNED child
    // (§9.4, recursion guard), a different process from this agent, so no conflict here.
    const claudeExe = process.env.CLAUDE_CODE_EXECUTABLE;
    const base: Options = {
      cwd: params.cwd,
      ...(params.firstCreate ? { sessionId: params.sessionId } : { resume: params.resume }),
      ...(params.resumeSessionAt !== undefined ? { resumeSessionAt: params.resumeSessionAt } : {}),
      ...(params.model !== undefined ? { model: params.model } : {}),
      ...(claudeExe ? { pathToClaudeCodeExecutable: claudeExe } : {}),
      includePartialMessages: true,
      canUseTool: params.canUseTool as unknown as CanUseTool,
      abortController: params.abort,
      ...(params.env !== undefined ? { env: params.env } : {}),
      ...(mcpServers ? { mcpServers } : {}),
      extraArgs: { "replay-user-messages": "" },
    };
    // When the hybrid tap is on, thread the operator-locked wire (installs our
    // spawnClaudeCodeProcess, leaves base.env intact). Off ⇒ `base` unchanged by identity.
    // No client-supplied options surface exists in this path today, so `clientMeta` is
    // undefined; the operator-lock is present and tested for when one is wired.
    const options = shim ? shimQueryOptions(base, shim.cfg, undefined, shim.sink, shim.log) : base;
    const q = sdk.query({
      prompt: params.input as never,
      options,
    });

    try {
      const init = await q.initializationResult();
      // Phase E A2: forward the available model list (known only now, after the first
      // spawn — D6 defers the spawn to the first prompt) so the manager can advertise
      // the "model" config option late. `initializationResult()` is typed `unknown` on
      // our LongLivedQuery surface; the SDK's real shape is SDKControlInitializeResponse
      // with `models: ModelInfo[]`.
      const models = (init as { models?: ModelInfo[] } | undefined)?.models;
      if (params.onModelsAvailable && Array.isArray(models)) {
        params.onModelsAvailable(models);
      }
    } catch (error) {
      // A resume against a session id the SDK doesn't know → ACP resourceNotFound
      // (only when we were resuming; a first-create failure is a real error).
      const msg = error instanceof Error ? error.message : String(error);
      if (
        !params.firstCreate &&
        (msg.includes("No conversation found with session ID") ||
          msg.includes("Query closed before response received"))
      ) {
        throw RequestError.resourceNotFound(params.sessionId);
      }
      throw error;
    }

    let sessionIdReported = false;
    let driftChecked = false;
    const tap = (msg: SdkMessage): void => {
      const m = msg as SdkMessage & {
        subtype?: string;
        session_id?: string;
        claude_code_version?: unknown;
      };
      // Reconcile the SDK-reported session id from the FIRST message that carries one.
      // Read it from ANY message type (stock parity, acp-agent.ts) — robust even if
      // `initializationResult()` consumes the `system:init` frame so it never reaches
      // this tap; otherwise a fork right after the first prompt would fail (no sdkSessionId).
      if (!sessionIdReported && typeof m.session_id === "string") {
        sessionIdReported = true;
        params.onSessionId?.(m.session_id);
      }
      // The build-drift warning needs `claude_code_version`, which only `system:init` carries.
      if (!driftChecked && m.type === "system" && m.subtype === "init") {
        driftChecked = true;
        warnOnBuildDrift(claudeBuildFromInit(m));
      }
    };

    return {
      async next(): Promise<IteratorResult<SdkMessage, void>> {
        const r = (await q.next()) as IteratorResult<SdkMessage, void>;
        if (!r.done && r.value) {
          tap(r.value);
        }
        return r;
      },
      interrupt: () => q.interrupt(),
      setModel: (model) => q.setModel(model),
      close: () => q.close(),
      initializationResult: () => q.initializationResult(),
    };
  };
}

/**
 * The local execution backend: drives `@anthropic-ai/claude-agent-sdk` in-process. This is the
 * extraction of the former inline `sdk.query(...)` + `tapSessionId` block — behaviourally identical,
 * so the existing session/turn/reducer tests stay green. (Per-turn model, kept for the legacy path
 * and the driver-level tests; the production local path now uses {@link createLocalQueryFactory}.)
 */
export function createLocalSdkDriver(sdk: AgentSdk = defaultAgentSdk): Driver {
  return {
    runTurn(params: RunTurnParams): AsyncIterable<SdkMessage> {
      const q = sdk.query({
        prompt: params.prompt,
        options: {
          cwd: params.cwd,
          ...(params.firstPrompt
            ? { sessionId: params.sessionId }
            : { resume: params.sdkSessionId }),
          ...(!params.firstPrompt && params.resumeSessionAt !== undefined
            ? { resumeSessionAt: params.resumeSessionAt }
            : {}),
          abortController: params.abort,
          canUseTool: params.resolvePermission as unknown as CanUseTool,
        },
      });
      return tapSessionId(q, params.onSessionId);
    },
    forkSession: (sdkSessionId, opts) => sdk.forkSession(sdkSessionId, opts),
    getSessionMessages: (sdkSessionId, opts) =>
      sdk.getSessionMessages(sdkSessionId, opts) as unknown as Promise<unknown[]>,
  };
}

/** Pass SDK messages through, capturing the session id from system:init for resume + warning once on a claude build drift. */
async function* tapSessionId(
  q: AsyncIterable<unknown>,
  onSessionId: (id: string) => void,
): AsyncIterable<SdkMessage> {
  for await (const raw of q) {
    const msg = raw as SdkMessage & { session_id?: string; claude_code_version?: unknown };
    if (msg.type === "system" && msg.subtype === "init") {
      if (typeof msg.session_id === "string") onSessionId(msg.session_id);
      warnOnBuildDrift(claudeBuildFromInit(msg));
    }
    yield msg;
  }
}

let warnedDrift = false;
/** Warn once (to stderr — never the ACP wire) if the live claude build drifted. */
function warnOnBuildDrift(build: string | undefined): void {
  if (!warnedDrift && build !== undefined && isBuildDrift(build)) {
    warnedDrift = true;
    console.error(driftWarning(build));
  }
}
