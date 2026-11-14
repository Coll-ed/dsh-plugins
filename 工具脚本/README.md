# 工具脚本

散装的命令行工具，都服务于具体任务，不是插件。来源：`D:\AI\AI工具箱\` 根目录 + `wechat-digest`。

| 文件 | 作用 |
|---|---|
| `lesson_driver.mjs` | 课程自动播放驱动（进度、暂停、下一节） |
| `course_autoplay.js` | 同上，注入页面的版本 |
| `open_lesson.mjs` | 打开指定课程节次 |
| `probe_speed.mjs` | 探测播放器倍速上限 |
| `probe_stealth.mjs` | 探测无痕/反检测相关的浏览器行为 |
| `probe_video.sh` / `probe_video2.sh` / `probe_video3.sh` | 视频流探测的三个迭代版本（直链、分片、签名参数） |
| `grab_frames.sh` | 按时间点抓帧 |
| `shot_page.mjs` | 页面截图（带等待与视口控制） |
| `install_mod.py` | 游戏 mod 安装脚本 |
| `eratw_fetch.sh` / `eraTW_update.bat` | eraTW 数据抓取与更新 |
| `wechat-digest-server.mjs` | 微信摘要服务 |

这些脚本依赖各自的运行环境（浏览器、ffmpeg、Python 包），单独拿出来不一定能直接跑；保留的是实现思路与调用方式。
