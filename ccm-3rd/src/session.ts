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
  constructor(private opts: SessionOpts) {}

  start() {
    this.child = Bun.spawn(this.opts.argv, { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    this.pump();
  }

  private async pump() {
    const stream = this.child!.stdout as ReadableStream<Uint8Array>;
    const reader = stream.getReader();
    const dec = new TextDecoder();
    let buf = "";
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
  }

  async send(event: InboundEvent) {
    if (event.type === "interrupt" || event.type === "user.interrupt") {
      this.child?.kill("SIGINT");
      this.emit({ type: "session.status_idle", stop_reason: { type: "interrupted", event_ids: [] } });
      return;
    }
    const line = maToClaudeStdin(event);
    if (line == null) return;
    this.emit({ type: "session.status_running" });
    this.child!.stdin.write(new TextEncoder().encode(line));
    await this.child!.stdin.flush();
  }

  private emit(partial: PartialMaEvent) {
    const ev: MaEvent = { id: this.opts.idGen("sevt"), processed_at: this.opts.now(), ...partial };
    this.opts.onEvent(ev);
  }

  stop() { this.child?.kill(); }
}
