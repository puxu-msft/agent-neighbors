/**
 * A pushable async-iterable: bridges a push-based producer to an async-iterator
 * consumer. The long-lived per-session `query()` takes its input as an
 * `AsyncIterable<SDKUserMessage>`; each `prompt()` pushes a message onto this and
 * the SDK drains it via `for await`. Ported from the stock adapter's `utils.ts`
 * (Apache-2.0), trimmed of its `Logger` dependency.
 *
 * Semantics: FIFO. A `push` with a waiting consumer resolves it directly; otherwise
 * it queues. `end()` drains any waiting consumers as `done` and makes all future
 * `next()` calls return `done` AFTER the queued backlog is exhausted. A `push` AFTER
 * `end()` is ignored (a closed stream stays closed) — the real gate against pushing
 * onto a dead stream is the session-layer husk-guard; this just keeps the bridge clean.
 */
export class Pushable<T> implements AsyncIterable<T> {
  private queue: T[] = [];
  private resolvers: Array<(value: IteratorResult<T>) => void> = [];
  private done = false;

  push(item: T): void {
    if (this.done) {
      return; // closed stream ignores further pushes
    }
    const resolve = this.resolvers.shift();
    if (resolve) {
      resolve({ value: item, done: false });
    } else {
      this.queue.push(item);
    }
  }

  end(): void {
    this.done = true;
    let resolve: ((value: IteratorResult<T>) => void) | undefined;
    while ((resolve = this.resolvers.shift()) !== undefined) {
      resolve({ value: undefined as never, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        // Backlog drains before `done` — a late end() never strands queued items.
        if (this.queue.length > 0) {
          return Promise.resolve({ value: this.queue.shift() as T, done: false });
        }
        if (this.done) {
          return Promise.resolve({ value: undefined as never, done: true });
        }
        return new Promise<IteratorResult<T>>((resolve) => {
          this.resolvers.push(resolve);
        });
      },
    };
  }
}
