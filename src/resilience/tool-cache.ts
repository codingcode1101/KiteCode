import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { canonicalizeArgs } from "./run-guard.js";

const DEFAULT_READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);
const DEFAULT_MUTATING_TOOLS = new Set(["write", "edit", "bash"]);

export interface ToolCacheOptions {
  /** Max cached entries before evicting least-recently-used (default 128). */
  maxEntries?: number;
  /** Tools whose results are safe to cache until a workspace mutation occurs. */
  readOnlyTools?: ReadonlySet<string>;
  /** Tools that invalidate cached workspace reads when invoked. */
  mutatingTools?: ReadonlySet<string>;
}

export interface ToolCacheStats {
  hits: number;
  misses: number;
  invalidations: number;
  entries: number;
  /** Estimated characters saved by returning cached results without re-running I/O. */
  savedChars: number;
}

/**
 * Bounded LRU cache for idempotent read-only workspace tools (`read`, `grep`, `find`, `ls`).
 * Any mutating tool call (`write`, `edit`, `bash`) invalidates cached entries immediately
 * so the model never observes stale file contents after an edit.
 */
export class ReadOnlyToolCache {
  private readonly maxEntries: number;
  private readonly readOnlyTools: ReadonlySet<string>;
  private readonly mutatingTools: ReadonlySet<string>;
  private readonly cache = new Map<string, AgentToolResult<any>>();

  private hits = 0;
  private misses = 0;
  private invalidations = 0;
  private savedChars = 0;

  constructor(options: ToolCacheOptions = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? 128);
    this.readOnlyTools = options.readOnlyTools ?? DEFAULT_READ_ONLY_TOOLS;
    this.mutatingTools = options.mutatingTools ?? DEFAULT_MUTATING_TOOLS;
  }

  isReadOnly(toolName: string): boolean {
    return this.readOnlyTools.has(toolName);
  }

  isMutating(toolName: string): boolean {
    return this.mutatingTools.has(toolName);
  }

  makeKey(toolName: string, params: unknown): string {
    return `${toolName}:${canonicalizeArgs(params ?? {})}`;
  }

  get(key: string): AgentToolResult<any> | undefined {
    const existing = this.cache.get(key);
    if (!existing) {
      this.misses += 1;
      return undefined;
    }
    // Refresh LRU order.
    this.cache.delete(key);
    this.cache.set(key, existing);
    this.hits += 1;
    this.savedChars += estimateResultChars(existing);
    return existing;
  }

  set(key: string, result: AgentToolResult<any>): void {
    if (this.cache.has(key)) {
      this.cache.delete(key);
    } else if (this.cache.size >= this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(key, result);
  }

  invalidateAll(): void {
    if (this.cache.size > 0) {
      this.cache.clear();
      this.invalidations += 1;
    }
  }

  getStats(): ToolCacheStats {
    return {
      hits: this.hits,
      misses: this.misses,
      invalidations: this.invalidations,
      entries: this.cache.size,
      savedChars: this.savedChars,
    };
  }

  /** Wrap a tool so read-only calls hit/fill the cache and mutating calls invalidate it. */
  wrap<T extends AgentTool<any>>(tool: T): T {
    if (this.isReadOnly(tool.name)) {
      return {
        ...tool,
        execute: async (toolCallId, params, signal, onUpdate) => {
          const key = this.makeKey(tool.name, params);
          const cached = this.get(key);
          if (cached) return cached;
          const result = await tool.execute(toolCallId, params, signal, onUpdate);
          this.set(key, result);
          return result;
        },
      };
    }

    if (this.isMutating(tool.name)) {
      return {
        ...tool,
        execute: async (toolCallId, params, signal, onUpdate) => {
          try {
            return await tool.execute(toolCallId, params, signal, onUpdate);
          } finally {
            // Invalidate even if a partial mutation happened before throwing.
            this.invalidateAll();
          }
        },
      };
    }

    return tool;
  }
}

function estimateResultChars(result: AgentToolResult<any>): number {
  let chars = 0;
  for (const part of result.content) {
    if (part.type === "text") chars += part.text.length;
  }
  return chars;
}
