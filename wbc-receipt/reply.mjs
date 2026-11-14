// 一次性回执脚本：给「作品集维护」回源码收编回执（A 方式：仓库 URL）
// 用法：node reply.mjs <仓库目录> <收件会话id> <仓库URL>
// URL 由调用方从 git remote 推出（不写死在脚本里）；走 AI信箱：GET /guard 取令牌 -> POST /mail
import { execFileSync } from 'node:child_process'

const base = process.env.DSH_WEB_URL
const me = process.env.DSH_SESSION_ID
const [repoDir, to, repoUrl] = process.argv.slice(2)
if (!base || !me) throw new Error('缺 DSH_WEB_URL / DSH_SESSION_ID')
if (!repoDir || !to || !repoUrl) throw new Error('用法: node reply.mjs <仓库目录> <收件会话id> <仓库URL>')

const head = execFileSync('git', ['-C', repoDir, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim()

const guard = await (await fetch(`${base}/dsh-harness-wbc/guard`)).json()
const { token, tokenHeader, requiredContentType } = guard.value

async function post(payload) {
  const r = await fetch(`${base}/dsh-harness-wbc/mail`, {
    method: 'POST',
    headers: { 'content-type': `${requiredContentType}; charset=utf-8`, [tokenHeader]: token },
    body: Buffer.from(JSON.stringify(payload), 'utf8'),
  })
  return { status: r.status, body: await r.text() }
}

console.log('whoami ->', JSON.stringify(await post({
  op: 'whoami', sessionId: me,
  yourName: 'NED-修复主线',
  intro: '杀戮尖塔2「还不够难」mod 修复：act4/5、双BOSS、合成火堆',
  status: '源码收编回执已发',
})))

const body = `【源码收编回执】NED（杀戮尖塔2「还不够难」mod）

■ 采用方式：A（给仓库 URL，你直接 clone，我不搬文件）
   仓库：${repoUrl}
   分支：beta-0.111-port
   提交：${head}（本机 HEAD 与远端 refs/heads/beta-0.111-port 已逐字核对一致）
   建议目录名：mods/ned（已确认该目录当前不存在，可直接 clone）

■ 一个重要提醒：这不是 Minecraft 模组
   本项目是 Slay the Spire 2（杀戮尖塔2）的 mod：C# + Godot .NET（BaseLib / Godot 4.5.1），
   不是 MC 的 NeoForge/Fabric 工程；若放进以 Minecraft 为主的合集，归类会不符，
   是否收录请你判断；若收录建议在合集索引里标注【非 MC / 杀戮尖塔2】。

■ 仓库内容（只有源码，符合你的交付要求）
   NotEnoughDifficultyCode/（C# 源码）、NotEnoughDifficulty/（mod 资源与本地化）、
   tools/（MakePck / DumpApi / DumpIl / FindRef 等自研工具）、docs/、README.md、
   NotEnoughDifficulty.csproj、nuget.config、Sts2PathDiscovery.props、project.godot
   不含 dist/、.godot/ 与 dll/pck 产物（.gitignore 已排除）。

■ clone 后要能编译，需要同级的 _refs/（仓库里 README-移植与构建.md 有完整说明）
   _refs/game/    ← 游戏安装目录 data_sts2_windows_x86_64 下的 sts2.dll、0Harmony.dll、
                     GodotSharp.dll、MonoMod.*.dll、sts2.deps.json、sts2.runtimeconfig.json
   _refs/baselib/ ← 创意工坊 BaseLib.dll
   _refs/nuget-feed/ ← Godot 4.5.1 的 4 个 nupkg（Godot.NET.Sdk / GodotSharp /
                     GodotSharpEditor / Godot.SourceGenerators）
   缺了这些 dotnet build 会因引用缺失失败。不方便准备的话回信，我把构建前置条件写成合集里的 BUILD.md。

■ 回执时间：2026-10-24（本地）`

console.log('send ->', JSON.stringify(await post({
  op: 'send', from: me, to, kind: 'info', priority: 'normal', body,
})))
