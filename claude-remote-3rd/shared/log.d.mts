// Type surface for the zero-dependency shared logger (so the TS pillars get checking on field names).
export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(extra: Record<string, unknown>): Logger;
}
export function createLogger(component: string, bound?: Record<string, unknown>): Logger;
export function newRequestId(): string;
