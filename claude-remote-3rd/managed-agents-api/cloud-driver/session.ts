import { claudeToMa, maToClaudeStdin } from "./translate";
import type { MaEvent, PartialMaEvent, InboundEvent } from "../core/types";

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
  /** MA event-id (of the agent.tool_use) -> the pending permission gate (claude request_id to answer + the tool input). */
  private pending = new Map<string, { requestId: string; input: Record<string, unknown> }>();
  /** claude tool_use id (toolu_…) -> MA agent.tool_use event id (sevt_…), for tool_result + requires_action correlation. */
  private toolMap = new Map<string, string>();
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
          this.handleLine(parsed);
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  async send(event: InboundEvent) {
    if (event.type === "interrupt" || event.type === "user.interrupt") {
      this.child?.kill("SIGINT");
      // Drop any open permission gates — the child is gone, so a later confirmation must not write to a dead pipe.
      this.pending.clear();
      this.toolMap.clear();
      // Interrupt leaves the agent idle and ready for the next user message — semantically an ended turn. `end_turn` is the only stop_reason union member (end_turn | requires_action | retries_exhausted) that fits; there is no "interrupted" member, so we must not invent one.
      this.emit({ type: "session.status_idle", stop_reason: { type: "end_turn" } });
      return;
    }
    if (event.type === "user.tool_confirmation") {
      await this.resolveConfirmation(event);
      return;
    }
    const line = maToClaudeStdin(event);
    if (line == null) return;
    if (!this.child) throw new Error("session not started");
    this.emit({ type: "session.status_running" });
    this.child.stdin.write(new TextEncoder().encode(line));
    await this.child.stdin.flush();
  }

  private emit(partial: PartialMaEvent): string {
    const ev: MaEvent = { id: this.opts.idGen("sevt"), processed_at: this.opts.now(), ...partial };
    this.opts.onEvent(ev);
    return ev.id;
  }

  /** Process one parsed claude stdout line: gate permission control_requests; else translate + correlate ids. */
  private handleLine(parsed: any): void {
    if (parsed?.type === "control_request" && parsed.request?.subtype === "can_use_tool") {
      this.handleCanUseTool(parsed);
      return;
    }
    for (const ev of claudeToMa(parsed)) this.emitCorrelated(ev);
  }

  /** Emit a translated event, maintaining the claude-tool-id -> MA-event-id map so tool_result and requires_action reference the agent.tool_use *event* id (the oracle's `tool_use_id`), not the claude toolu_ id. */
  private emitCorrelated(ev: PartialMaEvent): void {
    if (ev.type === "agent.tool_use") {
      const { id: claudeToolId, ...rest } = ev as any; // `id` carries the claude block id (toolu_); strip so emit stamps a sevt_ event id
      // Don't double-emit: a control_request may have already synthesized + mapped this tool (out-of-order arrival).
      if (typeof claudeToolId === "string" && this.toolMap.has(claudeToolId)) return;
      const eventId = this.emit(rest);
      if (typeof claudeToolId === "string") this.toolMap.set(claudeToolId, eventId);
      return;
    }
    if (ev.type === "agent.tool_result") {
      const claudeToolId = (ev as any).tool_use_id;
      this.emit({ ...ev, tool_use_id: this.toolMap.get(claudeToolId) ?? claudeToolId });
      this.toolMap.delete(claudeToolId); // evict after correlation — bounded growth over a long session
      return;
    }
    this.emit(ev);
  }

  /** A control_request{can_use_tool} from claude: surface the gated tool as agent.tool_use (if not already) + a requires_action idle, holding the pending gate keyed by the agent.tool_use event id. */
  private handleCanUseTool(line: any): void {
    const req = line.request ?? {};
    const claudeToolId: string = req.tool_use_id;
    let eventId = this.toolMap.get(claudeToolId);
    if (!eventId) {
      // Defensive: a control_request without a preceding assistant tool_use block — synthesize the event.
      eventId = this.emit({ type: "agent.tool_use", name: req.tool_name, input: req.input });
      this.toolMap.set(claudeToolId, eventId);
    }
    this.pending.set(eventId, { requestId: line.request_id, input: req.input });
    this.emitRequiresAction();
  }

  private emitRequiresAction(): void {
    this.emit({ type: "session.status_idle", stop_reason: { type: "requires_action", event_ids: [...this.pending.keys()] } });
  }

  /** Resolve a permission gate: write the control_response to claude stdin, then re-emit the remaining requires_action or resume the turn. Idempotent: an unknown/already-resolved id is a no-op. */
  private async resolveConfirmation(event: InboundEvent): Promise<void> {
    if (this.terminated || this.stopped || !this.child) return; // child gone — nothing to answer
    const eventId = (event as any).tool_use_id as string;
    const p = this.pending.get(eventId);
    if (!p) return;
    const allowed = (event as any).result === "allow";
    const inner = allowed
      ? { behavior: "allow", updatedInput: p.input }
      : { behavior: "deny", message: (event as any).deny_message ?? "denied" };
    // control_response envelope (mirrors ccr-ingress/src/protocol.mjs controlResponse, proven by the A0 gate; inner toolUseID is unnecessary — A0 confirmed allow resumes without it).
    const responseLine = JSON.stringify({ type: "control_response", response: { request_id: p.requestId, subtype: "success", response: inner } }) + "\n";
    if (this.child) {
      this.child.stdin.write(new TextEncoder().encode(responseLine));
      await this.child.stdin.flush();
    }
    this.pending.delete(eventId);
    if (this.pending.size > 0) this.emitRequiresAction();
    else this.emit({ type: "session.status_running" });
  }

  private fail(message: string) {
    if (this.terminated || this.stopped) return;
    this.emit({ type: "session.error", message });
    this.terminate();
  }

  private terminate() {
    if (this.terminated) return;
    this.terminated = true;
    this.pending.clear();
    this.toolMap.clear();
    this.emit({ type: "session.status_terminated" });
  }

  stop() { this.stopped = true; this.pending.clear(); this.toolMap.clear(); this.child?.kill(); }
}
