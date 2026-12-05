/**
 * 修复「旧版导入」留下的会话：0.1.2 及更早版本导入的会话没有 system head。
 *
 * 背景（见 issue #7）：DSH v4 日志要求第一条 surface 事件必须是 system/message。
 * 旧版导入把 user/message 直接写在最前面；用户在导入会话里续聊一轮后，运行时会在
 * 末尾追加一条 system/message，读盘时 foldSurface() 抛
 *   "system/message requires a protected first surface head"
 * 于是整个会话永久打不开。0.1.3 起新导入的会话会预留 head，但已经写坏的旧会话
 * 仍然无法加载。
 *
 * 这里提供与运行时无关的纯函数：
 *   - diagnoseSession(header, events)   判断日志形态（ok / misplaced-head / headless）
 *   - planSessionRepair(header, events) 把 system head 挪到第一条 surface 事件之前
 *     （没有 head 时补一条与 0.1.3 修复后一致的占位 head），并按序重排 seq 与
 *     所有 seq 引用（surfaceOp.startSeq/endSeq、sourceEventSeqs、messageSeqs…）
 *   - decodeSessionLog / encodeSessionLog  zstd 多帧读取、单帧写回
 *   - listSessionLogs / repairSessionFile 扫描 ~/.dsh/sessions、备份后原地重写
 *
 * 只做「把已有内容摆到合法位置」，不删除、不改写任何消息内容；写回前先校验
 * 结构与 seq 连续性，失败则不落盘。
 */
import { readdirSync, readFileSync, writeFileSync, renameSync, copyFileSync, mkdirSync, existsSync } from 'node:fs'
import { dirname, join, basename } from 'node:path'
import { homedir } from 'node:os'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'

/** surface 事件类型：这些事件的 surfaceOp 决定消息在界面上的可见性 */
export const SURFACE_TYPES = new Set([
  'system/message',
  'user/message',
  'developer/message',
  'assistant/message',
  'tool/result',
])

const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd]

/** 按 zstd 帧魔数切分（DSH 落盘时可能把多帧拼在一个文件里） */
function splitZstdFrames(buffer) {
  const frames = []
  let start = 0
  for (let i = 0; i + 3 < buffer.length; i++) {
    if (buffer[i] === ZSTD_MAGIC[0] && buffer[i + 1] === ZSTD_MAGIC[1]
      && buffer[i + 2] === ZSTD_MAGIC[2] && buffer[i + 3] === ZSTD_MAGIC[3]) {
      if (i > start) frames.push(buffer.subarray(start, i))
      start = i
    }
  }
  if (start < buffer.length) frames.push(buffer.subarray(start))
  return frames.filter((frame) => frame.length > 0)
}

/** 解码会话日志：首行 header，其余每行一个事件 */
export function decodeSessionLog(buffer) {
  const text = splitZstdFrames(buffer)
    .map((frame) => zstdDecompressSync(frame).toString('utf8'))
    .join('')
  const lines = text.split('\n').filter((line) => line.trim())
  if (lines.length === 0) throw new Error('会话日志为空')
  const header = JSON.parse(lines[0])
  const events = lines.slice(1).map((line) => JSON.parse(line))
  return { header, events }
}

/** 编码会话日志：header + 事件逐行，单帧 zstd 写回（读取端按魔数分帧，帧数不影响） */
export function encodeSessionLog(header, events) {
  const lines = [JSON.stringify(header), ...events.map((event) => JSON.stringify(event))]
  return zstdCompressSync(Buffer.from(lines.join('\n') + '\n', 'utf8'))
}

/**
 * 判断日志形态。
 * @returns {{status: 'ok'|'misplaced-head'|'headless'|'unsupported', headIndex?: number,
 *   misplacedIndex?: number, firstSurfaceIndex?: number, detail?: string}}
 */
