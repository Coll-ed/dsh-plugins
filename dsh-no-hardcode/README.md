# dsh-no-hardcode —— 反硬编码 + 工程规范

痛点：吃过太多硬编码和工程不规范的亏（写死绝对路径、魔法数、复制粘贴常量、静默吞异常）。

## 三层防线

1. **工程纪律（每轮注入）**：`agent/pre-step` 第 1 步把 7 条硬规矩塞进当轮上下文——不外置就别说"规范"：
   不写死路径/端口/密钥/URL、单一来源、不要魔法数、边界显式、改动最小、先读再改、收尾要验证。
2. **硬编码门禁（真实拦截）**：`tools/pre-execute` 检查 `write`/`edit` 的**新增内容**，
   一旦出现新的绝对路径（`D:\...`、`/Users/...`、UNC）→ **拒绝执行**，理由里带行号与改法。
   - 只拦**新增**（`onlyNew: true`）：存量文件里已经写死的路径不算，避免历史包袱把正常改动全锁死；
   - 文档（`.md/.txt`）与配置（`.json/.yml/.yaml/.toml/.ini/.cfg`）**天然放行**——路径本来就该在那儿；
   - 行内加 `hardcode-ok` 并写明理由 → 豁免；
   - `mode: 'warn'` 时不拦，改为下一轮开头提醒。
3. **存量体检工具 `hardcode_scan`**：扫目录，出「绝对路径 Top 文件 / TODO / 超长文件 / 反复出现的字面量（≥5 次）」报告。

## 实测（本机 2026-09-28）

| 场景 | 结果 |
|---|---|
| 写 `.ps1` 里新引入 `D:\AI\生产力\ComfyUI\...` | ❌ 被拦（真实会话里实测，文件未落盘） |
| 同样内容改成 `$env:COMFYUI_DIR` + `$PSScriptRoot` | ✅ 放行 |
| 在已含该路径的文件里改同一行 | ✅ 放行（onlyNew） |
| `.md` 里写路径 | ✅ 放行（文档） |
| 行内带 `hardcode-ok` | ✅ 放行 |

## 配置

```yaml
- id: <dsh-no-hardcode 的 entry id>
  config:
    enabled: true
    mode: deny            # deny=拦下；warn=只提醒
    onlyNew: true         # 只拦新增硬编码
    maxOffenders: 3       # 拒绝理由里列几处
    allowRegex: ''        # 片段白名单，如 'D:\\\\AI\\\\生产力' （正则）
    scanRoot: ''          # hardcode_scan 默认扫描根（默认=会话工作区）
    maxScanFiles: 400
```

## 装卸与自检

```text
dev_install_package {"dir": "D:/AI/AI专用工作间/dsh-plugins/dsh-no-hardcode"}
dev_reload_package  {"packageName": "dsh-no-hardcode"}
dev_uninject_plugin {"match": "dsh-no-hardcode"}
dev_stage_call plugtest2 {}          # 12 条断言（含本插件 5 条）
```

工具：`hardcode_scan {"path": "D:/AI/AI专用工作间"}`（可选参数，缺省扫当前会话工作区）。

## 已知边界

- 只查**绝对路径**，不查魔法数/重复代码（那些靠每轮纪律 + 你的 review；扩大检测面会显著增加误报）。
- 走 `pwsh` 脚本内容写文件（如 `Set-Content`）绕不过门禁也挡不住——门禁只覆盖 DSH 的 `write`/`edit`/`apply_patch` 工具调用。
