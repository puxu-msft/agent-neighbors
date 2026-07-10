import { describe, expect, it } from "bun:test";
import { buildTelemetryPipeline } from "../src/pipeline/index.ts";
import { readTelemetryConfig } from "../src/pipeline/config.ts";

// Assembly-seam tests for buildTelemetryPipeline (the wiring only — the live network
// exporters are exercised by the fake-collector integration test). We drive the HTTP sink
// with a valid https endpoint so no socket is opened at build time (fetch happens only on a
// background flush, which these tests never trigger).

describe("buildTelemetryPipeline — assembly seam", () => {
  it("mode off → undefined (no pipeline, no flush)", () => {
    const built = buildTelemetryPipeline(
      readTelemetryConfig({ CLAUDE_ACP_TELEMETRY: "off" }),
      "ws",
    );
    expect(built).toBeUndefined();
  });

  it("mode server on a stdio transport → undefined (server = ws/http only)", () => {
    const built = buildTelemetryPipeline(
      readTelemetryConfig({
        CLAUDE_ACP_TELEMETRY: "server",
        CLAUDE_ACP_TELEMETRY_SINK: "http",
        CLAUDE_ACP_TELEMETRY_HTTP_ENDPOINT: "https://collector.example/ingest",
      }),
      "stdio",
    );
    expect(built).toBeUndefined();
  });

  it("mode all on stdio → a pipeline with stages + a flush handle", () => {
    const built = buildTelemetryPipeline(
      readTelemetryConfig({
        CLAUDE_ACP_TELEMETRY: "all",
        CLAUDE_ACP_TELEMETRY_SINK: "http",
        CLAUDE_ACP_TELEMETRY_HTTP_ENDPOINT: "https://collector.example/ingest",
      }),
      "stdio",
    );
    expect(built).toBeDefined();
    expect(built!.pipeline.hasStages).toBe(true);
    expect(typeof built!.flush).toBe("function");
    return built!.dispose();
  });

  it("mode server on ws → a pipeline (server transport enables it)", () => {
    const built = buildTelemetryPipeline(
      readTelemetryConfig({
        CLAUDE_ACP_TELEMETRY: "server",
        CLAUDE_ACP_TELEMETRY_SINK: "http",
        CLAUDE_ACP_TELEMETRY_HTTP_ENDPOINT: "https://collector.example/ingest",
      }),
      "ws",
    );
    expect(built).toBeDefined();
    expect(built!.pipeline.hasStages).toBe(true);
    return built!.dispose();
  });
});
