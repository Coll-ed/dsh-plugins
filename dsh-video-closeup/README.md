# dsh-video-closeup

视频精读。按固定四阶段走，工具只当眼睛和记事本：

1. **画风** `closeup_style` —— 开头随机 1 帧 + 结尾左右 2 帧合成，只看画风，写一句预估
2. **关键帧** `closeup_parts` —— 四分（构图/人物/背景/特效）→ 锚点判重 → 挑部位 → 单独一轮精读
3. **平均帧** `closeup_scan` —— 低阈值均匀帧 + 每格差分数字 → 逐格写 `XX秒:视角，在干什么，有什么变化`
4. **合并** `closeup_ledger op:conclude` —— 五条轨迹 + 七问 → 推测「发生了什么 / 讲了什么」

测量归工具（含 `closeup_motion` 的差分热图与相位），判断归模型：画风是什么、角色出没出现过、哪个部位值得精读、背景静止还是循环、谁先动、讲了什么 —— 一律不给结论词，只给数字和材料。

配套文档：`KNOWLEDGE.md`（解读资料库 · 15 章）、`METHODOLOGY.md`（四阶段方法）。

源码：`index.js` + `lib/{bin,frame,ledger,parts,report,scan}.js`
