import fs from "node:fs";
import path from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { resolveWorkspacePath } from "../tools/paths.js";

export interface FileCheckpoint {
  id: number;
  timestamp: number;
  toolName: "write" | "edit";
  relativePath: string;
  absolutePath: string;
  existedBefore: boolean;
  previousContent?: string;
}

export type UndoResult =
  | {
      undone: true;
      checkpoint: FileCheckpoint;
      action: "restored" | "deleted";
      remaining: number;
    }
  | {
      undone: false;
      reason: string;
    };

export interface CheckpointOptions {
  /** Max snapshots retained in memory (default 50). */
  maxCheckpoints?: number;
  /** Optional callback invoked after an undo mutates disk (e.g. invalidate ReadOnlyToolCache). */
  onMutate?: () => void;
}

/**
 * Automatic pre-write file snapshot manager supporting LIFO `/undo` rollback.
 * Captures the pre-mutation state of any file touched by `write` or `edit`,
 * and cleanly restores previous content or removes newly created files on undo.
 */
export class FileCheckpointManager {
  private readonly stack: FileCheckpoint[] = [];
  private readonly maxCheckpoints: number;
  private readonly onMutate?: () => void;
  private nextId = 1;

  constructor(
    private readonly projectRoot: string,
    options: CheckpointOptions = {},
  ) {
    this.maxCheckpoints = Math.max(1, options.maxCheckpoints ?? 50);
    this.onMutate = options.onMutate;
  }

  get size(): number {
    return this.stack.length;
  }

  list(): readonly FileCheckpoint[] {
    return [...this.stack].reverse();
  }

  /** Wrap `write` / `edit` tools so successful mutations record a reversible snapshot. */
  wrap<T extends AgentTool<any>>(tool: T): T {
    if (tool.name !== "write" && tool.name !== "edit") return tool;
    const toolName = tool.name;

    return {
      ...tool,
      execute: async (toolCallId, params, signal, onUpdate) => {
        const rawPath =
          params && typeof params === "object" && "path" in params && typeof params.path === "string"
            ? params.path
            : undefined;

        let snapshot: Omit<FileCheckpoint, "id" | "timestamp"> | undefined;
        if (rawPath) {
          try {
            const absolutePath = resolveWorkspacePath(this.projectRoot, rawPath);
            const relativePath = path.relative(this.projectRoot, absolutePath) || rawPath;
            if (fs.existsSync(absolutePath) && fs.statSync(absolutePath).isFile()) {
              snapshot = {
                toolName,
                relativePath,
                absolutePath,
                existedBefore: true,
                previousContent: fs.readFileSync(absolutePath, "utf8"),
              };
            } else {
              snapshot = {
                toolName,
                relativePath,
                absolutePath,
                existedBefore: false,
              };
            }
          } catch {
            // Let the underlying tool surface workspace-boundary or I/O errors cleanly.
          }
        }

        const result = await tool.execute(toolCallId, params, signal, onUpdate);

        if (snapshot) {
          this.push(snapshot);
        }
        return result;
      },
    };
  }

  private push(entry: Omit<FileCheckpoint, "id" | "timestamp">): void {
    const checkpoint: FileCheckpoint = {
      id: this.nextId++,
      timestamp: Date.now(),
      ...entry,
    };
    this.stack.push(checkpoint);
    if (this.stack.length > this.maxCheckpoints) {
      this.stack.shift();
    }
  }

  /** Revert the most recent file mutation and invalidate any read caches. */
  undoLast(): UndoResult {
    const checkpoint = this.stack.pop();
    if (!checkpoint) {
      return { undone: false, reason: "Nothing to undo (no file changes recorded in this session)." };
    }

    if (checkpoint.existedBefore) {
      fs.mkdirSync(path.dirname(checkpoint.absolutePath), { recursive: true });
      fs.writeFileSync(checkpoint.absolutePath, checkpoint.previousContent ?? "", "utf8");
      this.onMutate?.();
      return {
        undone: true,
        checkpoint,
        action: "restored",
        remaining: this.stack.length,
      };
    }

    if (fs.existsSync(checkpoint.absolutePath)) {
      fs.rmSync(checkpoint.absolutePath, { force: true });
    }
    this.onMutate?.();
    return {
      undone: true,
      checkpoint,
      action: "deleted",
      remaining: this.stack.length,
    };
  }

  formatList(): string[] {
    if (this.stack.length === 0) return ["No checkpoints recorded yet."];
    return [
      `${this.stack.length} checkpoint(s) (newest first):`,
      ...this.list()
        .slice(0, 15)
        .map(
          (c) =>
            `  #${c.id} [${c.toolName}] ${c.relativePath} (${c.existedBefore ? "modified" : "created"})`,
        ),
    ];
  }
}
