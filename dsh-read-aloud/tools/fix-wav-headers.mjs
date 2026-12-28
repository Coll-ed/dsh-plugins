/**
 * 就地修补缓存里所有 WAV 的长度字段。
 *
 * 背景：DeepSeek TTS 返回流式 WAV（RIFF/data 长度写成 0xFFFFFFFF），浏览器解码器不认。
 * 插件已在「写入」和「读取」两处修头，所以新文件不会再坏；这个脚本是给**修复前留下的
 * 老文件**用的（幂等，已经是好的会被跳过）。
 *
 * 用法：node tools/fix-wav-headers.mjs [缓存目录]
 */
import { readFileSync, readdirSync, writeFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const RIFF_UNKNOWN = 0xffffffff
const dir = process.argv[2] ?? join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'dsh-read-aloud', 'cache')

function repair(buf) {
  if (buf.length < 45) return { buf, changed: false }
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return { buf, changed: false }
  let changed = false
  if (buf.readUInt32LE(4) === RIFF_UNKNOWN) { buf.writeUInt32LE(buf.length - 8, 4); changed = true }
  let offset = 12
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4)
    const size = buf.readUInt32LE(offset + 4)
    if (id === 'data') {
      if (size === RIFF_UNKNOWN) { buf.writeUInt32LE(buf.length - offset - 8, offset + 4); changed = true }
      break
    }
    if (size === RIFF_UNKNOWN) break
    offset += 8 + size + (size % 2)
  }
  return { buf, changed }
}

let files = []
try {
  files = readdirSync(dir).filter((n) => n.endsWith('.wav'))
} catch {
  console.log('缓存目录不存在：' + dir)
  process.exit(0)
}

let fixed = 0
for (const name of files) {
  const file = join(dir, name)
  const buf = readFileSync(file)
  const result = repair(buf)
  if (!result.changed) {
    console.log('  已正常，跳过  ' + name.slice(0, 10) + '…')
    continue
  }
  writeFileSync(file, result.buf)
  fixed += 1
  console.log('  已修  ' + name.slice(0, 10) + '…  riff=' + result.buf.readUInt32LE(4) +
    ' data=' + result.buf.readUInt32LE(40) + '  ' + (statSync(file).size / 1048576).toFixed(2) + ' MB')
}
console.log(`\n共 ${files.length} 个，修补 ${fixed} 个（目录：${dir}）`)
