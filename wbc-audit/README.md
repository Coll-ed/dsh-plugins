# wbc-audit

AI 信箱（`dsh-harness-wbc`）的审计工具，从 `_tmp-inspect/wbc-audit` 收集。

| 文件 | 作用 |
|---|---|
| `scan.mjs` | 扫描信箱目录，收集原始记录 |
| `audit.mjs` | 按规则审计投递/唤醒行为 |
| `verify-accused.mjs` | 对被指认的条目做二次核验 |
| `audit-out.txt` | 一次实际审计的输出（10.5 KB） |
| `acks.md` | 审计结论与确认记录 |

用途：排查「信寄到了但对方没醒」「单向死信」「身份错位」这类信箱故障时，用它把事实先钉住，再改代码。
