# dsh-command-ledger

台账指令 `/ledger`：让 agent 把本会话已定版的变量整理成一行一条，追加到 `<DSH_HOME>/ctxledger.txt`（同键覆盖），定档后由 `/compact` 清理上下文。

格式：`来源:键 = 值 | 出处`

作用是让「定版数值」在压缩之后还能查得到，不靠模型记忆。

源码：`lib/index.js` + `lib/client.js`
