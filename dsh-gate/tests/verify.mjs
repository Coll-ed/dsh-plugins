/**
 * dsh-gate 自检 —— node tests/verify.mjs
 * 只测纯判定逻辑（rules.js）；宿主接线（guard/post-execute）由注入后的实拦测试覆盖。
 */

import assert from 'node:assert/strict'

import {
  checkDestructive,
  checkHereString,
  checkReadBeforeWrite,
  createState,
  extractPaths,
  normPath,
  recordVerifiedFromCommand,
} from '../lib/rules.js'

let passed = 0
const failures = []

function ok(label, fn) {
  try {
    fn()
    passed += 1
    console.log(`  ✓ ${label}`)
  } catch (error) {
    failures.push({ label, error })
    console.log(`  ✗ ${label}\n      ${error.message}`)
  }
}

const S = (arr) => new Set(arr)

console.log('\n[路径归一]')
ok('斜杠统一、Windows 小写、去尾斜杠', () => {
  const a = normPath('D:/AI/AI实验室/_plugins/dsh-gate/')
  const b = normPath('d:\\AI\\AI实验室\\_plugins\\dsh-gate')
  assert.equal(a, b)
})
ok('去引号与空白', () => {
  assert.equal(normPath('  "C:\\tmp\\a.txt"  '), normPath('C:/tmp/a.txt'))
})
ok('非字符串返回空串', () => {
  assert.equal(normPath(undefined), '')
  assert.equal(normPath(null), '')
})

console.log('\n[A. read-before-write]')
ok('新建文件放行（磁盘上没有）', () => {
  const v = checkReadBeforeWrite({ toolName: 'write', filePath: 'C:\\x\\new.md', state: createState(), exists: false, size: 0 })
  assert.equal(v.ok, true)
})
ok('改已存在且非空、没读过 → 拦', () => {
  const v = checkReadBeforeWrite({ toolName: 'write', filePath: 'C:\\x\\old.md', state: createState(), exists: true, size: 4096 })
  assert.equal(v.ok, false)
  assert.match(v.reason, /没读过/)
})
ok('读过之后放行', () => {
  const state = createState()
  state.read.add(normPath('C:\\x\\old.md'))
  const v = checkReadBeforeWrite({ toolName: 'write', filePath: 'C:/x/old.md', state, exists: true, size: 4096 })
  assert.equal(v.ok, true)
})
ok('本会话自己写过的（内容已知）放行', () => {
  const state = createState()
  state.wrote.add(normPath('C:\\x\\mine.md'))
  const v = checkReadBeforeWrite({ toolName: 'edit', filePath: 'C:\\x\\mine.md', state, exists: true, size: 999 })
  assert.equal(v.ok, true)
})
ok('空文件放行（读不出东西，没什么可毁）', () => {
  const v = checkReadBeforeWrite({ toolName: 'write', filePath: 'C:\\x\\empty.md', state: createState(), exists: true, size: 0 })
  assert.equal(v.ok, true)
})
ok('edit 也受管；read 工具本身不受管', () => {
  assert.equal(checkReadBeforeWrite({ toolName: 'edit', filePath: 'C:\\y.md', state: createState(), exists: true, size: 10 }).ok, false)
  assert.equal(checkReadBeforeWrite({ toolName: 'read', filePath: 'C:\\y.md', state: createState(), exists: true, size: 10 }).ok, true)
})
ok('非写入工具一律放行', () => {
  assert.equal(checkReadBeforeWrite({ toolName: 'pwsh', state: createState(), exists: true, size: 10 }).ok, true)
})

console.log('\n[B. destructive-guard]')
ok('普通命令放行', () => {
  assert.equal(checkDestructive({ command: 'Get-ChildItem D:\\AI' }).ok, true)
  assert.equal(checkDestructive({ command: 'node tests/verify.mjs' }).ok, true)
})
ok('Remove-Item 目标未验证 → 拦', () => {
  const v = checkDestructive({ command: 'Remove-Item -Recurse -Force "D:\\AI\\build"', verified: S([]) })
  assert.equal(v.ok, false)
  assert.match(v.reason, /没验证过/)
})
ok('先测过路径就放行', () => {
  const v = checkDestructive({
    command: 'Remove-Item -Recurse -Force "D:\\AI\\build"',
    verified: S([normPath('D:\\AI\\build')]),
  })
  assert.equal(v.ok, true)
})
ok('命令自带 Test-Path 守卫就放行', () => {
  const v = checkDestructive({ command: 'if (Test-Path "D:\\AI\\build") { Remove-Item "D:\\AI\\build" -Recurse }', verified: S([]) })
  assert.equal(v.ok, true)
})
ok('rm -rf 也要过闸', () => {
  const v = checkDestructive({ command: 'rm -rf /tmp/build', verified: S([]) })
  assert.equal(v.ok, false)
})
ok('没有可核对路径的破坏性命令 → 拦（要求写明确）', () => {
  const v = checkDestructive({ command: 'Remove-Item -Recurse -Force $env:TEMP\\*', verified: S([]) })
  assert.equal(v.ok, false)
})
ok('git reset --hard / git clean -fd 受管', () => {
  assert.equal(checkDestructive({ command: 'git reset --hard HEAD~1', verified: S([]) }).ok, false)
  assert.equal(checkDestructive({ command: 'git clean -fd', verified: S([]) }).ok, false)
})
ok('extractPaths 认得引号路径、盘符路径、-Path 参数', () => {
  const paths = extractPaths('Remove-Item "D:\\AI\\a b" -Path C:\\tmp\\c.txt')
  assert.ok(paths.length >= 2)
})

console.log('\n[C. here-string-guard]')
ok('here-string + Set-Content → 拦', () => {
  const v = checkHereString({ command: "Set-Content -Path out.md -Value @'\n# 标题\n'@" })
  assert.equal(v.ok, false)
  assert.match(v.reason, /write/)
})
ok('here-string 只喂管道 → 放行', () => {
  assert.equal(checkHereString({ command: "@'\nabc\n'@ | ForEach-Object { $_.Length }" }).ok, true)
})
ok('bash heredoc 落盘 → 拦', () => {
  const v = checkHereString({ command: 'cat > notes.md <<EOF\nhello\nEOF' })
  assert.equal(v.ok, false)
})
ok('普通命令放行', () => {
  assert.equal(checkHereString({ command: 'node --version' }).ok, true)
  assert.equal(checkHereString({ command: 'Get-Content a.txt | Select-Object -First 3' }).ok, true)
})

console.log('\n[记账]')
ok('Test-Path / Get-Item 会让你「验证过」那个路径', () => {
  const state = createState()
  const n = recordVerifiedFromCommand(state, 'Test-Path "D:\\AI\\build"')
  assert.equal(n, 1)
  assert.ok(state.verified.has(normPath('D:\\AI\\build')))
})
ok('不含验证动词的命令不记账', () => {
  const state = createState()
  const n = recordVerifiedFromCommand(state, 'Write-Host hello')
  assert.equal(n, 0)
  assert.equal(state.verified.size, 0)
})

console.log(`\n${failures.length === 0 ? 'PASS' : 'FAIL'} — ${passed} 项通过，${failures.length} 项失败`)
if (failures.length > 0) {
  for (const f of failures) console.error(`\n[${f.label}]\n${f.error.stack}`)
  process.exitCode = 1
}
