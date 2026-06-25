import { claudeToMa, maToClaudeStdin } from "./translate";
import type { MaEvent, PartialMaEvent, InboundEvent } from "./types";

export type SessionOpts = {
  id: string;
  argv: string[];
  idGen: (p: "sevt") => string;
  now: () => string;
  onEvent: (e: MaEvent) => void;
};

export class Session {
  private child?: ReturnType<typeof Bun.spawn>;
  private stopped = false;
  private terminated = false;
  constructor(private opts: SessionOpts) {}

  start() {
    this.child = Bun.spawn(this.opts.argv, { stdin: "pipe", stdout: "pipe", stderr: "inherit", env: { ...process.env } });
    this.pump().catch((err) => this.fail(String(err)));
    this.watchExit();
  }

  private async watchExit() {
    const code = await this.child!.exited;
    if (this.stopped || this.terminated) return;
    if (code !== 0) this.fail(`claude exited with code ${code}`);
    else this.terminate();
  }

  private async pump() {
    const stream = this.child!.stdout as ReadableStream<Uint8Array>;
    const reader = stream.getReader();
    const dec = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let parsed: any;
          try { parsed = JSON.parse(line); } catch { continue; }
          for (const ev of claudeToMa(parsed)) this.emit(ev);
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  async send(event: InboundEvent) {
    if (event.type === "interrupt" || event.type === "user.interrupt") {
      this.child?.kill("SIGINT");
      // Interrupt leaves the agent idle and ready for the next user message — semantically an
      // ended turn. `end_turn` is the only stop_reason union member (end_turn | requires_action |
      // retries_exhausted) that fits; there is no "interrupted" member, so we must not invent one.
      this.emit({ type: "session.status_idle", stop_reason: { type: "end_turn" } });
      return;
    }
    const line = maToClaudeStdin(event);
    if (line == null) return;
    if (!this.child) throw new Error("session not started");
    this.emit({ type: "session.status_running" });
    this.child.stdin.write(new TextEncoder().encode(line));
    await this.child.stdin.flush();
  }

  private emit(partial: PartialMaEvent) {
    const ev: MaEvent = { id: this.opts.idGen("sevt"), processed_at: this.opts.now(), ...partial };
    this.opts.onEvent(ev);
  }

  private fail(message: string) {
    if (this.terminated || this.stopped) return;
    this.emit({ type: "session.error", message });
    this.terminate();
  }

  private terminate() {
    if (this.terminated) return;
    this.terminated = true;
    this.emit({ type: "session.status_terminated" });
  }

  stop() { this.stopped = true; this.child?.kill(); }
}
