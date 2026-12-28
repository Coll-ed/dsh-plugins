# dsh-gate —— 把工作纪律从「提示词建议」变成「执行前闸门」

`dsh-careful` 那十条规则写在 systemPrompt 里，本质是**建议**：模型在压力下（上下文长、任务急、连着改几处）会跳过，而且跳过了没有任何痕迹——用户只能靠"感觉效果甚微"。这个插件补的是那部分**能机械判定**的规则：它挂在工具执行链上，拦下来时模型收到的是 `Error: …`，绕不过去，且每次拦截都落盘可统计。

## 三条闸门

| 闸门 | 拦什么 | 允许的条件 |
|---|---|---|
| **A. read-before-write** | `write` / `edit` 一个**已存在且非空**的文件 | 本会话 `read` 过它，或本会话自己写过它，或文件不存在/为空 |
| **B. destructive-guard** | `pwsh` / `bash` 里的 `Remove-Item`、`Clear-Content`、`Move-Item`、`rm -rf`、`del`、`rmdir`、`git reset --hard`、`git clean -fd`、`Format-Volume`、`robocopy /MIR` | 目标路径本会话跑过 `Test-Path` / `Get-Item` / `Resolve-Path` / `Get-ChildItem`，或这条命令自己带 `Test-Path` 守卫 |
| **C. here-string-guard** | shell 里用 here-string / heredoc **往文件写内容**（`Set-Content` / `Add-Content` / `Out-File` / `>` / `Tee-Object`） | 一律拦；改用 `write` 工具。here-string 只喂管道（不落盘）放行 |

## 机制（官方契约，别自己发明）

来自 `dsh-tools/lib/pipeline.js`：

```js
// pre-execute 之后、审批之后、真正 dispatch 之前
const denial = this.tools.checkGuards(exec)
if (denial !== void 0) → result = { content: [{type:'text', text: `Error: ${denialReason}`}], isError: true }

// 所以插件侧只要：
ctx.tools.guard((exec) => undefined | '拒绝理由' | { reason, info })
ctx.on('tools/post-execute', async (exec, result, next) => { const d = await next(); /* 记账 */ return d })
```

- `exec` 的字段：`name` / `arguments`（deep-frozen）/ `agent` / `signal` / `callId` / `rootCallId` / `toolSet` / `parent`。
- 会话键取 `exec.agent.session.id`，退化为 `exec.agent.id`；最多记 32 个会话，LRU 淘汰。
- **闸门自己抛错一律放行**——宁可漏拦，不可误伤整轮。

## 配置

`cordis.patch.yml` 的 entry config（都可单独关）：

```yaml
- id: dsh-gate
  name: dsh-gate
  config:
    enabled: true
    readBeforeWrite: true
    destructiveGuard: true
    hereStringGuard: true
    log: true
```

拦截日志：`$DSH_HOME/dsh-gate/gate.log`（一行一条，含时间、工具名、目标）。要统计违规率就数这个文件。

## 自检

```bash
node tests/verify.mjs     # 24 项：路径归一 / 三条闸门 / 记账
```

宿主接线另做过实拦验证（2026-11-17）：

| 场景 | 结果 |
|---|---|
| `write` 一个没读过的 46 字节文件 | **拦**，`Error: dsh-gate：… 已存在（46 字节）且本会话没读过` |
| 先 `read` 再 `write` 同一个文件 | 放行，写入成功 |
| `Remove-Item` 未验证的目录 | **拦**，要求先 `Test-Path` |
| 同一条命令里带 `Test-Path` 再删 | 放行，删除成功 |
| `Set-Content -Value @'…'@` | **拦**，要求改用 `write` |

## 边界（说清楚它管不到什么）

- 管不到「查证是否充分」「总结写没写」「有没有敷衍」——那些没有可判定的信号，仍靠 `dsh-careful` 的文本约束。
- 管不到子智能体之外的工具（如 MCP 工具自带的写入）、也管不到模型直接输出的文件内容。
- `destructiveGuard` 对**变量/通配**路径会偏严（找不到可核对路径就拦），这是刻意选的：宁可让你把路径写明确。
