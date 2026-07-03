// Type declarations for shared/redis/conn.mjs so managed-agents-api's TypeScript imports are typed
// (the .mjs itself is plain JS shared by rc-bridge too). Mirror of the runtime exports.

/** A minimal node-redis-compatible client surface used by MA (via the vendored bun shim). */
export interface RedisLike {
  sendCommand(args: string[]): Promise<unknown>;
  get(k: string): Promise<string | null>;
  set(k: string, v: string, opts?: { EX?: number; PX?: number; NX?: boolean; XX?: boolean }): Promise<unknown>;
  del(k: string | string[]): Promise<number>;
  publish(channel: string, message: string): Promise<number>;
  subscribe(channel: string, listener: (message: string, channel: string) => void): Promise<unknown>;
  unsubscribe(channel?: string): Promise<unknown>;
  duplicate(): RedisLike;
  connect(): Promise<RedisLike>;
  quit(): Promise<void>;
  scanIterator(opts?: { MATCH?: string; COUNT?: number; TYPE?: string }): AsyncIterable<string>;
}

export function redisUrl(): string;
export function maRedisEnabled(): boolean;
export function getRedisClient(): Promise<RedisLike>;
export function getSubscriberClient(): Promise<RedisLike>;
export function closeRedis(): Promise<void>;
export function flushPrefix(prefix: string): Promise<void>;
export function __resetClient(): void;
