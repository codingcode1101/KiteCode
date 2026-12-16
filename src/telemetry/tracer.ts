import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AgentEvent } from "@earendil-works/pi-agent-core";
import type { RetryStats, RunGuardStats, ToolCacheStats } from "../resilience/index.js";

export interface ToolSpan {
  spanId: string;
  toolCallId: string;
  toolName: string;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  isError: boolean;
}

export interface RunTrace {
  traceId: string;
  rootSpanId: string;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  llmTurns: number;
  toolSpans: ToolSpan[];
  toolCalls: number;
  toolErrors: number;
  retries: number;
  recoveredRetries: number;
  cacheHits: number;
  cacheSavedChars: number;
  loopBreaks: number;
  budgetBreaks: number;
  estimatedTokensEnd?: number;
}

export interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  status: { code: "OK" | "ERROR" };
  attributes: Record<string, string | number | boolean>;
}

export interface ResilienceSnapshotProvider {
  getRetryStats(): RetryStats;
  getGuardStats(): RunGuardStats;
  getCacheStats(): ToolCacheStats;
  getEstimatedTokens(): number;
}

const SECRET_PATTERNS: RegExp[] = [
  /(sk-[a-zA-Z0-9_-]{12,})/g,
  /(Bearer\s+[a-zA-Z0-9._-]{12,})/gi,
  /(pk-lf-[a-zA-Z0-9_-]{8,}|sk-lf-[a-zA-Z0-9_-]{8,})/g,
  /(ghp_[a-zA-Z0-9]{16,})/g,
];

/** Redact common API keys / Bearer tokens before persisting trace payloads. */
export function redactSecrets(input: string): string {
  let out = input;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, "[REDACTED]");
  }
  return out;
}

function randomHex(bytes: number): string {
  return crypto.randomBytes(bytes).toString("hex");
}

function msToUnixNano(ms: number): string {
  return (BigInt(Math.round(ms)) * 1_000_000n).toString();
}

/**
 * Lightweight structured telemetry collector for the agent harness.
 * Subscribes to Pi AgentEvents, records run/tool spans, captures delta resilience
 * metrics, exports OTLP-shaped spans, and optionally appends JSONL trace logs.
 */
export class TraceCollector {
  private readonly runs: RunTrace[] = [];
  private activeRun?: RunTrace;
  private activeToolSpans = new Map<string, ToolSpan>();
  private baseline?: {
    retries: number;
    recovered: number;
    cacheHits: number;
    cacheSavedChars: number;
    loopBreaks: number;
    budgetBreaks: number;
  };

  constructor(
    private readonly provider?: ResilienceSnapshotProvider,
    private readonly jsonlPath?: string,
  ) {}

  handleEvent(event: AgentEvent): void {
    const now = Date.now();
    switch (event.type) {
      case "agent_start": {
        const retry = this.provider?.getRetryStats();
        const guard = this.provider?.getGuardStats();
        const cache = this.provider?.getCacheStats();
        this.baseline = {
          retries: retry?.totalRetries ?? 0,
          recovered: retry?.recoveredCalls ?? 0,
          cacheHits: cache?.hits ?? 0,
          cacheSavedChars: cache?.savedChars ?? 0,
          loopBreaks: guard?.loopBreaks ?? 0,
          budgetBreaks: guard?.budgetBreaks ?? 0,
        };
        this.activeToolSpans.clear();
        this.activeRun = {
          traceId: randomHex(16),
          rootSpanId: randomHex(8),
          startedAt: now,
          llmTurns: 0,
          toolSpans: [],
          toolCalls: 0,
          toolErrors: 0,
          retries: 0,
          recoveredRetries: 0,
          cacheHits: 0,
          cacheSavedChars: 0,
          loopBreaks: 0,
          budgetBreaks: 0,
        };
        break;
      }
      case "turn_start": {
        if (this.activeRun) this.activeRun.llmTurns += 1;
        break;
      }
      case "tool_execution_start": {
        if (!this.activeRun) break;
        const span: ToolSpan = {
          spanId: randomHex(8),
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          startedAt: now,
          isError: false,
        };
        this.activeToolSpans.set(event.toolCallId, span);
        this.activeRun.toolSpans.push(span);
        this.activeRun.toolCalls += 1;
        break;
      }
      case "tool_execution_end": {
        if (!this.activeRun) break;
        const span = this.activeToolSpans.get(event.toolCallId);
        if (span) {
          span.endedAt = now;
          span.durationMs = Math.max(0, now - span.startedAt);
          span.isError = Boolean(event.isError);
          if (span.isError) this.activeRun.toolErrors += 1;
          this.activeToolSpans.delete(event.toolCallId);
        }
        break;
      }
      case "agent_end": {
        if (!this.activeRun) break;
        const run = this.activeRun;
        run.endedAt = now;
        run.durationMs = Math.max(0, now - run.startedAt);
        if (this.provider && this.baseline) {
          const retry = this.provider.getRetryStats();
          const guard = this.provider.getGuardStats();
          const cache = this.provider.getCacheStats();
          run.retries = Math.max(0, retry.totalRetries - this.baseline.retries);
          run.recoveredRetries = Math.max(0, retry.recoveredCalls - this.baseline.recovered);
          run.cacheHits = Math.max(0, cache.hits - this.baseline.cacheHits);
          run.cacheSavedChars = Math.max(0, cache.savedChars - this.baseline.cacheSavedChars);
          run.loopBreaks = Math.max(0, guard.loopBreaks - this.baseline.loopBreaks);
          run.budgetBreaks = Math.max(0, guard.budgetBreaks - this.baseline.budgetBreaks);
          run.estimatedTokensEnd = this.provider.getEstimatedTokens();
        }
        this.runs.push(run);
        this.activeRun = undefined;
        if (this.jsonlPath) {
          this.appendJsonl(this.jsonlPath, run);
        }
        break;
      }
      default:
        break;
    }
  }