export function diagnoseSession(header, events) {
  if (!header || header.version !== 4) {
    return { status: 'unsupported', detail: `不支持的会话格式 version=${header?.version}` }
  }
  let surfaceSeen = false
  let headIndex = -1
  let misplacedIndex = -1
  let firstSurfaceIndex = -1
  for (let i = 0; i < events.length; i++) {
    const event = events[i]
    if (event.surfaceOp === undefined) continue
    if (firstSurfaceIndex < 0) firstSurfaceIndex = i
    if (event.type === 'system/message' && event.surfaceOp === 'append') {
      if (headIndex < 0 && !surfaceSeen) headIndex = i
      else if (headIndex < 0 && misplacedIndex < 0) misplacedIndex = i
    }
    surfaceSeen = true
  }
  if (firstSurfaceIndex < 0) return { status: 'ok', detail: '没有 surface 事件，无需修复' }
  if (headIndex >= 0) return { status: 'ok', headIndex, firstSurfaceIndex }
  if (misplacedIndex >= 0) return { status: 'misplaced-head', misplacedIndex, firstSurfaceIndex }
  return { status: 'headless', firstSurfaceIndex }
}

/** 找到 idx 之前仍处于打开状态的 step（turn/step 坐标） */
function openStepAt(events, idx) {
  let turn = null
  let step = null
  for (let i = 0; i < idx; i++) {
    const event = events[i]
    const data = event.data ?? {}
    if (event.type === 'turn/start') turn = data.turn
    else if (event.type === 'turn/end') { turn = null; step = null }
    else if (event.type === 'step/start') step = data.step
    else if (event.type === 'step/end') step = null
  }
  if (turn === null || step === null) return null
  return { turn, step }
}

/** 递归重写键名含 seq 的数值引用（seq、startSeq/endSeq、sourceEventSeqs、messageSeqs…） */
function mapSeqRefs(value, map) {
  if (Array.isArray(value)) return value.map((item) => mapSeqRefs(item, map))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      if (/seq/i.test(key)) {
        if (typeof item === 'number') out[key] = map(item)
        else if (Array.isArray(item)) out[key] = item.map((n) => (typeof n === 'number' ? map(n) : n))
        else out[key] = item
      } else {
        out[key] = mapSeqRefs(item, map)
      }
    }
    return out
  }
  return value
}

/**
 * 规划修复：把 system head 移到第一条 surface 事件之前（或补一条占位 head），
 * 重排 seq 并同步重写所有 seq 引用。
 * @returns {{changed: boolean, status: string, action?: 'move'|'insert', at?: number,
 *   from?: number, events?: object[], detail?: string}}
 */
export function planSessionRepair(header, events) {
  const diagnosis = diagnoseSession(header, events)
  if (diagnosis.status === 'ok') return { changed: false, status: 'ok' }
  if (diagnosis.status === 'unsupported') return { changed: false, status: 'unsupported', detail: diagnosis.detail }

  const firstSurfaceIndex = diagnosis.firstSurfaceIndex
  const step = openStepAt(events, firstSurfaceIndex)
  if (!step) {
    return {
      changed: false,
      status: 'skipped',
      detail: `第一条 surface 事件（seq ${events[firstSurfaceIndex]?.seq}）不在打开的 step 内，无法安全插入 head`,
    }
  }

  const out = events.slice()
  let head
  let action
  let from
  if (diagnosis.status === 'misplaced-head') {
    from = diagnosis.misplacedIndex
    head = {
      ...out[from],
      data: { ...out[from].data, turn: step.turn, step: step.step },
    }
    out.splice(from, 1)
    action = 'move'
  } else {
    head = {
      type: 'system/message',
      seq: firstSurfaceIndex,
      time: out[firstSurfaceIndex]?.time ?? Date.now(),
      data: {
        turn: step.turn,
        step: step.step,
        message: {
          // 与 0.1.3 新导入会话预留的 head 保持一致
          id: `import-system-${firstSurfaceIndex}`,
          role: 'system',
          content: [],
          source: { kind: 'system-prompt' },
        },
      },
      surfaceOp: 'append',
    }
    action = 'insert'
  }
  out.splice(firstSurfaceIndex, 0, head)

  // 旧下标 → 新下标
  const map = (oldIndex) => {
    if (action === 'insert') return oldIndex < firstSurfaceIndex ? oldIndex : oldIndex + 1
    if (oldIndex === from) return firstSurfaceIndex
    if (oldIndex < firstSurfaceIndex) return oldIndex + 1
    if (oldIndex < from) return oldIndex + 1
    return oldIndex
  }

  const repaired = out.map((event, index) => {
    const remapped = mapSeqRefs(event, map)
    return { ...remapped, seq: index }
  })
  return { changed: true, status: diagnosis.status, action, at: firstSurfaceIndex, from, events: repaired }
}

