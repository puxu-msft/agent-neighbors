import type { SessionObj, WorkerConfigMode } from "./types";

/** The parsed shape of a cloud session's metadata["ma:runtime"] JSON string. Every field is optional
 *  and read best-effort: a non-cloud session (no ma:runtime), an absent key, or a malformed value
 *  yields {}. `config_dir`/`mode` are persisted at create so S2 reawaken re-spawns with the SAME dir
 *  (reading them back rather than recomputing — `mode` comes from process.env at request time, so a
 *  restart/env-change would resolve a DIFFERENT dir and a --resume would miss the transcript). The
 *  `hibernated`/`hibernated_at` flag is the internal S2 hibernate marker (wire status stays "idle"). */
export type Runtime = {
  claude_session_id?: string;
  cwd?: string | null;
  spawn_mode?: string | null;
  config_dir?: string | null;
  mode?: WorkerConfigMode | string;
  hibernated?: boolean;
  hibernated_at?: string | null;
  // Transparent-id — the NON-SECRET callback-identity tuple, persisted for a callback-capable peer. The
  // callback credential is the peer's OWN ma id (non-secret; resolved server-side via runtimeOf), so nothing
  // secret lands here. `tree_id` present ⟺ the peer is callback-capable, so BOTH reawaken spawn sites re-inject
  // on `tree_id != null` (no re-mint — the id is stable). `parent` is the spawning worker's id or the
  // `operator` marker (A7h); `depth` is the peer's own derived depth (the authoritative source resolveCaller
  // reads). `tree_id` is a per-peer uuid at the tree root (a worker-spawned peer INHERITS its caller's).
  parent?: string | null;
  depth?: number;
  tree_id?: string;
  // S5 B (§4.2) — the peer's spawn permission_mode (e.g. "bypassPermissions"), persisted for a
  // callback-capable peer. Load-bearing for a bridge peer: the bridge dispatch reads it onto the work item
  // (as of Task 3.2) so the out-of-process worker's spawn argv carries the same permission posture (§4.4).
  // Absent for a pre-B session or a /v1 create with no permission_mode.
  permission_mode?: string | null;
};

/** Parse a SessionObj's metadata["ma:runtime"] string into a Runtime. Tolerant: an absent key, a
 *  non-string value, or malformed JSON all yield {} (never throws — callers read best-effort). */
export function readRuntime(obj: SessionObj): Runtime {
  const raw = obj.metadata?.["ma:runtime"];
  if (typeof raw !== "string") return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Runtime) : {};
  } catch {
    return {};
  }
}

/** Return a NEW SessionObj whose metadata["ma:runtime"] carries hibernated:true + hibernated_at,
 *  preserving every other runtime field and every other metadata key. Immutable: the input is
 *  untouched. The value stays a JSON STRING (SDK-faithful wire — no top-level SessionObj field). */
export function markHibernated(obj: SessionObj, now: string): SessionObj {
  return writeRuntime(obj, { ...readRuntime(obj), hibernated: true, hibernated_at: now });
}

/** Return a NEW SessionObj with the hibernate flag cleared (hibernated + hibernated_at removed),
 *  preserving every other runtime field and metadata key. Immutable; value stays a JSON string. */
export function markAwake(obj: SessionObj): SessionObj {
  const { hibernated: _h, hibernated_at: _ha, ...rest } = readRuntime(obj);
  return writeRuntime(obj, rest);
}

/** S5 B (§4.2a) — reconcile a bridge worker's self-assigned claude session-id into ma:runtime, FIRST-NON-NULL
 *  WINS: writes `claudeSessionId` only when the current value is null/absent, so a second (or different) init
 *  never overwrites the first (BP9 idempotence). Returns the SAME object reference when already set (a no-op the
 *  caller can detect by identity) or a NEW object with the id written (immutable, value stays a JSON string). */
export function reconcileClaudeSessionId(obj: SessionObj, claudeSessionId: string): SessionObj {
  const rt = readRuntime(obj);
  if (rt.claude_session_id) return obj; // first-non-null wins — never overwrite a reconciled id
  return writeRuntime(obj, { ...rt, claude_session_id: claudeSessionId });
}

/** Re-stringify a Runtime back under metadata["ma:runtime"], returning a NEW SessionObj (immutable). */
function writeRuntime(obj: SessionObj, rt: Runtime): SessionObj {
  return { ...obj, metadata: { ...obj.metadata, "ma:runtime": JSON.stringify(rt) } };
}
