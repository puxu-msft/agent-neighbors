// A typed, HTTP-mappable error thrown from SHARED mint/validation paths (e.g. `mintAgent`'s max-20 skills
// check) that are reused by BOTH the /v1 REST routes AND the /mcp tool handlers. Throwing one carrier lets a
// single validation site reject uniformly across both faces (no route-only check an MCP peer could bypass —
// spec A review J2):
//   - the /v1 route catches it → maps to `ERR(status, type, message)` (the same `{type:"error",error:{…}}`
//     envelope every other 400/404/409 produces);
//   - the /mcp tool handler's existing try/catch surfaces `.message` as `[<tool> failed] …` tool-error text.
// It carries the SDK error `type` (e.g. "invalid_request_error") + the HTTP `status` alongside the message so
// the /v1 mapping stays wire-faithful rather than collapsing every throw to a generic 500.
export class ApiError extends Error {
  readonly status: number;
  readonly type: string;
  constructor(status: number, type: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.type = type;
  }
}