  getRuns(): readonly RunTrace[] {
    return this.runs;
  }

  getLatestRun(): RunTrace | undefined {
    return this.activeRun ?? this.runs[this.runs.length - 1];
  }

  /** Export a recorded run as OpenTelemetry-compatible OTLP span objects. */
  toOtlpSpans(run: RunTrace): OtlpSpan[] {
    const endMs = run.endedAt ?? Date.now();
    const rootSpan: OtlpSpan = {
      traceId: run.traceId,
      spanId: run.rootSpanId,
      name: "agent.run",
      startTimeUnixNano: msToUnixNano(run.startedAt),
      endTimeUnixNano: msToUnixNano(endMs),
      status: { code: run.toolErrors > 0 ? "ERROR" : "OK" },
      attributes: {
        "agent.llm_turns": run.llmTurns,
        "agent.tool_calls": run.toolCalls,
        "agent.tool_errors": run.toolErrors,
        "agent.retries": run.retries,
        "agent.cache_hits": run.cacheHits,
        "agent.cache_saved_chars": run.cacheSavedChars,
        "agent.loop_breaks": run.loopBreaks,
        "agent.budget_breaks": run.budgetBreaks,
        ...(run.estimatedTokensEnd !== undefined
          ? { "agent.estimated_tokens_end": run.estimatedTokensEnd }
          : {}),
      },
    };

    const childSpans: OtlpSpan[] = run.toolSpans.map((tool) => ({
      traceId: run.traceId,
      spanId: tool.spanId,
      parentSpanId: run.rootSpanId,
      name: `tool.${tool.toolName}`,
      startTimeUnixNano: msToUnixNano(tool.startedAt),
      endTimeUnixNano: msToUnixNano(tool.endedAt ?? endMs),
      status: { code: tool.isError ? "ERROR" : "OK" },
      attributes: {
        "tool.name": tool.toolName,
        "tool.call_id": tool.toolCallId,
        "tool.duration_ms": tool.durationMs ?? 0,
        "tool.is_error": tool.isError,
      },
    }));

    return [rootSpan, ...childSpans];
  }

  /** Human-readable trace summary for `/trace`. */
  formatSummary(): string[] {
    const run = this.getLatestRun();
    if (!run) return ["No traced runs yet. Send a prompt first."];
    const lines = [
      `traceId      : ${run.traceId}`,
      `duration     : ${run.durationMs ?? Date.now() - run.startedAt} ms`,
      `llm turns    : ${run.llmTurns}`,
      `tool calls   : ${run.toolCalls} (errors: ${run.toolErrors})`,
      `resilience   : retries=${run.retries}, cacheHits=${run.cacheHits} (saved ${run.cacheSavedChars} chars), loopBreaks=${run.loopBreaks}, budgetBreaks=${run.budgetBreaks}`,
    ];
    if (run.estimatedTokensEnd !== undefined) {
      lines.push(`context est. : ~${run.estimatedTokensEnd} tokens`);
    }
    if (run.toolSpans.length > 0) {
      lines.push("tool spans   :");
      for (const span of run.toolSpans.slice(-10)) {
        const icon = span.isError ? "✗" : "✓";
        lines.push(`  ${icon} ${span.toolName} (${span.durationMs ?? 0} ms)`);
      }
    }
    return lines;
  }

  private appendJsonl(targetPath: string, run: RunTrace): void {
    try {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      const payload = redactSecrets(JSON.stringify(run));
      fs.appendFileSync(targetPath, `${payload}\n`, "utf8");
    } catch {
      // Telemetry persistence must never fail an agent run.
    }
  }
}
