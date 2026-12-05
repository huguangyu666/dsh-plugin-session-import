/**
 * repair-sessions 单元测试：旧导入会话的 head 搬移 / 补头 / seq 重排 / zstd 往返。
 * 运行：node --test test-repair-sessions.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import {
  assertRepairedSession,
  decodeSessionLog,
  diagnoseSession,
  encodeSessionLog,
  planSessionRepair,
  splitZstdFrames,
} from './src/repair-sessions.js'

const header = { type: 'session', version: 4, id: 'import-test', createdAt: 1, cwd: 'C:\\tmp', isSeeded: false, delegationDepth: 0 }

let seq = 0
const event = (type, data = {}, extra = {}) => ({ type, seq: seq++, time: 1000 + seq, data, ...extra })
const surface = (type, data = {}, extra = {}) => event(type, data, { surfaceOp: 'append', ...extra })

/** 0.1.2 导入 + 续聊一轮后的形状：head 出现在第一条 surface 之后 */
function brokenSession() {
  seq = 0
  return [
    event('session/title', { title: '导入的会话', messageSeqs: [] }),
    event('turn/start', { turn: 1 }),
    event('step/start', { turn: 1, step: 1 }),
    surface('user/message', { message: { id: 'u1', role: 'user', content: [{ type: 'text', text: '你好' }] } }),
    surface('assistant/message', { message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: '你好！' }] } }),
    event('step/end', { turn: 1, step: 1 }),
    event('turn/end', { turn: 1 }),
    event('turn/start', { turn: 2 }),
    event('step/start', { turn: 2, step: 1 }),
    surface('system/message', { turn: 2, step: 1, message: { id: 's1', role: 'system', content: [], source: { kind: 'system-prompt' } } }),
    surface('user/message', { message: { id: 'u2', role: 'user', content: [{ type: 'text', text: '继续' }] } }),
  ]
}

/** 只导入、还没续聊过的形状：完全没有 system/message */
function headlessSession() {
  seq = 0
  return [
    event('session/title', { title: '导入的会话', messageSeqs: [] }),
    event('turn/start', { turn: 1 }),
    event('step/start', { turn: 1, step: 1 }),
    surface('user/message', { message: { id: 'u1', role: 'user', content: [{ type: 'text', text: '你好' }] } }),
    event('step/end', { turn: 1, step: 1 }),
    event('turn/end', { turn: 1 }),
  ]
}

test('diagnose：健康会话 / head 在后 / 完全没有 head', () => {
  const broken = brokenSession()
  assert.equal(diagnoseSession(header, broken).status, 'misplaced-head')
  assert.equal(diagnoseSession(header, broken).firstSurfaceIndex, 3)

  const headless = headlessSession()
  assert.equal(diagnoseSession(header, headless).status, 'headless')
  assert.equal(diagnoseSession(header, headless).firstSurfaceIndex, 3)
})

test('plan：把续聊时追加的 system head 搬到第一条 surface 之前', () => {
  const events = brokenSession()
  const plan = planSessionRepair(header, events)
  assert.equal(plan.changed, true)
  assert.equal(plan.action, 'move')
  assert.equal(plan.at, 3)

  const repaired = plan.events
  assert.deepEqual(repaired.map((item) => item.type), [
    'session/title', 'turn/start', 'step/start', 'system/message',
    'user/message', 'assistant/message', 'step/end', 'turn/end',
    'turn/start', 'step/start', 'user/message',
  ])
  // head 落在打开的第一个 step 内
  assert.equal(repaired[3].data.turn, 1)
  assert.equal(repaired[3].data.step, 1)
  // seq 连续
  assert.deepEqual(repaired.map((item) => item.seq), repaired.map((_, index) => index))
  // 原文件里 turn 2 的 user 消息 seq 关系保持
  assert.equal(repaired[10].data.message.id, 'u2')
  assertRepairedSession(header, repaired)
  assert.equal(diagnoseSession(header, repaired).status, 'ok')
})

test('plan：没有 head 时补一条与 0.1.3 相同形状的占位 head', () => {
  const events = headlessSession()
  events[0].data.messageSeqs = [3]
  const plan = planSessionRepair(header, events)
  assert.equal(plan.action, 'insert')
  const head = plan.events[3]
  assert.equal(head.type, 'system/message')
  assert.equal(head.surfaceOp, 'append')
  assert.equal(head.data.turn, 1)
  assert.equal(head.data.step, 1)
  assert.deepEqual(head.data.message.content, [])
  assert.deepEqual(head.data.message.source, { kind: 'system-prompt' })
  assert.ok(head.data.message.id)
  // seq 引用同步右移：标题的 messageSeqs 指向原来的 seq 3（现在是 4）
  assert.deepEqual(plan.events[0].data.messageSeqs, [4])
  assertRepairedSession(header, plan.events)
})

test('plan：修复后的日志再规划一次是幂等的', () => {
  const repaired = planSessionRepair(header, brokenSession()).events
  const again = planSessionRepair(header, repaired)
  assert.equal(again.changed, false)
  assert.equal(again.status, 'ok')
})

test('plan：head 不在打开的 step 内时拒绝修改', () => {
  seq = 0
  const events = [
    event('turn/start', { turn: 1 }),
    surface('user/message', { message: { id: 'u1', role: 'user', content: [] } }),
  ]
  const plan = planSessionRepair(header, events)
  assert.equal(plan.changed, false)
  assert.equal(plan.status, 'skipped')
})

test('zstd 多帧日志可读，写回时首帧只放 header 行', () => {
  const events = brokenSession()
  const lines = [JSON.stringify(header), ...events.map((item) => JSON.stringify(item))]
  const split = Math.floor(lines.length / 2)
  const buffer = Buffer.concat([
    zstdCompressSync(Buffer.from(lines.slice(0, split).join('\n') + '\n')),
    zstdCompressSync(Buffer.from(lines.slice(split).join('\n') + '\n')),
  ])
  const decoded = decodeSessionLog(buffer)
  assert.equal(decoded.header.id, 'import-test')
  assert.equal(decoded.events.length, events.length)

  // 远端 DSH 的 readFirstZstdLine 只解第一帧，并断言它恰好是一行 header
  const encoded = encodeSessionLog(decoded.header, decoded.events, { chunkBytes: 64 })
  const frames = splitZstdFrames(encoded)
  assert.ok(frames.length > 1, '写回应分帧，而不是压成单帧')
  const first = zstdDecompressSync(frames[0]).toString('utf8')
  assert.equal(first, JSON.stringify(header) + '\n')
  for (const frame of frames.slice(1)) {
    assert.ok(zstdDecompressSync(frame).toString('utf8').endsWith('\n'), '事件帧应以换行结束')
  }
  const plaintext = frames.map((frame) => zstdDecompressSync(frame).toString('utf8')).join('')
  assert.equal(plaintext, [JSON.stringify(header), ...decoded.events.map((item) => JSON.stringify(item))].join('\n') + '\n')

  const roundTrip = decodeSessionLog(encoded)
  assert.equal(roundTrip.events.length, events.length)
  assert.deepEqual(roundTrip.events.at(-1), decoded.events.at(-1))
})
