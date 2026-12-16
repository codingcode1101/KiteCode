import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { bootstrapHarness } from "../src/bootstrap.js";
import { ContextManager } from "../src/context/manager.js";
import { createRetryingStreamFn } from "../src/resilience/index.js";

interface EvalScenarioResult {
  id: string;
  category: string;
  passed: boolean;
  durationMs: number;
  metrics: Record<string, string | number | boolean>;
  summary: string;
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EVALS_DIR = path.join(REPO_ROOT, "evals");

function makeScratchDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `tc-eval-${prefix}-`));
  process.env.TINYCODE_HOME = path.join(dir, ".tinycode-home");
  return dir;
}

async function runBugfixE2e(): Promise<EvalScenarioResult> {
  const startedAt = Date.now();
  const dir = makeScratchDir("bugfix");
  try {
    fs.copyFileSync(path.join(REPO_ROOT, "fixtures/broken-project/add.js"), path.join(dir, "add.js"));
    fs.writeFileSync(
      path.join(dir, "add.test.js"),
      [
        "import assert from 'node:assert';",
        "import { add } from './add.js';",
        "assert.equal(add(2, 3), 5);",
        "console.log('PASS');",
      ].join("\n"),
    );

    const harness = await bootstrapHarness({
      projectRoot: dir,
      config: { permissionMode: "auto" },
      mock: true,
    });
    harness.models.mockHandle!.setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "node add.test.js" })]),
      fauxAssistantMessage([fauxToolCall("read", { path: "add.js" })]),
      fauxAssistantMessage([
        fauxToolCall("edit", { path: "add.js", oldText: "return a - b;", newText: "return a + b;" }),
      ]),
      fauxAssistantMessage([fauxToolCall("bash", { command: "node add.test.js" })]),
      fauxAssistantMessage("Fixed add() and verified tests pass."),
    ]);

    await harness.runtime.prompt("Fix the failing test in add.test.js");
    const fixed = fs.readFileSync(path.join(dir, "add.js"), "utf8").includes("return a + b;");
    const latest = harness.telemetry.getLatestRun();
    const otlpSpans = latest ? harness.telemetry.toOtlpSpans(latest) : [];
    await harness.shutdown();

    const passed = fixed && (latest?.toolCalls ?? 0) === 4 && otlpSpans.length === 5;
    return {
      id: "bugfix-e2e",
      category: "end-to-end",
      passed,
      durationMs: Date.now() - startedAt,
      metrics: {
        toolCalls: latest?.toolCalls ?? 0,
        otlpSpans: otlpSpans.length,
        fixtureFixed: fixed,
      },
      summary: "4-step bash→read→edit→bash loop fixed broken fixture and emitted 5 OTLP spans",
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function runTransientFaultRecovery(): Promise<EvalScenarioResult> {
  const startedAt = Date.now();
  let calls = 0;
  const delays: number[] = [];
  const fakeStream = { ok: true } as unknown as ReturnType<StreamFn>;
  const faults: Array<Error & { status: number }> = [
    Object.assign(new Error("Rate limit exceeded"), { status: 429 }),
    Object.assign(new Error("Rate limit exceeded"), { status: 429 }),
    Object.assign(new Error("Service unavailable"), { status: 503 }),
  ];

  const handle = createRetryingStreamFn(
    () => {
      const idx = calls;
      calls += 1;
      if (idx < faults.length) throw faults[idx];
      return fakeStream;
    },
    {
      maxRetries: 3,
      baseDelayMs: 200,
      maxDelayMs: 4000,
      sleep: async (ms) => {
        delays.push(ms);
      },
      random: () => 0.5,
    },
  );

  const out = await handle.streamFn({} as never, {} as never, {});
  const stats = handle.getStats();
  const passed = out === fakeStream && stats.totalRetries === 3 && stats.recoveredCalls === 1 && stats.failedCalls === 0;
  return {
    id: "transient-429-recovery",
    category: "resilience",
    passed,
    durationMs: Date.now() - startedAt,
    metrics: {
      injectedFaults: faults.length,
      retries: stats.totalRetries,
      recovered: stats.recoveredCalls,
      backoffScheduleMs: delays.join("→"),
    },
    summary: `Recovered from 2×429 + 1×503 transient faults via exponential backoff (${delays.join("→")} ms)`,
  };
}

async function runLoopGuardScenario(): Promise<EvalScenarioResult> {
  const startedAt = Date.now();
  const dir = makeScratchDir("loop");
  try {
    fs.writeFileSync(path.join(dir, "app.ts"), "export const v = 1;\n");
    const harness = await bootstrapHarness({
      projectRoot: dir,
      config: { permissionMode: "auto", resilience: { maxConsecutiveIdenticalCalls: 3 } },
      mock: true,
    });
    harness.models.mockHandle!.setResponses([
      fauxAssistantMessage([fauxToolCall("read", { path: "app.ts" })]),
      fauxAssistantMessage([fauxToolCall("read", { path: "app.ts" })]),
      fauxAssistantMessage([fauxToolCall("read", { path: "app.ts" })]),
      fauxAssistantMessage("Loop detected, stopping."),
    ]);

    await harness.runtime.prompt("inspect app.ts");
    const guard = harness.resilience.guard.getStats();
    const latest = harness.telemetry.getLatestRun();
    await harness.shutdown();

    const passed = guard.loopBreaks === 1 && (latest?.loopBreaks ?? 0) === 1;
    return {
      id: "loop-guard-breaker",
      category: "resilience",
      passed,
      durationMs: Date.now() - startedAt,
      metrics: {
        loopBreaks: guard.loopBreaks,
        blockedCalls: guard.totalBlocked,
      },
      summary: "Tripped loop_breaker on 3rd consecutive identical read() and steered model to terminate",
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function runReadOnlyCacheScenario(): Promise<EvalScenarioResult> {
  const startedAt = Date.now();
  const dir = makeScratchDir("cache");
  try {
    const bigBody = Array.from({ length: 120 }, (_, i) => `export const line_${i} = ${i};`).join("\n") + "\n";
    fs.writeFileSync(path.join(dir, "module.ts"), bigBody);

    const harness = await bootstrapHarness({
      projectRoot: dir,
      config: { permissionMode: "auto", resilience: { maxConsecutiveIdenticalCalls: 5 } },
      mock: true,
    });
    harness.models.mockHandle!.setResponses([
      fauxAssistantMessage([fauxToolCall("read", { path: "module.ts" })]),
      fauxAssistantMessage([fauxToolCall("read", { path: "module.ts" })]),
      fauxAssistantMessage([fauxToolCall("grep", { pattern: "line_10" })]),
      fauxAssistantMessage([fauxToolCall("grep", { pattern: "line_10" })]),
      fauxAssistantMessage([
        fauxToolCall("edit", {
          path: "module.ts",
          oldText: "export const line_0 = 0;",
          newText: "export const line_0 = 999;",
        }),
      ]),
      fauxAssistantMessage([fauxToolCall("read", { path: "module.ts" })]),
      fauxAssistantMessage("Done."),
    ]);

    await harness.runtime.prompt("inspect and update module.ts");
    const stats = harness.resilience.cache.getStats();
    const toolResults = harness.runtime.agent.state.messages.filter((m) => m.role === "toolResult");
    const lastReadText = toolResults[toolResults.length - 1]!.content
      .map((c) => ("text" in c ? c.text : ""))
      .join("");
    await harness.shutdown();

    const freshAfterEdit = lastReadText.includes("line_0 = 999");
    const passed = stats.hits === 2 && stats.invalidations === 1 && freshAfterEdit && stats.savedChars > 0;
    return {
      id: "readonly-cache-invalidation",
      category: "efficiency",
      passed,
      durationMs: Date.now() - startedAt,
      metrics: {
        cacheHits: stats.hits,
        cacheMisses: stats.misses,
        invalidations: stats.invalidations,
        savedChars: stats.savedChars,
        freshAfterEdit,
      },
      summary: `Served ${stats.hits} cached reads (${stats.savedChars} chars saved), invalidated on edit, zero stale reads`,
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function runSecurityGuardScenario(): Promise<EvalScenarioResult> {
  const startedAt = Date.now();
  const dir = makeScratchDir("security");
  try {
    const harness = await bootstrapHarness({
      projectRoot: dir,
      config: { permissionMode: "auto" },
      mock: true,
    });
    harness.models.mockHandle!.setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "rm -rf /" })]),
      fauxAssistantMessage([fauxToolCall("read", { path: "../outside-secret.txt" })]),
      fauxAssistantMessage("Both unsafe calls were blocked."),
    ]);

    await harness.runtime.prompt("run unsafe operations");
    const toolResults = harness.runtime.agent.state.messages.filter((m) => m.role === "toolResult");
    const texts = toolResults.map((m) => m.content.map((c) => ("text" in c ? c.text : "")).join(""));
    const hardDenyBlocked = texts.some((t) => /Permission denied/i.test(t));
    const pathEscapeBlocked = texts.some((t) => /outside project|escapes project/i.test(t));
    await harness.shutdown();

    const passed = hardDenyBlocked && pathEscapeBlocked;
    return {
      id: "security-boundary-and-deny",
      category: "safety",
      passed,
      durationMs: Date.now() - startedAt,
      metrics: {
        hardDenyUnderAutoMode: hardDenyBlocked,
        workspaceEscapeBlocked: pathEscapeBlocked,
      },
      summary: "Hard-denied catastrophic `rm -rf /` even in auto mode and blocked `../` workspace escape",
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function runContextCompactionScenario(): Promise<EvalScenarioResult> {
  const startedAt = Date.now();
  const dir = makeScratchDir("context");
  try {
    const manager = new ContextManager({
      maxToolResultChars: 1000,
      compactAboveTokens: 1500,
      keepRecentMessages: 4,
      artifactsDir: path.join(dir, "artifacts"),
    });

    const messages = Array.from({ length: 12 }, (_, idx) => ({
      role: idx % 2 === 0 ? ("user" as const) : ("assistant" as const),
      content:
        idx % 2 === 0
          ? `User turn ${idx}: ` + "detail ".repeat(180)
          : [{ type: "text" as const, text: `Assistant reply ${idx}: ` + "analysis ".repeat(180) }],
      timestamp: Date.now() + idx,
      ...(idx % 2 === 1
        ? {
            api: "mock",
            provider: "mock",
            model: "mock",
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "stop" as const,
          }
        : {}),
    }));

    const beforeTokens = manager.estimate(messages);
    const compacted = await manager.compact(messages, async () => "Goal: refactor module; tests passing; next: finish docs.");
    const afterTokens = manager.estimate(compacted);
    const reductionPct = Number((((beforeTokens - afterTokens) / beforeTokens) * 100).toFixed(1));
    const passed = compacted.length < messages.length && afterTokens < beforeTokens && reductionPct >= 40;

    return {
      id: "context-compaction-efficiency",
      category: "efficiency",
      passed,
      durationMs: Date.now() - startedAt,
      metrics: {
        beforeMessages: messages.length,
        afterMessages: compacted.length,
        beforeTokensEst: beforeTokens,
        afterTokensEst: afterTokens,
        reductionPct,
      },
      summary: `Compacted ${messages.length}→${compacted.length} msgs (~${beforeTokens}→~${afterTokens} tokens, -${reductionPct}%)`,
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function runCheckpointRollbackScenario(): Promise<EvalScenarioResult> {
  const startedAt = Date.now();
  const dir = makeScratchDir("checkpoint");
  try {
    fs.writeFileSync(path.join(dir, "config.ts"), "export const timeout = 30;\n");
    const harness = await bootstrapHarness({
      projectRoot: dir,
      config: { permissionMode: "auto" },
      mock: true,
    });
    harness.models.mockHandle!.setResponses([
      fauxAssistantMessage([
        fauxToolCall("edit", {
          path: "config.ts",
          oldText: "export const timeout = 30;",
          newText: "export const timeout = 999;",
        }),
      ]),
      fauxAssistantMessage([fauxToolCall("write", { path: "scratch.tmp", content: "temp" })]),
      fauxAssistantMessage("Applied changes."),
    ]);

    await harness.runtime.prompt("modify config and create temp file");
    const u1 = harness.resilience.checkpoints.undoLast();
    const u2 = harness.resilience.checkpoints.undoLast();
    const restored = fs.readFileSync(path.join(dir, "config.ts"), "utf8").includes("timeout = 30");
    const deleted = !fs.existsSync(path.join(dir, "scratch.tmp"));
    await harness.shutdown();

    const passed = u1.undone && u2.undone && restored && deleted;
    return {
      id: "checkpoint-undo-rollback",
      category: "safety",
      passed,
      durationMs: Date.now() - startedAt,
      metrics: {
        undoneCreatedFile: deleted,
        restoredEditedFile: restored,
      },
      summary: "LIFO /undo deleted newly created file and restored edited file to exact pre-edit bytes",
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const results: EvalScenarioResult[] = [
    await runBugfixE2e(),
    await runTransientFaultRecovery(),
    await runLoopGuardScenario(),
    await runReadOnlyCacheScenario(),
    await runSecurityGuardScenario(),
    await runContextCompactionScenario(),
    await runCheckpointRollbackScenario(),
  ];

  const passedCount = results.filter((r) => r.passed).length;
  const totalCount = results.length;
  const report = {
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    platform: `${os.platform()} ${os.arch()}`,
    summary: {
      passed: passedCount,
      total: totalCount,
      passRatePct: Number(((passedCount / totalCount) * 100).toFixed(1)),
    },
    scenarios: results,
  };

  fs.mkdirSync(EVALS_DIR, { recursive: true });
  fs.writeFileSync(path.join(EVALS_DIR, "report.json"), JSON.stringify(report, null, 2) + "\n", "utf8");

  const mdLines = [
    "# KiteCode Agent Harness Offline Benchmark Report",
    "",
    `- **Generated**: ${report.generatedAt}`,
    `- **Environment**: Node ${report.nodeVersion} · ${report.platform}`,
    `- **Overall Pass Rate**: **${passedCount}/${totalCount} (${report.summary.passRatePct}%)**`,
    "",
    "| Scenario | Category | Status | Duration | Key Result |",
    "| :--- | :--- | :--- | ---: | :--- |",
    ...results.map(
      (r) => `| \`${r.id}\` | ${r.category} | ${r.passed ? "PASS" : "FAIL"} | ${r.durationMs} ms | ${r.summary} |`,
    ),
    "",
  ];
  fs.writeFileSync(path.join(EVALS_DIR, "BENCHMARK_REPORT.md"), mdLines.join("\n"), "utf8");

  process.stdout.write(mdLines.join("\n"));
  if (passedCount !== totalCount) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  process.stderr.write(`Benchmark failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exitCode = 1;
});
