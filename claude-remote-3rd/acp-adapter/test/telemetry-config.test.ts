import { describe, expect, it } from "bun:test";
import { readTelemetryConfig, telemetryConfigError } from "../src/pipeline/config.ts";

describe("telemetry config — parse", () => {
  it("defaults to mode 'server' with a sane buffer when unset", () => {
    const cfg = readTelemetryConfig({});
    expect(cfg.mode).toBe("server");
    expect(cfg.sink).toBe("otlp");
    expect(cfg.bufferMax).toBeGreaterThan(0);
    expect(cfg.allowInsecure).toBe(false);
    expect(cfg.headers).toEqual({});
  });

  it("parses mode / sink / endpoints / headers / insecure / buffer", () => {
    const cfg = readTelemetryConfig({
      CLAUDE_ACP_TELEMETRY: "all",
      CLAUDE_ACP_TELEMETRY_SINK: "http",
      CLAUDE_ACP_TELEMETRY_OTLP_ENDPOINT: "https://otlp.example/v1",
      CLAUDE_ACP_TELEMETRY_HTTP_ENDPOINT: "https://collector.example/ingest",
      CLAUDE_ACP_TELEMETRY_HEADERS: "authorization=Bearer xyz,x-tenant=acme",
      CLAUDE_ACP_TELEMETRY_ALLOW_INSECURE: "1",
      CLAUDE_ACP_TELEMETRY_BUFFER_MAX: "500",
    });
    expect(cfg.mode).toBe("all");
    expect(cfg.sink).toBe("http");
    expect(cfg.otlpEndpoint).toBe("https://otlp.example/v1");
    expect(cfg.httpEndpoint).toBe("https://collector.example/ingest");
    expect(cfg.headers).toEqual({ authorization: "Bearer xyz", "x-tenant": "acme" });
    expect(cfg.allowInsecure).toBe(true);
    expect(cfg.bufferMax).toBe(500);
  });

  it("treats an unknown mode / sink as the default", () => {
    const cfg = readTelemetryConfig({ CLAUDE_ACP_TELEMETRY: "bogus", CLAUDE_ACP_TELEMETRY_SINK: "grpc" });
    expect(cfg.mode).toBe("server");
    expect(cfg.sink).toBe("otlp");
  });
});

describe("telemetry config — validator (fail-closed at startup, §6)", () => {
  it("off → always valid (no endpoint needed)", () => {
    expect(telemetryConfigError(readTelemetryConfig({ CLAUDE_ACP_TELEMETRY: "off" }))).toBeUndefined();
  });

  it("enabled otlp with no endpoint → error", () => {
    const err = telemetryConfigError(readTelemetryConfig({ CLAUDE_ACP_TELEMETRY: "all", CLAUDE_ACP_TELEMETRY_SINK: "otlp" }));
    expect(err).toBeDefined();
    expect(err).toContain("ENDPOINT");
  });

  it("enabled http with no endpoint → error", () => {
    const err = telemetryConfigError(readTelemetryConfig({ CLAUDE_ACP_TELEMETRY: "server", CLAUDE_ACP_TELEMETRY_SINK: "http" }));
    expect(err).toBeDefined();
  });

  it("HTTPS required: http:// endpoint without ALLOW_INSECURE → error", () => {
    const err = telemetryConfigError(
      readTelemetryConfig({
        CLAUDE_ACP_TELEMETRY: "all",
        CLAUDE_ACP_TELEMETRY_SINK: "http",
        CLAUDE_ACP_TELEMETRY_HTTP_ENDPOINT: "http://collector.local/ingest",
      }),
    );
    expect(err).toBeDefined();
    expect(err!.toLowerCase()).toContain("https");
  });

  it("http:// endpoint WITH ALLOW_INSECURE=1 → valid", () => {
    const err = telemetryConfigError(
      readTelemetryConfig({
        CLAUDE_ACP_TELEMETRY: "all",
        CLAUDE_ACP_TELEMETRY_SINK: "http",
        CLAUDE_ACP_TELEMETRY_HTTP_ENDPOINT: "http://collector.local/ingest",
        CLAUDE_ACP_TELEMETRY_ALLOW_INSECURE: "1",
      }),
    );
    expect(err).toBeUndefined();
  });

  it("a valid https otlp config → valid", () => {
    const err = telemetryConfigError(
      readTelemetryConfig({
        CLAUDE_ACP_TELEMETRY: "server",
        CLAUDE_ACP_TELEMETRY_SINK: "otlp",
        CLAUDE_ACP_TELEMETRY_OTLP_ENDPOINT: "https://otlp.example/v1/metrics",
      }),
    );
    expect(err).toBeUndefined();
  });
});
