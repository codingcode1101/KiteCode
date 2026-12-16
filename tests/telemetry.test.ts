import { describe, expect, it, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { bootstrapHarness, type Harness } from "../src/bootstrap.js";
import { redactSecrets, TraceCollector } from "../src/telemetry/index.js";
import { executeSlashCommand } from "../src/tui/slash.js";

describe("telemetry & tracing", () => {
  let workdir: string;
  const harnesses: Harness[] = [];

  beforeEach(() => {
    workdir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-telemetry-"));
    fs.writeFileSync(path.join(workdir, "hello.txt"), "hello world\n");
    process.env.TINYCODE_HOME = path.join(workdir, ".tinycode-home");
  });

  afterEach(async () => {
    await Promise.all(harnesses.splice(0).map((h) => h.shutdown()));
    fs.rmSync(workdir, { recursive: true, force: true });
  });

  it("redacts API keys and Bearer tokens before persisting traces", () => {
    const raw = 'key=sk-ant-1234567890abcdef auth="Bearer eyJhbGciOiJIUzI1NiJ9.payload" lf=sk-lf-abcdef1234';
    const safe = redactSecrets(raw);
    expect(safe).not.toContain("sk-ant-1234567890abcdef");
    expect(safe).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(safe).not.toContain("sk-lf-abcdef1234");
    expect(safe).toContain("[REDACTED]");
  });

  it("collects run/tool spans, exports OTLP spans, persists JSONL, and serves /trace", async () => {
    const harness = await bootstrapHarness({
      projectRoot: workdir,
      config: { permissionMode: "auto" },
      mock: true,
    });
    harnesses.push(harness);

    harness.models.mockHandle!.setResponses([
      fauxAssistantMessage([fauxToolCall("read", { path: "hello.txt" })]),
      fauxAssistantMessage([fauxToolCall("read", { path: "hello.txt" })]),
      fauxAssistantMessage("Read hello.txt."),
    ]);

    await harness.runtime.prompt("read hello.txt");

    const run = harness.telemetry.getLatestRun();
    expect(run).toBeDefined();
    expect(run!.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(run!.toolCalls).toBe(2);
    expect(run!.cacheHits).toBe(1);
    expect(run!.cacheSavedChars).toBeGreaterThan(0);

    // OTLP span hierarchy: 1 root agent.run span + 2 child tool.read spans
    const otlp = harness.telemetry.toOtlpSpans(run!);
    expect(otlp).toHaveLength(3);
    expect(otlp[0]!.name).toBe("agent.run");
    expect(otlp[1]!.parentSpanId).toBe(otlp[0]!.spanId);
    expect(otlp[1]!.name).toBe("tool.read");

    // Persisted JSONL trace file (stored under telemetry/ so sessions/ stays clean)
    const traceFile = path.join(workdir, ".tinycode-home", "telemetry", "traces.jsonl");
    expect(fs.existsSync(traceFile)).toBe(true);
    const lines = fs.readFileSync(traceFile, "utf8").trim().split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(1);
    expect(JSON.parse(lines[lines.length - 1]!).traceId).toBe(run!.traceId);

    // /trace slash command renders readable summary
    const output = await executeSlashCommand("/trace", {
      runtime: harness.runtime,
      models: harness.models,
      permissions: harness.permissions,
      session: harness.session,
      skills: harness.skills,
      mcp: harness.mcp,
      subAgents: harness.subAgents,
      telemetry: harness.telemetry,
      projectRoot: workdir,
      loadSession: async () => [],
      startNewSession: () => "new",
      requestExit: () => {},
    });
    expect(output.join("\n")).toContain(run!.traceId);
    expect(output.join("\n")).toContain("cacheHits=1");
  });

  it("handles /trace gracefully before any run has occurred", () => {
    const collector = new TraceCollector();
    expect(collector.formatSummary()[0]).toMatch(/No traced runs yet/i);
  });
});
