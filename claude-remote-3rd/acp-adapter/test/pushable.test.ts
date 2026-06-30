import { describe, expect, it } from "bun:test";
import { Pushable } from "../src/pushable.ts";

// Behaviour of the streaming input bridge — the four races the consumer relies on:
// push-before-consume, consume-before-push, end-drains-waiters, backlog-before-done.

async function collect<T>(it: AsyncIterable<T>, n: number): Promise<T[]> {
  const out: T[] = [];
  for await (const v of it) {
    out.push(v);
    if (out.length >= n) break;
  }
  return out;
}

describe("Pushable", () => {
  it("delivers items pushed BEFORE consumption, in FIFO order", async () => {
    const p = new Pushable<number>();
    p.push(1);
    p.push(2);
    p.push(3);
    expect(await collect(p, 3)).toEqual([1, 2, 3]);
  });

  it("resolves a waiting consumer when an item is pushed AFTER next()", async () => {
    const p = new Pushable<string>();
    const it = p[Symbol.asyncIterator]();
    const pending = it.next(); // no item yet → pends
    p.push("hello");
    expect(await pending).toEqual({ value: "hello", done: false });
  });

  it("end() resolves a waiting consumer as done", async () => {
    const p = new Pushable<number>();
    const it = p[Symbol.asyncIterator]();
    const pending = it.next();
    p.end();
    expect(await pending).toEqual({ value: undefined, done: true });
  });

  it("drains the queued backlog BEFORE reporting done (late end() strands nothing)", async () => {
    const p = new Pushable<number>();
    p.push(10);
    p.push(20);
    p.end();
    const it = p[Symbol.asyncIterator]();
    expect(await it.next()).toEqual({ value: 10, done: false });
    expect(await it.next()).toEqual({ value: 20, done: false });
    expect(await it.next()).toEqual({ value: undefined, done: true });
  });

  it("reports done immediately once ended and empty", async () => {
    const p = new Pushable<number>();
    p.end();
    const it = p[Symbol.asyncIterator]();
    expect(await it.next()).toEqual({ value: undefined, done: true });
  });

  it("ignores a push AFTER end — a closed stream stays closed", async () => {
    const p = new Pushable<number>();
    const it = p[Symbol.asyncIterator]();
    const pending = it.next(); // waiter pending
    p.end(); // resolves the waiter as done
    expect(await pending).toEqual({ value: undefined, done: true });
    p.push(99); // post-end push must be ignored, not delivered later
    expect(await it.next()).toEqual({ value: undefined, done: true });
  });

  it("resolves multiple concurrent waiters in FIFO order", async () => {
    const p = new Pushable<number>();
    const it = p[Symbol.asyncIterator]();
    const a = it.next(); // first waiter
    const b = it.next(); // second waiter
    p.push(1);
    p.push(2);
    expect(await a).toEqual({ value: 1, done: false });
    expect(await b).toEqual({ value: 2, done: false });
  });
});
