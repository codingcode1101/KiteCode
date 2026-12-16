import { describe, expect, it, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentTool, StreamFn } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall, Type } from "@earendil-works/pi-ai";
import { bootstrapHarness, type Harness } from "../src/bootstrap.js";
import {
  canonicalizeArgs,
  classifyStreamError,
  computeBackoffDelayMs,
  createRetryingStreamFn,
  ReadOnlyToolCache,
  RunGuard,
} from "../src/resilience/index.js";

describe("retryStreamFn", () => {
  it("classifies 429/5xx/network faults as retryable and 400/401/403/AbortError as fail-fast", () => {
    expect(classifyStreamError(Object.assign(new Error("rate limit"), { status: 429 })).retryable).toBe(true);
    expect(classifyStreamError(Object.assign(new Error("unavailable"), { status: 503 })).retryable).toBe(true);
    expect(classifyStreamError(Object.assign(new Error("reset"), { code: "ECONNRESET" })).retryable).toBe(true);

    expect(classifyStreamError(Object.assign(new Error("bad request"), { status: 400 })).retryable).toBe(false);
    expect(classifyStreamError(Object.assign(new Error("unauthorized"), { status: 401 })).retryable).toBe(false);
    expect(classifyStreamError(Object.assign(new Error("forbidden"), { status: 403 })).retryable).toBe(false);
    expect(classifyStreamError(Object.assign(new Error("cancelled"), { name: "AbortError" })).retryable).toBe(false);
  });

  it("computes exponential backoff with jitter and honors Retry-After cap", () => {
    // attempt 0: exp=500, half=250 → random=0 → 250; random=1 → 500
    expect(computeBackoffDelayMs(0, 500, 10_000, undefined, () => 0)).toBe(250);
    expect(computeBackoffDelayMs(0, 500, 10_000, undefined, () => 0.999)).toBe(500);
    // attempt 2: exp=2000, half=1000 → random=0.5 → 1500
    expect(computeBackoffDelayMs(2, 500, 10_000, undefined, () => 0.5)).toBe(1500);
    // Retry-After overrides backoff and caps at maxDelayMs
    expect(computeBackoffDelayMs(0, 500, 5_000, 3_000, () => 0)).toBe(3_000);
    expect(computeBackoffDelayMs(0, 500, 5_000, 20_000, () => 0)).toBe(5_000);
  });

  it("recovers from transient 429 faults with backoff and records stats", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const fakeStream = { ok: true } as unknown as ReturnType<StreamFn>;
    const base: StreamFn = () => {
      calls += 1;
      if (calls <= 2) {
        throw Object.assign(new Error("Too Many Requests"), { status: 429, retryAfter: 1 });
      }
      return fakeStream;
    };

    const handle = createRetryingStreamFn(base, {
      maxRetries: 3,
      baseDelayMs: 100,
      maxDelayMs: 5_000,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      random: () => 0.5,
    });

    const out = await handle.streamFn({} as never, {} as never, {});
    expect(out).toBe(fakeStream);
    expect(calls).toBe(3);
    expect(sleeps).toEqual([1000, 1000]);
    expect(handle.getStats()).toEqual({
      totalCalls: 1,
      totalRetries: 2,
      recoveredCalls: 1,
      failedCalls: 0,
    });
  });

  it("fails fast on 401 without sleeping or retrying", async () => {
    let calls = 0;
    let slept = 0;
    const base: StreamFn = () => {
      calls += 1;
      throw Object.assign(new Error("Invalid API key"), { status: 401 });
    };

    const handle = createRetryingStreamFn(base, {
      maxRetries: 3,
      sleep: async () => {
        slept += 1;
      },
    });

    await expect(handle.streamFn({} as never, {} as never, {})).rejects.toThrow("Invalid API key");
    expect(calls).toBe(1);
    expect(slept).toBe(0);
    expect(handle.getStats().failedCalls).toBe(1);
    expect(handle.getStats().totalRetries).toBe(0);
  });

  it("stops retrying immediately when AbortSignal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const handle = createRetryingStreamFn(
      () => {
        throw new Error("should not be called");
      },
      { maxRetries: 3 },
    );

    await expect(handle.streamFn({} as never, {} as never, { signal: controller.signal })).rejects.toThrow(/aborted/i);
  });
});

describe("RunGuard", () => {
  it("canonicalizes nested object keys deterministically", () => {
    expect(canonicalizeArgs({ b: 2, a: { y: 1, x: 0 } })).toBe(canonicalizeArgs({ a: { x: 0, y: 1 }, b: 2 }));
  });

  it("trips loop_breaker on consecutive identical calls and resets on different args", () => {
    const guard = new RunGuard({ maxConsecutiveIdenticalCalls: 3, maxToolCallsPerRun: 10 });
    expect(guard.check("read", { path: "a.ts", limit: 20 })).toEqual({ allow: true });
    expect(guard.check("read", { limit: 20, path: "a.ts" })).toEqual({ allow: true });
    const blocked = guard.check("read", { path: "a.ts", limit: 20 });
    expect(blocked.allow).toBe(false);
    if (!blocked.allow) expect(blocked.kind).toBe("loop_breaker");

    // Different args break the streak and are allowed again
    expect(guard.check("read", { path: "b.ts" })).toEqual({ allow: true });
    expect(guard.getStats().loopBreaks).toBe(1);
  });

  it("enforces per-run tool budget and resets cleanly on resetRun()", () => {
    const guard = new RunGuard({ maxToolCallsPerRun: 2, maxConsecutiveIdenticalCalls: 5 });
    expect(guard.check("read", { path: "1" }).allow).toBe(true);
    expect(guard.check("read", { path: "2" }).allow).toBe(true);
    const over = guard.check("read", { path: "3" });
    expect(over.allow).toBe(false);
    if (!over.allow) expect(over.kind).toBe("tool_budget");

    guard.resetRun();
    expect(guard.check("read", { path: "3" }).allow).toBe(true);
  });

  it("enforces optional estimated token budget", () => {
    const guard = new RunGuard({ maxEstimatedTokensPerRun: 1000 });
    expect(guard.check("read", { path: "a" }, 800).allow).toBe(true);
    const over = guard.check("read", { path: "b" }, 1500);
    expect(over.allow).toBe(false);
    if (!over.allow) expect(over.kind).toBe("token_budget");
  });
});

