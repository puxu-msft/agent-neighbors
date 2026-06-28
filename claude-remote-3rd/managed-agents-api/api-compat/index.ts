// api-compat/index.ts — the version-negotiation seam. Routes/engine speak the
// 2026-04 canonical model only; this is the ONE place that maps non-canonical
// request/response shapes to/from it, dispatched on the anthropic-beta header.
// Today: identity. A version branch is added by register() only when a real client
// chokes — never a pre-enumerated matrix (ADR-009/010).
type Mapper = { toCanonical: (req: any) => any; fromCanonical: (res: any) => any };
const identity: Mapper = { toCanonical: (r) => r, fromCanonical: (r) => r };
const registry = new Map<string, Mapper>();

export function register(version: string, mapper: Mapper) { registry.set(version, mapper); }
export function negotiate(beta: string | null | undefined): Mapper {
  return (beta && registry.get(beta)) || identity;
}
