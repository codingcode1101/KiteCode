/**
 * Canonical JSON serialization with recursively sorted object keys,
 * so `{ a: 1, b: 2 }` and `{ b: 2, a: 1 }` hash to the same signature.
 */
export function canonicalizeArgs(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeArgs(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalizeArgs(v)}`).join(",")}}`;
}

export interface RunGuardOptions {
  /** Maximum total tool calls allowed in a single user prompt run (default 40). */
  maxToolCallsPerRun?: number;
  /** Maximum consecutive identical (tool + args) calls before tripping loop breaker (default 3). */
  maxConsecutiveIdenticalCalls?: number;
  /** Optional hard ceiling on estimated context tokens per run. */
  maxEstimatedTokensPerRun?: number;
}

export type GuardDecision =
  | { allow: true }
  | { allow: false; kind: "loop_breaker" | "tool_budget" | "token_budget"; reason: string };

export interface RunGuardStats {
  toolCallsInRun: number;
  totalToolCalls: number;
  totalBlocked: number;
  loopBreaks: number;
  budgetBreaks: number;
}

/**
 * Per-run execution guard installed in `beforeToolCall`.
 * Prevents runaway tool-call loops and unbounded token spend without modifying the Pi loop.
 */
export class RunGuard {
  private readonly maxToolCallsPerRun: number;
  private readonly maxConsecutiveIdenticalCalls: number;
  private readonly maxEstimatedTokensPerRun?: number;

  private toolCallsInRun = 0;
  private lastSignature?: string;
  private consecutiveCount = 0;

  private totalToolCalls = 0;
  private totalBlocked = 0;
  private loopBreaks = 0;
  private budgetBreaks = 0;

  constructor(options: RunGuardOptions = {}) {
    this.maxToolCallsPerRun = Math.max(1, options.maxToolCallsPerRun ?? 40);
    this.maxConsecutiveIdenticalCalls = Math.max(2, options.maxConsecutiveIdenticalCalls ?? 3);
    this.maxEstimatedTokensPerRun = options.maxEstimatedTokensPerRun;
  }

  /** Reset per-prompt counters when a new user turn begins. */
  resetRun(): void {
    this.toolCallsInRun = 0;
    this.lastSignature = undefined;
    this.consecutiveCount = 0;
  }

  check(toolName: string, args: Record<string, unknown>, estimatedTokens?: number): GuardDecision {
    // 1. Optional token budget ceiling
    if (
      this.maxEstimatedTokensPerRun !== undefined &&
      estimatedTokens !== undefined &&
      estimatedTokens > this.maxEstimatedTokensPerRun
    ) {
      this.totalBlocked += 1;
      this.budgetBreaks += 1;
      return {
        allow: false,
        kind: "token_budget",
        reason:
          `Run token budget exceeded (~${estimatedTokens} > ${this.maxEstimatedTokensPerRun} tokens). ` +
          `Stop calling tools and summarize progress for the user.`,
      };
    }

    // 2. Per-run tool call budget
    if (this.toolCallsInRun >= this.maxToolCallsPerRun) {
      this.totalBlocked += 1;
      this.budgetBreaks += 1;
      return {
        allow: false,
        kind: "tool_budget",
        reason:
          `Run tool-call budget reached (${this.maxToolCallsPerRun} calls). ` +
          `Summarize what you have found so far and ask the user how to proceed.`,
      };
    }

    // 3. Consecutive identical-call loop breaker
    const signature = `${toolName}:${canonicalizeArgs(args)}`;
    const nextConsecutive = signature === this.lastSignature ? this.consecutiveCount + 1 : 1;
    if (nextConsecutive >= this.maxConsecutiveIdenticalCalls) {
      this.totalBlocked += 1;
      this.loopBreaks += 1;
      return {
        allow: false,
        kind: "loop_breaker",
        reason:
          `Loop guard triggered: "${toolName}" was called ${nextConsecutive} times in a row with identical arguments. ` +
          `Do not repeat the same call; change your approach or provide a final answer.`,
      };
    }

    this.lastSignature = signature;
    this.consecutiveCount = nextConsecutive;
    this.toolCallsInRun += 1;
    this.totalToolCalls += 1;
    return { allow: true };
  }

  getStats(): RunGuardStats {
    return {
      toolCallsInRun: this.toolCallsInRun,
      totalToolCalls: this.totalToolCalls,
      totalBlocked: this.totalBlocked,
      loopBreaks: this.loopBreaks,
      budgetBreaks: this.budgetBreaks,
    };
  }
}
