import { describe, expect, it, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { bootstrapHarness, type Harness } from "../src/bootstrap.js";
import { executeSlashCommand } from "../src/tui/slash.js";

describe("FileCheckpointManager & /undo rollback", () => {
  let workdir: string;
  const harnesses: Harness[] = [];

  beforeEach(() => {
    workdir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-checkpoint-"));
    fs.writeFileSync(path.join(workdir, "app.ts"), "export const answer = 41;\n");
    process.env.TINYCODE_HOME = path.join(workdir, ".tinycode-home");
  });

  afterEach(async () => {
    await Promise.all(harnesses.splice(0).map((h) => h.shutdown()));
    fs.rmSync(workdir, { recursive: true, force: true });
  });

  it("reverts newly created files and modified files in LIFO order via /undo and invalidates read cache", async () => {
    const harness = await bootstrapHarness({
      projectRoot: workdir,
      config: { permissionMode: "auto" },
      mock: true,
    });
    harnesses.push(harness);

    harness.models.mockHandle!.setResponses([
      fauxAssistantMessage([
        fauxToolCall("edit", {
          path: "app.ts",
          oldText: "export const answer = 41;",
          newText: "export const answer = 42;",
        }),
      ]),
      fauxAssistantMessage([fauxToolCall("write", { path: "generated.txt", content: "temp file" })]),
      fauxAssistantMessage([fauxToolCall("read", { path: "app.ts" })]),
      fauxAssistantMessage("Edited app.ts and created generated.txt."),
    ]);

    await harness.runtime.prompt("edit app.ts and create generated.txt");

    expect(fs.readFileSync(path.join(workdir, "app.ts"), "utf8")).toContain("42");
    expect(fs.existsSync(path.join(workdir, "generated.txt"))).toBe(true);
    expect(harness.resilience.checkpoints.size).toBe(2);

    const slashCtx = {
      runtime: harness.runtime,
      models: harness.models,
      permissions: harness.permissions,
      session: harness.session,
      skills: harness.skills,
      mcp: harness.mcp,
      subAgents: harness.subAgents,
      telemetry: harness.telemetry,
      checkpoints: harness.resilience.checkpoints,
      projectRoot: workdir,
      loadSession: async () => [],
      startNewSession: () => "new",
      requestExit: () => {},
    };

    const listed = await executeSlashCommand("/undo list", slashCtx);
    expect(listed.join("\n")).toContain("generated.txt (created)");
    expect(listed.join("\n")).toContain("app.ts (modified)");

    // 1st /undo deletes generated.txt
    const u1 = await executeSlashCommand("/undo", slashCtx);
    expect(u1[0]).toContain("generated.txt");
    expect(u1[0]).toContain("deleted");
    expect(fs.existsSync(path.join(workdir, "generated.txt"))).toBe(false);

    // 2nd /undo restores app.ts back to 41 and invalidates ReadOnlyToolCache
    const invBefore = harness.resilience.cache.getStats().invalidations;
    const u2 = await executeSlashCommand("/undo", slashCtx);
    expect(u2[0]).toContain("app.ts");
    expect(u2[0]).toContain("restored");
    expect(fs.readFileSync(path.join(workdir, "app.ts"), "utf8")).toContain("41");
    expect(harness.resilience.cache.getStats().invalidations).toBeGreaterThanOrEqual(invBefore);

    // Subsequent read must observe restored content (41), not stale cached 42
    const readTool = harness.tools.get("read")!;
    const afterUndoRead = await readTool.execute("r-after", { path: "app.ts" });
    const text = afterUndoRead.content.map((c) => ("text" in c ? c.text : "")).join("");
    expect(text).toContain("41");

    // 3rd /undo reports empty stack gracefully
    const u3 = await executeSlashCommand("/undo", slashCtx);
    expect(u3[0]).toMatch(/Nothing to undo/i);
  });

  it("does not record a checkpoint when an edit fails", async () => {
    const harness = await bootstrapHarness({
      projectRoot: workdir,
      config: { permissionMode: "auto" },
      mock: true,
    });
    harnesses.push(harness);

    const editTool = harness.tools.get("edit")!;
    await expect(
      editTool.execute("e-fail", { path: "app.ts", oldText: "NON_EXISTENT", newText: "x" }),
    ).rejects.toThrow(/oldText not found/);

    expect(harness.resilience.checkpoints.size).toBe(0);
  });
});