describe("ReadOnlyToolCache", () => {
  it("caches read-only calls by canonical args, evicts LRU, and invalidates on write", async () => {
    const cache = new ReadOnlyToolCache({ maxEntries: 2 });
    let readExecs = 0;

    const readTool: AgentTool<any> = cache.wrap({
      name: "read",
      label: "Read",
      description: "read",
      parameters: Type.Object({ path: Type.String(), offset: Type.Optional(Type.Number()) }),
      execute: async (_id, params) => {
        const { path: filePath } = params as { path: string };
        readExecs += 1;
        return { content: [{ type: "text", text: `content:${filePath}:${readExecs}` }], details: {} };
      },
    });
    const editTool: AgentTool<any> = cache.wrap({
      name: "edit",
      label: "Edit",
      description: "edit",
      parameters: Type.Object({ path: Type.String() }),
      execute: async () => ({ content: [{ type: "text", text: "edited" }], details: {} }),
    });

    const r1 = await readTool.execute("1", { path: "a.ts", offset: 1 });
    const r2 = await readTool.execute("2", { offset: 1, path: "a.ts" });
    expect(readExecs).toBe(1);
    expect(r2).toBe(r1);
    expect(cache.getStats().hits).toBe(1);
    expect(cache.getStats().savedChars).toBeGreaterThan(0);

    // Fill beyond maxEntries=2 to verify LRU eviction
    await readTool.execute("3", { path: "b.ts" });
    await readTool.execute("4", { path: "c.ts" });
    expect(cache.getStats().entries).toBe(2);

    // Mutating tool invalidates all cached reads
    await editTool.execute("5", { path: "c.ts" });
    expect(cache.getStats().entries).toBe(0);
    expect(cache.getStats().invalidations).toBe(1);

    await readTool.execute("6", { path: "c.ts" });
    expect(readExecs).toBe(4);
  });
});

describe("Resilience E2E (loop guard + read-only tool cache invalidation)", () => {
  let workdir: string;
  const harnesses: Harness[] = [];

  beforeEach(() => {
    workdir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-resilience-e2e-"));
    fs.writeFileSync(path.join(workdir, "note.txt"), "v1\n");
    process.env.TINYCODE_HOME = path.join(workdir, ".tinycode-home");
  });

  afterEach(async () => {
    await Promise.all(harnesses.splice(0).map((h) => h.shutdown()));
    fs.rmSync(workdir, { recursive: true, force: true });
  });

  it("serves repeated read from cache and trips loop guard on 3rd identical call", async () => {
    const harness = await bootstrapHarness({
      projectRoot: workdir,
      config: { permissionMode: "auto", resilience: { maxConsecutiveIdenticalCalls: 3 } },
      mock: true,
    });
    harnesses.push(harness);

    harness.models.mockHandle!.setResponses([
      fauxAssistantMessage([fauxToolCall("read", { path: "note.txt" })]),
      fauxAssistantMessage([fauxToolCall("read", { path: "note.txt" })]),
      fauxAssistantMessage([fauxToolCall("read", { path: "note.txt" })]),
      fauxAssistantMessage("Caught by loop guard; stopping now."),
    ]);

    await harness.runtime.prompt("inspect note.txt");

    expect(harness.resilience.cache.getStats().hits).toBe(1);
    expect(harness.resilience.guard.getStats().loopBreaks).toBe(1);

    const toolResults = harness.runtime.agent.state.messages.filter((m) => m.role === "toolResult");
    const lastResultText = toolResults[toolResults.length - 1]!.content
      .map((c) => ("text" in c ? c.text : ""))
      .join("");
    expect(lastResultText).toMatch(/Loop guard triggered/i);
  });

  it("invalidates cached read after edit so subsequent read sees fresh file content", async () => {
    const harness = await bootstrapHarness({
      projectRoot: workdir,
      config: { permissionMode: "auto" },
      mock: true,
    });
    harnesses.push(harness);

    harness.models.mockHandle!.setResponses([
      fauxAssistantMessage([fauxToolCall("read", { path: "note.txt" })]),
      fauxAssistantMessage([fauxToolCall("read", { path: "note.txt" })]),
      fauxAssistantMessage([fauxToolCall("edit", { path: "note.txt", oldText: "v1", newText: "v2" })]),
      fauxAssistantMessage([fauxToolCall("read", { path: "note.txt" })]),
      fauxAssistantMessage("Updated note.txt to v2."),
    ]);

    await harness.runtime.prompt("update note.txt");

    const cacheStats = harness.resilience.cache.getStats();
    expect(cacheStats.hits).toBe(1);
    expect(cacheStats.invalidations).toBe(1);

    const toolResults = harness.runtime.agent.state.messages.filter((m) => m.role === "toolResult");
    const lastReadText = toolResults[toolResults.length - 1]!.content
      .map((c) => ("text" in c ? c.text : ""))
      .join("");
    expect(lastReadText).toContain("v2");
  });
});