/** 修复后的结构自检：seq 连续、head 在最前、head 落在打开的 step 内 */
export function assertRepairedSession(header, events) {
  const diagnosis = diagnoseSession(header, events)
  if (diagnosis.status !== 'ok') throw new Error(`修复后仍不合法：${diagnosis.status}`)
  events.forEach((event, index) => {
    if (event.seq !== index) throw new Error(`seq 不连续：第 ${index} 条事件的 seq=${event.seq}`)
  })
  const firstSurface = events.findIndex((event) => event.surfaceOp !== undefined)
  if (firstSurface < 0) return
  if (events[firstSurface].type !== 'system/message') {
    throw new Error(`第一条 surface 事件不是 system/message（是 ${events[firstSurface].type}）`)
  }
  const step = openStepAt(events, firstSurface)
  if (!step) throw new Error('system head 不在打开的 step 内')
  const data = events[firstSurface].data
  if (data.turn !== step.turn || data.step !== step.step) {
    throw new Error(`system head 的 turn/step 与所在 step 不一致（${data.turn}/${data.step} vs ${step.turn}/${step.step}）`)
  }
}

/** 递归列出会话日志文件（~/.dsh/sessions/<workspace>/<session>/session.v4.jsonl.zstd） */
export function listSessionLogs(root = join(homedir(), '.dsh', 'sessions')) {
  const files = []
  let workspaces
  try {
    workspaces = readdirSync(root, { withFileTypes: true })
  } catch {
    return files
  }
  for (const workspace of workspaces) {
    if (!workspace.isDirectory()) continue
    let sessions
    try {
      sessions = readdirSync(join(root, workspace.name), { withFileTypes: true })
    } catch {
      continue
    }
    for (const session of sessions) {
      if (!session.isDirectory()) continue
      const file = join(root, workspace.name, session.name, 'session.v4.jsonl.zstd')
      if (existsSync(file)) files.push({ file, workspace: workspace.name, session: session.name })
    }
  }
  return files
}

/**
 * 修复单个会话文件。
 * @param file - session.v4.jsonl.zstd 路径
 * @param options - { apply?: boolean, headless?: boolean, backupDir?: string }
 * @returns 诊断 + 修复结果；apply=true 时先备份再原子写回
 */
export function repairSessionFile(file, options = {}) {
  const { apply = false, headless = false, backupDir } = options
  const buffer = readFileSync(file)
  const { header, events } = decodeSessionLog(buffer)
  const diagnosis = diagnoseSession(header, events)
  const result = {
    file,
    session: sessionDirName(file),
    status: diagnosis.status,
    events: events.length,
    changed: false,
  }
  if (diagnosis.status === 'ok' || diagnosis.status === 'unsupported') return result
  if (diagnosis.status === 'headless' && !headless) {
    result.detail = '没有 system head，当前可正常加载；续聊后会损坏，加 --headless 可预防性补头'
    return result
  }

  const plan = planSessionRepair(header, events)
  if (!plan.changed) {
    result.status = plan.status
    result.detail = plan.detail
    return result
  }
  assertRepairedSession(header, plan.events)
  result.changed = true
  result.action = plan.action
  result.at = plan.at
  if (!apply) return result

  const dir = backupDir ?? dirname(file)
  mkdirSync(dir, { recursive: true })
  const backup = join(dir, `${basename(file)}.bak-${Date.now()}`)
  copyFileSync(file, backup)
  const tmp = `${file}.tmp`
  writeFileSync(tmp, encodeSessionLog(header, plan.events))
  renameSync(tmp, file)
  result.backup = backup
  return result
}

function sessionDirName(file) {
  return basename(dirname(file))
}
