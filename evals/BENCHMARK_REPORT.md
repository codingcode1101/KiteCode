# KiteCode Agent Harness Offline Benchmark Report

- **Generated**: 2026-12-16T13:46:16.076Z
- **Environment**: Node v24.19.0 · win32 x64
- **Overall Pass Rate**: **7/7 (100%)**

| Scenario | Category | Status | Duration | Key Result |
| :--- | :--- | :--- | ---: | :--- |
| `bugfix-e2e` | end-to-end | PASS | 252 ms | 4-step bash→read→edit→bash loop fixed broken fixture and emitted 5 OTLP spans |
| `transient-429-recovery` | resilience | PASS | 1 ms | Recovered from 2×429 + 1×503 transient faults via exponential backoff (150→300→600 ms) |
| `loop-guard-breaker` | resilience | PASS | 18 ms | Tripped loop_breaker on 3rd consecutive identical read() and steered model to terminate |
| `readonly-cache-invalidation` | efficiency | PASS | 13 ms | Served 2 cached reads (4760 chars saved), invalidated on edit, zero stale reads |
| `security-boundary-and-deny` | safety | PASS | 4 ms | Hard-denied catastrophic `rm -rf /` even in auto mode and blocked `../` workspace escape |
| `context-compaction-efficiency` | efficiency | PASS | 0 ms | Compacted 12→5 msgs (~4892→~1691 tokens, -65.4%) |
| `checkpoint-undo-rollback` | safety | PASS | 9 ms | LIFO /undo deleted newly created file and restored edited file to exact pre-edit bytes |
