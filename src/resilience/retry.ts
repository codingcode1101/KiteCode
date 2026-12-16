import type { StreamFn } from "@earendil-works/pi-agent-core";

export interface RetryOptions {
  /** Max retries after the initial attempt (default 3 → up to 4 total attempts). */
  maxRetries?: number;
  /** Base backoff delay in ms (default 500). */
  baseDelayMs?: number;
  /** Cap for exponential backoff / Retry-After in ms (default 15_000). */
  maxDelayMs?: number;
  /** Optional observer invoked before each retry sleep. */
  onRetry?: (event: RetryEvent) => void;
  /** Injectable sleep for deterministic unit tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Injectable RNG [0, 1) for deterministic jitter tests. */
  random?: () => number;
}

export interface RetryEvent {
  attempt: number;
  maxRetries: number;
  delayMs: number;
  reason: string;
  statusCode?: number;
}

export interface RetryStats {
  totalCalls: number;
  totalRetries: number;
  recoveredCalls: number;
  failedCalls: number;
}

const RETRYABLE_STATUS_CODES = new Set([408, 429, 500, 502, 503, 504, 529]);
const RETRYABLE_CODE_RE = /(ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ECONNREFUSED|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT)/i;
const RETRYABLE_MESSAGE_RE = /(429|rate.?limit|too many requests|overloaded|temporarily unavailable|bad gateway|service unavailable|gateway timeout|socket hang up|fetch failed)/i;

export interface ErrorClassification {
  retryable: boolean;
  statusCode?: number;
  retryAfterMs?: number;
  reason: string;
}

/**
 * Classify an LLM/network error into retryable vs fail-fast.
 * 4xx client/auth/billing errors (except 408/429) and AbortError fail fast immediately.
 */
export function classifyStreamError(error: unknown): ErrorClassification {
  if (error instanceof Error && error.name === "AbortError") {
    return { retryable: false, reason: "aborted" };
  }
  const obj = (typeof error === "object" && error !== null ? error : {}) as Record<string, unknown>;
  const statusCode =
    typeof obj.status === "number"
      ? obj.status
      : typeof obj.statusCode === "number"
        ? obj.statusCode
        : undefined;
  const code = typeof obj.code === "string" ? obj.code : undefined;
  const message = error instanceof Error ? error.message : String(error ?? "unknown error");

  const retryAfterMs = parseRetryAfterMs(obj);

  if (statusCode !== undefined) {
    if (RETRYABLE_STATUS_CODES.has(statusCode)) {
      return { retryable: true, statusCode, retryAfterMs, reason: `HTTP ${statusCode}: ${message}` };
    }
    return { retryable: false, statusCode, reason: `HTTP ${statusCode}: ${message}` };
  }

  if (code && RETRYABLE_CODE_RE.test(code)) {
    return { retryable: true, retryAfterMs, reason: `${code}: ${message}` };
  }

  if (RETRYABLE_MESSAGE_RE.test(message)) {
    return { retryable: true, retryAfterMs, reason: message };
  }

  return { retryable: false, reason: message };
}

function parseRetryAfterMs(errObj: Record<string, unknown>): number | undefined {
  const raw = errObj.retryAfter ?? errObj.retryAfterSeconds;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return Math.round(raw * 1000);
  }
  const headers = errObj.headers as Record<string, unknown> | undefined;
  if (headers && typeof headers === "object") {
    const headerVal = headers["retry-after"] ?? headers["Retry-After"];
    if (typeof headerVal === "string") {
      const seconds = Number(headerVal);
      if (Number.isFinite(seconds) && seconds > 0) return Math.round(seconds * 1000);
    }
  }
  return undefined;
}

/**
 * Exponential backoff with equal jitter: half deterministic + half random.
 * Prevents thundering herd while bounding minimum wait.
 */
export function computeBackoffDelayMs(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  retryAfterMs?: number,
  random: () => number = Math.random,
): number {
  if (retryAfterMs !== undefined && retryAfterMs > 0) {
    return Math.min(maxDelayMs, retryAfterMs);
  }
  const exp = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt));
  const half = exp / 2;
  return Math.round(half + random() * half);
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(Object.assign(new Error("Aborted during retry backoff"), { name: "AbortError" }));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error("Aborted during retry backoff"), { name: "AbortError" }));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface RetryingStreamHandle {
  streamFn: StreamFn;
  getStats(): RetryStats;
  resetStats(): void;
}

/**
 * Wrap a Pi StreamFn with exponential-backoff retries for transient 429/5xx/network faults.
 * Non-retryable errors (400/401/403/AbortError) fail fast on the first attempt.
 */
export function createRetryingStreamFn(
  baseStreamFn: StreamFn,
  options: RetryOptions = {},
): RetryingStreamHandle {
  const maxRetries = Math.max(0, options.maxRetries ?? 3);
  const baseDelayMs = Math.max(1, options.baseDelayMs ?? 500);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? 15_000);
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;

  const stats: RetryStats = {
    totalCalls: 0,
    totalRetries: 0,
    recoveredCalls: 0,
    failedCalls: 0,
  };

  const streamFn: StreamFn = async (model, context, streamOptions) => {
    stats.totalCalls += 1;
    let attempt = 0;

    while (true) {
      if (streamOptions?.signal?.aborted) {
        stats.failedCalls += 1;
        throw Object.assign(new Error("Request aborted"), { name: "AbortError" });
      }
      try {
        const stream = await baseStreamFn(model, context, streamOptions);
        if (attempt > 0) stats.recoveredCalls += 1;
        return stream;
      } catch (error) {
        const classification = classifyStreamError(error);
        if (!classification.retryable || attempt >= maxRetries || streamOptions?.signal?.aborted) {
          stats.failedCalls += 1;
          throw error;
        }
        const delayMs = computeBackoffDelayMs(
          attempt,
          baseDelayMs,
          maxDelayMs,
          classification.retryAfterMs,
          random,
        );
        attempt += 1;
        stats.totalRetries += 1;
        options.onRetry?.({
          attempt,
          maxRetries,
          delayMs,
          reason: classification.reason,
          statusCode: classification.statusCode,
        });
        await sleep(delayMs, streamOptions?.signal);
      }
    }
  };

  return {
    streamFn,
    getStats: () => ({ ...stats }),
    resetStats: () => {
      stats.totalCalls = 0;
      stats.totalRetries = 0;
      stats.recoveredCalls = 0;
      stats.failedCalls = 0;
    },
  };
}
