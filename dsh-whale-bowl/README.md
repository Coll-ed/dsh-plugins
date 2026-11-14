# @dsh-external/dsh-whale-bowl

鲸鱼娘食盆：DSH 的一个小面板。喂一碗白饭，她会涨饱食度、说一句傲娇台词；放着不管会慢慢饿。

## 为什么是纯 JS

本机是 DSH 安装版（`app.asar`），没有源码 checkout，`dev_build_plugin` 的 tsc 构建跑不起来。
所以这里直接给出运行产物，**不经过构建**：

```
lib/index.js   host 侧：状态、懒衰减、持久化、web API、两个工具
lib/client.js  client 侧：conversation.view 面板（ModuleLoader 格式）
```

注入器（`dev_inject_plugin`）只认 `package.json` + `lib/`，改完代码重新注入即可。

## 状态与持久化

状态存在 `$DSH_HOME/whale-bowl/state.json`（`DSH_HOME` 未设置时退回用户主目录下的 `.dsh`）。
读盘失败会记 `console.warn`，然后按新碗重来——不静默吞。

饱食度是**懒衰减**：读取时按 `updatedAt` 到现在的分钟数扣减，不跑定时器。

## 可调参数

| 参数 | 默认 | 说明 |
|---|---|---|
| `feedGain` | 12 | 一碗饭回复多少 |
| `decayPerMinute` | 4 | 每分钟自然消耗（约 25 分钟饿透） |
| `dataDir` | 空 | 覆盖状态目录；留空走 `$DSH_HOME/whale-bowl` |

其余节奏常量在 `lib/index.js` 顶部：`DEFAULTS`、`MOOD`、`LINES`。

## HTTP 接口

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/@dsh-external/dsh-whale-bowl/api/state` | 当前状态 + 随机台词 |
| POST | `/@dsh-external/dsh-whale-bowl/api/feed` | 喂一碗，返回新状态 |

## 工具

- `whale_bowl_feed`：喂一碗白饭
- `whale_bowl_status`：查看状态

（宿主 `dsh-tools` 取不到时这两个工具不注册，面板不受影响。）
