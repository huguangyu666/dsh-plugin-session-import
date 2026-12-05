# Changelog

## [0.1.3] - 2026-11-11

### Added
- `scripts/repair-sessions.mjs`：原地修复 0.1.2 及更早版本导入的旧会话（把续聊后追加的 system head 移回第一条 surface 事件之前，重排 seq 与 seq 引用；默认只扫描，`--apply` 才写盘并先备份）。已导入的旧会话不必重新导入（#7）。

### Fixed
- `scripts/repair-sessions.mjs` 写回时按 DSH 落盘布局分帧（首帧只放 header 行、事件按换行切帧、开 checksum），而不是把整个文件压成单帧：后者会让 DSH 读列表时判定 `first frame is not exactly one header line`，修复过的会话会从列表里消失。解码侧也改成按帧头解析切帧，不再靠搜索帧魔数（载荷里可能恰好出现魔数字节）。
- 为新导入的会话预留系统提示词头，避免续聊后重启时历史加载失败（#7）。此前已导入的会话不会自动修复，可从原始记录重新导入。

## [0.1.2] - 2026-09-15

### Fixed
- 适配 dsh 0.1.2-rc.1 / 0.1.5-rc.1 兼容性与会话流校验（修复 #1, #3）：
  - `assistant/message` 事件补充 `stream: []` 字段，满足 `assertAssistantSettlementShape` 强校验（修复 #3）
  - client 侧栏按钮改为 `ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register(...))` 等待父 slot 声明后再注册，避免 `slot is not declared` 导致客户端插件树中断白屏（修复 #3）
  - 修复导入会话丢失标题：seed 首位生成合法的 `session/title` 事件（`source: { kind: "user" }, messageSeqs: []`），并在 zcode 解析器与各工具源中准确提取原会话标题（修复 #3）
  - 修复工具调用事件流中 step 未闭合导致 token meter 报 `step/start arrived before turn/step ended` 崩溃问题，严格配对 `step/start` / `step/end` 并闭合悬挂 call（修复 #1）
  - host 端 `webServer.register` 用 `ctx.effect(() => ...)` 托管生命周期，避免注册脱离插件 fiber
- 新增单元测试（测试总数提升至 45 项）

## [0.1.1] - 2026-08-15

### Fixed
- codex 解析器：`exec_command` 单引号参数（`{cmd: 'dir'}`）转 JSON 失败会降级——现在正确转换
- `decodeSlugPath`：不存在的路径不再拼出垃圾路径，正确返回 `undefined`

### Added
- 测试 37 项（事件转换 21 / codex 7 / reasonix 5 / slug 4）
