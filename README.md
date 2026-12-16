<div align="center">

# KiteCode

**A controllable, observable terminal Coding Agent Harness — with resilience guards, `/undo` checkpoint rollback, OTLP tracing, and offline benchmarks.**

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A522.19-brightgreen)](./package.json)
[![Tests](https://img.shields.io/badge/tests-160%20passing-success)](./tests)
[![Benchmark](https://img.shields.io/badge/offline%20eval-7%2F7%20(100%25)-brightgreen)](./evals/BENCHMARK_REPORT.md)

Built on [Pi](https://github.com/earendil-works/pi) & evolved from [helsome/tinycode](https://github.com/helsome/tinycode) · TypeScript (ESM) · Cross-platform (Windows / macOS / Linux)

<br/>

[![KiteCode Live Demo Preview](./docs/demo/kitecode-preview.gif)](https://github.com/codingcode1101/KiteCode/raw/main/docs/demo/kitecode-demo.mp4)

<sub>Click the preview above to watch/download the full 1080p 50s demo video with ambient audio (<code>docs/demo/kitecode-demo.mp4</code>)</sub>

</div>

---

## Why KiteCode?

Most coding agents are either thin prompt wrappers or opaque monoliths. **KiteCode** keeps the harness small, readable, and strictly controllable — closing a **4-stage production safety & observability loop** around the Pi agent runtime:

```text
  [1. Pre-execution]  Permission Gate + Hard DENY + realpath Symlink Guard
          │
          ▼
  [2. In-execution]   429/5xx Backoff + RunGuard Loop/Budget Breaker + Read-Only LRU Cache
          │
          ▼
  [3. Post-execution] Pre-write File Checkpoints + LIFO `/undo` Rollback (Cache-Invalidating)
          │
          ▼
  [4. Observability]  Redacted JSONL Trace + OTLP Span Export + `/trace` + 7-Scenario Benchmark
```

---

## Verified Engineering Metrics

All metrics below are reproduced offline via `npm test` and `npm run eval` (zero API cost):

| Metric / Scenario | Verified Result | Evidence |
| :--- | :--- | :--- |
| **Automated Test Suite** | **160 passed / 0 failed** (unit, E2E, fault-injection, real stdio MCP, CLI smoke) | `npm test` |
| **Offline Benchmark Suite** | **7/7 (100% PASS)** | [evals/BENCHMARK_REPORT.md](./evals/BENCHMARK_REPORT.md) |
| **429 / 503 Transient Fault Recovery** | **100% recovered** (2×429 + 1×503 via exponential backoff + Equal Jitter `150→300→600 ms`) | `src/resilience/retry.ts` |
| **Loop Guard & Budget Circuit Breaker** | Trips `loop_breaker` on 3rd consecutive identical tool call (canonicalized args) | `src/resilience/run-guard.ts` |
| **Read-Only Tool Cache & Write Invalidation** | **4,760 chars saved** on repeated reads; immediate invalidation on `edit`/`write`/`bash` (0 stale reads) | `src/resilience/tool-cache.ts` |
| **Context Compaction Efficiency** | **-65.4% tokens** (12→5 messages, ~4,892→~1,691 est. tokens) | `src/context/manager.ts` |
| **LIFO `/undo` Checkpoint Rollback** | Restores edited files to exact pre-edit bytes & deletes newly created files, clearing read cache | `src/resilience/checkpoint.ts` |
| **Cross-Platform Windows Execution** | Auto-detects Git Bash (avoiding broken WSL stubs) + `taskkill /T /F` process-tree cleanup | `src/tools/bash.ts` |

---

## Core Architecture

```text
                 KiteCode TUI  (src/tui)
                      │
                      ▼
             KiteCode Runtime  (src/agent/runtime.ts)
   ┌──────────────┬───┴──────────┬──────────────┬──────────────┐
   ▼              ▼              ▼              ▼              ▼
Permissions   Resilience     Checkpoints    Telemetry       Context
(Hard DENY)  (Retry/Guard/   (Pre-write     (JSONL + OTLP  (Head+Tail
             LRU Cache)      /undo LIFO)    /trace)        Compaction)
                  │
                  ▼
         Pi Agent Core  (@earendil-works/pi-agent-core)
                  │
        ┌─────────┴──────────┐
        ▼                    ▼
     Models                Tools  (src/tools/registry.ts)
 (DashScope / OpenAI /       ├── 7 Built-in (read/write/edit/bash/grep/find/ls)
  Anthropic / DeepSeek /     ├── Progressive Skills (load_skill)
  Mock)                      ├── Stdio MCP Servers (fault-isolated)
                             └── Read-Only Sub-Agents (max 3 concurrent)
```

---

## Quick Start

### 1. Install & Build

```bash
git clone https://github.com/codingcode1101/KiteCode.git
cd KiteCode
npm install
npm run build
```

### 2. Run Offline (Zero API Key)

```bash
# Run full test suite (160 tests) and 7-scenario offline benchmark
npm test
npm run eval

# Launch interactive TUI in scripted mock mode
KITECODE_MODEL=mock npm run dev
```

### 3. Run with Real LLMs (Alibaba Bailian / DeepSeek / OpenAI / Anthropic)

**PowerShell (Windows) — Alibaba Cloud Bailian (`dashscope`):**

```powershell
$env:DASHSCOPE_API_KEY="sk-..."
node dist/cli/index.js -m dashscope/qwen-plus
# Or for coding-focused tasks:
node dist/cli/index.js -m dashscope/qwen3-coder-plus
```

**macOS / Linux:**

```bash
export DASHSCOPE_API_KEY="sk-..."   # or ANTHROPIC_API_KEY / OPENAI_API_KEY / DEEPSEEK_API_KEY
node dist/cli/index.js -m dashscope/qwen-plus
```

---

## Slash Commands

| Command | Description |
| :--- | :--- |
| `/trace` | Show latest run `traceId`, latency, tool span waterfall, retry/cache/guard metrics |
| `/undo` / `/undo list` | Revert the latest agent file edit/write (LIFO) or inspect the checkpoint stack |
| `/status` | Inspect active model, estimated context tokens, permissions, tools, and session ID |
| `/compact` | Manually summarize older turns into `<conversation-summary>` to reclaim context |
| `/sessions` / `/resume [id]` / `/new` | Manage per-directory append-only JSONL sessions |
| `/skills` / `/mcp` / `/agents` | Inspect loaded skills, MCP server statuses, and active read-only sub-agents |

---

## Key Additions Over Upstream `tinycode`

1. **Cross-Platform Windows Shell & Process Tree Cleanup** (`src/tools/bash.ts`): Avoids broken `System32\bash.exe` WSL stubs by auto-detecting Git Bash (overridable via `TINYCODE_SHELL`), and terminates timed-out/aborted grandchild processes cleanly via `taskkill /T /F`.
2. **Resilience Layer** (`src/resilience/`): `createRetryingStreamFn` (429/5xx exponential backoff + Equal Jitter + `Retry-After` + `AbortSignal`), `RunGuard` (canonical-args loop breaker + tool/token budgets), and `ReadOnlyToolCache` (bounded LRU with automatic write invalidation).
3. **Checkpoint & `/undo` Rollback** (`src/resilience/checkpoint.ts`): Captures pre-mutation file snapshots on `write`/`edit` and supports LIFO `/undo` with automatic cache invalidation.
4. **Structured Telemetry & Offline Benchmark** (`src/telemetry/`, `evals/run-benchmark.ts`): Secret-redacted JSONL traces, OTLP-compatible span export, `/trace` command, and reproducible 7-scenario benchmark (`npm run eval`).
5. **Native Alibaba Bailian (`dashscope`) Provider & TUI Fixes**: Added `dashscope` OpenAI-compatible provider (`qwen-plus`, `qwen3-coder-plus`, `qwen-max`, `qwen-turbo`), fixed double-slash autocomplete (`//help`), and fixed `Box` → `SelectList` focus forwarding in the permission approval dialog.

---

## Acknowledgements & License

- Evolved from [helsome/tinycode](https://github.com/helsome/tinycode) (MIT) and built on [Pi](https://github.com/earendil-works/pi) (`pi-agent-core`, `pi-ai`, `pi-tui`).
- Licensed under the [MIT License](./LICENSE).
