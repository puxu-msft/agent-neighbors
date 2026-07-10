import type { RecordExporter } from "./sink.ts";
import { serializeTurnRecord, type TurnRecord } from "./record.ts";
import type { TelemetryConfig } from "./config.ts";

/** Per-POST timeout (ms) so a black-hole collector cannot hang a shutdown flush forever. */
const EXPORT_TIMEOUT_MS = 10_000;

/**
 * The HTTP/NDJSON telemetry exporter (§5): batch-POST one content-free {@link TurnRecord}
 * per line to the configured endpoint, with the static headers. HTTPS-required is enforced
 * upstream at config validation ({@link telemetryConfigError}); this is the network I/O
 * shell (coverage-excluded), exercised by the fake-collector integration test.
 *
 * The body is `serializeTurnRecord`'d (key-whitelist) so no content can leak even if a
 * malformed record reaches here (§9 defense-in-depth). Never throws to the caller beyond a
 * rejected promise — the buffered sink treats any rejection as fail-open.
 */
export function createHttpExporter(cfg: TelemetryConfig): RecordExporter {
  const endpoint = cfg.httpEndpoint;
  if (!endpoint) {
    throw new Error("createHttpExporter requires CLAUDE_ACP_TELEMETRY_HTTP_ENDPOINT");
  }
  const headers: Record<string, string> = {
    "content-type": "application/x-ndjson",
    ...cfg.headers,
  };
  return {
    async export(batch: TurnRecord[]): Promise<void> {
      if (batch.length === 0) {
        return;
      }
      const body = batch.map((r) => JSON.stringify(serializeTurnRecord(r))).join("\n");
      // Bound the POST so a black-hole collector (accepts TCP, never replies) cannot hang a
      // shutdown flush forever (a refused port rejects fast; a silent one would not). On
      // timeout `fetch` rejects → the buffered sink fail-opens (counts the drop). HIGH review.
      const res = await fetch(endpoint, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(EXPORT_TIMEOUT_MS),
      });
      if (!res.ok) {
        // Drain the body so the connection can be reused, then signal failure (the buffered
        // sink fail-opens). Never leak response content to the ACP wire.
        await res.text().catch(() => {});
        throw new Error(`telemetry HTTP sink: ${res.status} ${res.statusText}`);
      }
      // Drain the success body too (connection reuse); it is never inspected/logged.
      await res.text().catch(() => {});
    },
    async shutdown(): Promise<void> {
      // Stateless (fetch per batch) — nothing to release.
    },
  };
}
