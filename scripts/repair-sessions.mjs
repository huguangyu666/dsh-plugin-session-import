#!/usr/bin/env node
/**
 * 修复 0.1.2 及更早版本导入的会话：把 system head 挪到第一条 surface 事件之前。
 *
 * 用法：
 *   node scripts/repair-sessions.mjs                 # 只扫描，列出有问题的会话
 *   node scripts/repair-sessions.mjs --apply         # 备份后原地修复
 *   node scripts/repair-sessions.mjs --headless      # 顺带给没有 system head 的会话补头
 *   node scripts/repair-sessions.mjs --root D:\some\sessions --json
 *
 * 需要 Node ≥ 22.15（node:zlib 的 zstd 支持）。
 */
import { listSessionLogs, repairSessionFile } from '../src/repair-sessions.js'
import { homedir } from 'node:os'
import { join } from 'node:path'

const args = process.argv.slice(2)
const has = (name) => args.includes(`--${name}`)
const value = (name, fallback) => {
  const index = args.indexOf(`--${name}`)
  return index >= 0 && args[index + 1] && !args[index + 1].startsWith('--') ? args[index + 1] : fallback
}

if (typeof globalThis.process?.versions?.node !== 'string') {
  console.error('请在 Node 下运行：node scripts/repair-sessions.mjs')
  process.exit(1)
}
try {
  await import('node:zlib').then((zlib) => {
    if (typeof zlib.zstdDecompressSync !== 'function') throw new Error('missing zstd')
  })
} catch {
  console.error(`当前 Node ${process.versions.node} 不支持 zstd，请升级到 Node ≥ 22.15 后重试`)
  process.exit(1)
}

const root = value('root', join(homedir(), '.dsh', 'sessions'))
const apply = has('apply')
const headless = has('headless')
const asJson = has('json')
const backupDir = value('backup-dir', undefined)

const files = listSessionLogs(root)
if (files.length === 0) {
  console.error(`没有在 ${root} 下找到会话日志（session.v4.jsonl.zstd）`)
  process.exit(1)
}

const results = []
for (const { file } of files) {
  try {
    results.push(repairSessionFile(file, { apply, headless, backupDir }))
  } catch (error) {
    results.push({ file, status: 'error', detail: error.message })
  }
}

const broken = results.filter((result) => result.changed)
const pending = results.filter((result) => result.status === 'headless' && !headless)
const skipped = results.filter((result) => result.status === 'skipped' || result.status === 'error')

if (asJson) {
  console.log(JSON.stringify({ root, apply, scanned: results.length, repaired: broken, pending, skipped }, null, 2))
  process.exit(0)
}

console.log(`扫描 ${results.length} 个会话（${root}）`)
for (const result of broken) {
  const action = result.action === 'move' ? '移动已有 system head' : '补一条 system head'
  console.log(`  ${apply ? '已修复' : '待修复'}  ${result.session}  ${action} → 第 ${result.at} 条（共 ${result.events} 条事件）`)
  if (result.backup) console.log(`           备份：${result.backup}`)
  if (!apply) console.log('           运行 --apply 才会写盘')
}
for (const result of pending) {
  console.log(`  可预防  ${result.session}  没有 system head，续聊后会损坏（加 --headless 一并补头）`)
}
for (const result of skipped) {
  console.log(`  跳过    ${basenameOf(result.file)}  ${result.detail ?? ''}`)
}

const repairedCount = apply ? broken.length : 0
console.log(apply
  ? `完成：修复 ${repairedCount} 个会话`
  : `完成：${broken.length} 个待修复${pending.length ? `，${pending.length} 个可预防` : ''}（未写盘，加 --apply 执行）`)

function basenameOf(file) {
  return file.split(/[\\/]/).slice(-2, -1)[0] ?? file
}
