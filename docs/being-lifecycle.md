# Being 生命周期、会话与调度设计

本文记录 Being 侧个人生命周期、会话索引、插话唤醒、A2A 异步交付、Peer 认知与工具边界、群聊插件与潜意识 `focus_v1`，以及和 Harness 队列/预算的对接方式。实现以当前代码与测试为准。

## 1. 个人生命周期

- 每个 Being 有自己的本地时钟与生活状态（`life`、`psyche`、`account`），不依赖群聊的 `nextCheckAt` 调度。生命周期检查由宿主定时器或桌面端 `tick` 触发，Being 自己决定是否整理记忆、反思或休眠。
- **立即唤醒**：owner 消息、目标为本 Being 的 owner 插话（`to` 为本 Being 名）、入站 A2A 私聊/群 @、以及显式工具回调立即提交一轮交互。
- **兴趣轮询**：没有立即事件时，按 Being 的兴趣/相关度与冷却时间做低频检查；不是每条会话都轮询，只对有待办或 `nextCheckAt` 到期的会话安排检查。轮询任务优先级低于即时消息。
- **待办索引**：`sessions_v1` 是统一会话索引，包含 `id/kind/title/goal/participants/members/lastMessage/to/unread/status/updatedAt` 及可选的调度字段。Being 用 `session.list/read/members` 找到有未读、状态为 `running/stopped` 或带目标的会话；未读数在读会话后清零。
- **会话隔离、记忆共享**：每个会话有独立的 `session_messages_v1` 消息序列和独立的 Harness window（上下文历史/压缩/摘要）；`lastMessage/unread` 按会话维护。所有会话共享同一个 Being 的长期记忆、心理状态与生活状态；记忆召回只按当前会话视图和 `domain` 过滤，不把其他会话原文注入当前会话。
- **潜意识 `focus_v1`（已实现，`focus.ts`）**：两阶段后台整理。
  1. 采集阶段：`subconscious()` 读取 pending providers（A2A/群/todo/owner）、memory 与 psyche，用副模型（auxiliary，`maxOutput=1024`，超时默认 8s）在后台生成 `focus_v1`；不调用任何对外发送工具。结果包含 `version:1`、`revision/updatedAt/expiresAt`、`fingerprint`、`globalNotes`、按 session 的 `{priority, summary, suggestion, memories}` 与 `defer`。持久化在 `focus_v1(space, revision, updated_at, expires_at, payload)`，同一 pending 指纹且未过期时复用，过期或 pending 变化时重建并递增 revision；副模型超时、报错、返回非法 JSON 或遗漏 session 时回退确定性 focus（`fallbackFocus`）。
  2. 应用阶段：`createWake()` 在存在 pending 时先运行 subconscious，再按 focus 的 session 列表逐个提交独立 turn；每个 session 只注入自己的 focus slice + 全局 `globalNotes`，各自使用独立的 Harness window（不拼 mega-turn）。`defer` 中的 session 跳过；无 pending、或普通群兴趣低于阈值（默认 0.5）时不唤醒、不调用副模型。
  3. 紧急快速路径：owner/A2A/群 @ 等 `urgent` 项直接以 `priority:'urgent'` 提交 Harness `createTurnQueue`（不可抢占），不等待副模型；普通 session 使用 `priority:'normal'` 可抢占。队列负责单飞、抢占与去重，预算继续由 Harness budget 控制。
  4. 接口与 runtime 接入：`openFocus(db, space, now)`、`subconscious(options)`、`fallbackFocus(pending, options)`、`pollDelay(scores)`、`createWake(options)` 从 `@kinyo/being` 导出。`FocusSlice` 持久化 `scores:{interest,saturation,relevance}`、`nextCheckAt`、`pollAfterMs`（正常会话 clamp 在 30s–120s；urgent 为 0）；`createWake({schedule:true})` 只在 `nextCheckAt <= now` 时 enqueue 普通 turn，未到期发出 `wake.skip`，defer 发出 `session.defer`。runtime lifecycle loop 已把 `groupPlugin` 的 1s poll 发现结果接入 pending provider，使用 `lifecycle:<Being>` 的 focus 存储（独立 `lifecycle.sqlite`）、resident/临时 actor 的 memory/psyche 上下文与辅助模型 provider（来自当前模型配置），每 tick 走 `createWake` 两阶段并写入 `lifecycle_events_v1` trace；后续 A2A/owner/todo pending provider 可追加到同一收集列表。

## 2. 并发、合并与预算：交给 Harness

Being 不再维护版本号或 dirty 标记。待办直接作为带优先级的任务提交给 Harness 的 `createTurnQueue`，由 Harness 负责排队、单飞、抢占、取消与去重：

- 队列 API：`createTurnQueue({ concurrency?, preempt?, onEvent? })`、`enqueue({ id, agent, priority: 'low' | 'normal' | 'urgent', preemptible?, run(signal) })`、`cancel(id)`、`stats()`。同一 `agent` 同时只运行一个任务；重复的活动 `id` 返回已有句柄；高优先级任务可中止并重新入队低优先级可抢占任务。
- Being 侧优先级约定：owner 即时消息、目标插话、A2A 私聊/群 @ 使用 `urgent`；普通交互与工具续轮使用 `normal`；兴趣轮询、后台摘要、潜意识采集使用 `low`。入站 A2A 后台任务当前使用 `urgent` 且 `preemptible: false`，保证对外任务按到达顺序完成；后续接入群轮询时按上述规则分级。
- 入站 A2A 后台处理已通过 Harness `createTurnQueue({ concurrency: 1 })` 执行：同一 Being 的任务串行；任务在 A2A drive 释放 run 之后启动并 `tasks.publish` 状态/artifact。取消运行中的任务会 abort 队列信号并等待后台处理结束；取消排队任务直接发布 `TASK_STATE_CANCELED`。
- 预算：`createFriday` 接受 `budget: { steps?, timeMs?, tokens?, thresholds? }`，与 `limits.steps/tokens`、`turnTimeoutMs` 一致。接近阈值（默认 0.8/0.9）时 Harness 向模型注入 system 提醒并发出 system 事件；真正耗尽才停止。Being 只提交预算上限与 `turnTimeoutMs`，不自行做版本/脏标记或额外轮询。
- 会话级串行：同一会话的唤醒、插话回复和 A2A 处理由 runtime 的 `active` 与 `waiting` 队列保证不并发；忙碌时的插话进入等待集合，20ms 轮询在空闲或访客通道结束后唤醒。新消息不会打断当前 turn，而是排队进入下一轮。

## 3. Owner 插话与目标会话

- 记录模型：`session_messages_v1` 增加 `to_actor`，`SessionMessage.to` 与 `SessionSummary.to`（从最新消息派生）标明收件人；旧库启动时自动 `ALTER TABLE` 补列。`sessions.interject(name, session, text, to?)` 与 IPC/client 同名方法透传 `to`。
- 目标规则：
  - `to` 缺省为本地 Being 名；写入 owner 消息并触发该 Being 在**同一 session** 内的一轮 turn。
  - `to = 'owner'` 只记录消息，不触发任何 Being。
  - 远端目标当前返回 `INVALID_TARGET`；跨 Being 插话不由单个 Being runtime 直接执行，需由 Chat/宿主分别调用对应 Being 的 `sessions.interject`。
  - 目标会话必须是 Being 索引中存在的 session；unknown 返回 `NOT_FOUND`。只有本地 Being 在该会话的 `members` 角色为 `participant` 且会话类型不是 `human` 才会唤醒；`observer`、无自身参与者或普通人类会话只记录不唤醒。
- 唤醒与回复：runtime 构造合成 `Submission`（`id: interject:<uuid>`、`replyTo: 'owner'`、提示包含 session id），提交时 `recordUser=false`；Being 在 context provider 中读取 `owner.interjections`（包含 `to`，读取即清零 `pending`），模型通过 `session.read` 等读取当前会话后作答。assistant 消息自动记录到同一 session，`to` 为 `owner`；不会自动触发其他 Being。需要联系对端时由模型显式调用 `contact.send`。
- 忙碌与快速返回：`sessions.interject` 只写入消息并调度唤醒，不等待模型完成；若 Being 正忙或访客通道正在接收，会话进入 `waiting`，在 20ms 定时器下等待空闲后唤醒；重复插话按会话去重。快速返回、pending 清零、`to` 路由、无工具不伪造已回复由集成测试覆盖。

## 4. A2A 异步协议与标题

- **异步入站**：`SendMessage` 校验联系人、额度、文本与标题后，立即记录入站用户消息（由 `accept` 回调写入会话索引，`to` 为本地 Being），构建 turn 并以 `recordUser=false` 入队，返回 `{ task: WORKING, detached: true }` 的 A2A 任务；后台处理完成后通过 `tasks.publish` 发布 artifact 与 `TASK_STATE_COMPLETED`（失败/取消/拒绝分别发布 `FAILED/CANCELED/REJECTED`）。长思考不占用 `SendMessage` 响应，不触发模型超时。
- **客户端兼容**：`contact.send` 通过 A2A `stream` 监听任务，首事件为 `SUBMITTED` 时继续等待到 `WORKING` 或终态，再返回任务；需要等待结果时用 `stream`/`tasks.get`（`contact.check`）。未实现 push notification，`taskPushNotificationConfig` 返回不支持。重投同一 `messageId` 复用已有 task；任务运行中重复的 `SendMessage` 不重复执行。
- **标题同步**：`contact.send` 的 A2A `fields` 为 `to/text/title`，description 明确发起新 A2A 会话必须根据主题填写 `title`（1–80 字符），禁止用第一句消息正文当标题。Harness kernel 当前要求工具字段全部出现且为字符串，因此 schema 中 `title` 是必填字段；调用方可用空字符串表示“省略标题”。新会话没有显式 `title` 时依次复用本地改名后的会话标题、已有 A2A 会话标题；都没有则返回 `INVALID_ARGUMENTS`，不再用消息正文兜底。标题始终写入 `message.metadata.sessionTitle`。对端在 `session` 回调中用 `title ?? fallback` 建会话，并在有标题时 `rename`；旧客户端不带 `sessionTitle` 时（仅入站旧协议）按消息主题命名。会话标题还会通过 `contact.send` 返回或手动调用 `session.rename` 更新。
- **出站本地索引**：`contact.send` 发送前调用 `sent` 回调，在本地 `sessions_v1` 创建/更新对端 A2A 会话（与入站相同的会话映射和标题），并把出站文本记录为 Being 的 assistant 消息（`to` 为对端 actor）。远端回复 artifact 通过 `contact.send` 结果返回给模型，不自动追加到本地 A2A 会话 transcript；这是当前限制，若需要完整双向 transcript 应在后续把回复写回同一 session。`contact.check` 只返回远端任务状态/结果，同样不追加本地消息。
- **会话隔离**：A2A 会话 key 为 `digest('a2a', principal, contextId, ...(access ? [access] : []))`，不同 contextId/access 建立不同会话；本地发送 contextId 为 `digest('a2a', self, to, session)`。两端 session id 各自按本地 principal 计算，不保证数值相同；标题通过 metadata 同步一致。

## 5. Peer/Group 认知与工具边界

- 认知上下文：owner 与 peer 的 interactive turn 使用 `mind.psyche(domain)`，带 `reasoningEffort`、记忆召回策略、生活/心理记录与疲劳触发 dream；team 与 maintenance 保持原行为。
- 工具对等：peer interactive 不再裁剪 grants/tools，与 owner 正常 interactive 会话使用同一套工具：`memory.read`、`introspect`、`session.list/session.read/session.members`、`history.provider`、`selfObservation`、Body 工具和 contact 工具（contact.list/send/check），并额外保留绑定当前会话的 `session.current/session.rename`（`being.currentSession` provider）。`session.current` 返回当前会话摘要、自身成员角色、最近 20 条消息（含 `to`）与发给本 Being 的 owner 插话；`session.rename` 仅允许该会话的 `participant` 修改 1–80 字符标题；observer 抛 `TOOL_FAILED`。`check` 回调在每次执行前检测视图过期（策略变化返回 `STALE_VIEW`）。
- 记忆视图：peer 与 owner 使用同一 personal memory 视图（可读 Being 自己的 memory 目录与 `memory.read`）；persona 仍只在 owner 会话注入。模型返回文本不会被当作对外发送，只有工具结果确认后才算已发送。
- A2A 会话参与者：`conversationMeta` 的 `participants` 只放 Being 与对端 actor；owner 只出现在 `members` 中且角色为 `observer`，避免 Chat 把 A2A 子会话挂到 Owner 行重复展示。`session.members` 对不在 participants 中的 observer 只返回 actorId/role。
- **群聊插件（`group.ts`）**：Chat 群服务是 source of truth（建群/成员/群标题/加密消息/fanout/未读/observer）；Being 插件只做桥接与个人会话投影，不实现群加密/fanout。
  - 接口 `GroupBridge`：`create(title, members)`、`add(group, member)`、`send(group, text)`、`read(group, before?)`、`members(group)`、`pending()`。`pending()` 返回 `{group, messages, unread, mentionsSelf}[]`，observer 不产生未读；`InMemoryGroupBridge` 用于本地测试，`httpGroupBridge({baseURL, token, transport})` 通过宿主注入的 `GroupTransport` 访问 Chat 本地 HTTP bridge（`Authorization: Bearer <0600 secret>`；端点：`GET /pending`、`GET /groups/:id/messages?before=`、`POST /groups/:id/messages`、`GET/POST /groups/:id/members`、`POST /groups`）。不直接使用全局 fetch，保持生产边界检查。
  - 工具 `being.groups`：`group.create(title, members)`、`group.add(group, member)`、`group.send(group, text)`（Being 以成员身份直接回复，无需 owner 审批）、`group.read(group, before)`、`group.members(group)`；工具参数缺失抛 `INVALID_ARGUMENTS`。
  - 群 session 投影：id 为 `group:<groupId>`，`kind:'group'`，标题/成员来自 Chat；`participants` 只含 Being 与 participant 成员，owner 固定在 `members` 中为 observer；Chat 标题/成员更新通过 `sessions.updateMeta` 同步；群消息按 message id 去重后写入 `sessions_v1/session_messages_v1`，`group.read` 清 unread。
  - pending 与唤醒：`groupPlugin.pending()` 把未读群消息转为 `PendingItem`（`session:'group:<id>'`，普通群 `priority:'normal'`，`@Being` 为 `urgent`），交给 `createWake`；普通群受兴趣阈值过滤，`@Being` 走紧急快速路径；`group.send` 由 Being 回复并写回群 session transcript。
  - **Runtime 接线（alpha.19/alpha.20）**：
    - 环境变量：`FRIDAY_BEING_GROUP_BRIDGE_URL`（完整 bridge base，例如 `http://127.0.0.1:<port>/local/v1/group-bridge`）、`FRIDAY_BEING_GROUP_BRIDGE_TOKEN`（0600 secret 内容，Bearer）、`FRIDAY_BEING_GROUP_BRIDGE_BEINGS`（逗号分隔的本地 Being 名，或 `*`；不设时遍历全部本地 Being；旧 `FRIDAY_BEING_GROUP_BRIDGE_BEING` 仍兼容作单 Being 限制）。每个 Being 的 bridge 请求带 `X-Friday-Being: <name>`（Chat bridge 按此 header 或 `?being=` 选择 Being；无 header 时兼容旧 env）；runtime 为每个 Being 独立创建 `httpGroupBridge`/`groupPlugin`/pending/focus/queue，`groupToolsFromEnv` 也给每个 Being 注入自己的 `being.groups` 工具并带该 header。`FRIDAY_BEING_GROUP_POLL_MS` 默认 1000ms（只做发现/入队，不直接起普通 turn）；`FRIDAY_BEING_LIFECYCLE_INTERVAL_MS` 默认 1000ms（调度循环 tick，按各 session 的 `nextCheckAt` 检查是否到期，不是固定长间隔轮询）；`FRIDAY_BEING_FOCUS_TIMEOUT_MS` 默认 8000ms。
    - 动态调度：1s poll 只读 `GET /pending` 发现 pending，普通群消息存入内存队列；`@Being`（`mentionsSelf`）立即走 urgent 快速路径（不等待潜意识/调度）；lifecycle scheduler 到 `nextCheckAt` 才唤醒普通 session。有 pending 时先 `subconscious()`（副模型、无对外工具、超时/异常回退确定性评分）产出/复用 `focus_v1`（逐 session slice：`scores:{interest,saturation,relevance}`、`nextCheckAt`、`pollAfterMs`、summary、memories，加 globalNotes/defer）。`pollAfterMs`/`nextCheckAt` 约束在 **30s–120s**：高兴趣/高关联/低饱和靠近 30s，高饱和/低兴趣靠近 120s；urgent 为 0 立即。无 pending 不调用副模型。随后 `createWake` 经 Harness `createTurnQueue` 在到期时逐 session 提交独立 turn，只注入对应 slice/globalNotes；可沉默不回复，只有 `group.send` 才广播（普通 assistant 文本不会写入 Chat 群）；`group.read` 清本地 unread。
    - 群工具：prompt 明确写出 `group id = <id>` 并要求传裸 id；`group.add/send/read/members` 同时接受裸 `<id>` 或 `group:<id>`（自动 strip `group:`）；`group.send` 以 Being 成员身份自动发送（无需 owner 审批），`group.create/add` 仍审批。observer 或不在群里的 Being `pending()` 为空不唤醒。
    - 可靠性与并发：`groupPoll` 与 `lifecycleTick` 各自单飞（重入返回同一 promise），`wakeBeing` 按 Being 单飞；active turn 时 poll/lifecycle 跳过（记录 `wake.busy`）且不 markRead，保留 unread 下次重试；`turn` 仅成功 `reply.type==='done'` 后才 `bridge.read(group)` 清 Chat 未读并记录 `markRead`；失败/BUSY/NEEDS_RECONCILIATION/锁异常都不 markRead，消息留在 Chat unread 可重试/重启恢复。runtime 的 `runtime.sqlite` 使用 `EXCLUSIVE` 锁是正常设计（单 runtime 实例）；focus_v1 与生命周期 trace 存在独立的 `lifecycle.sqlite`（0600，WAL，busy_timeout=5000），避免轮询/潜意识写锁与 turn 的 `runtime.sqlite` 互相阻塞。lifecycle loop 有界、单飞、异常吞掉后下 tick 恢复，close 清理 poll/lifecycle timer、等待在途 tick 并关闭 lifecycle DB。
    - **可追溯观测**：`lifecycle.sqlite` 中 `focus_v1` 持久化 revision/updatedAt/expiresAt/fingerprint/globalNotes/defer 与每 session scores/nextCheckAt/pollAfterMs/summary；`lifecycle_events_v1` 记录（带 `at`/`being`/`session`/`turn`/`type`/JSON `data`，最多保留最近 5000 条）：`subconscious.start`、`subconscious.end`（source=model/timeout/error/fallback，sessions）、`focus.save`/`focus.cached`（revision/updatedAt/expiresAt/fingerprint/defer）、`session.score`、`session.nextCheckAt`、`session.defer`、`wake.enqueue`、`wake.skip`（reason=nextCheckAt）、`wake.busy`（reason=active）、`wake.retry`、`turn.start`/`turn.end`（turnId、type/code）、`group.read`/`group.send`（group/messages/messageId/text）、`markRead`（result=ok/error）。查询入口：runtime IPC `lifecycle.status [name]` 返回 `{now, focus:[{being,focus}], events:[...最近100条]}`，`lifecycle.focus name` 返回该 Being 的 focus 或 `null`；`client.runtimeClient(home).lifecycle.status(name?)` / `.lifecycle.focus(name)`，或直接调用 runtime 的 `lifecycleStatus(name?)`/`lifecycleFocus(name)`。
    - Chat bridge 路径：`GET /pending`、`POST /groups`、`POST /groups/:id/members`、`GET /groups/:id/members`、`POST /groups/:id/messages`、`GET /groups/:id/messages?before=`，`Authorization: Bearer <token>`；pending 不包含该 Being 自己发出的消息，observer 不返回。
  - 单元测试：`tests/unit/*`，100% 行/分支/函数/语句覆盖（485 tests + 10 integration），含当前会话工具、旧表迁移、owner 插话路由/排队/取消、peer 认知/工具/记忆读取、副模型、social Harness 队列、runtime IPC（含 lifecycle.status/focus）、群聊插件（InMemory/HTTP bridge、工具、group:<id> 归一化、pending、observer、@ 紧急、group session 投影）、runtime lifecycle 接线（1s poll 仅发现/入队不唤醒普通消息、subconscious→focus_v1 30s–2min 动态 nextCheckAt 调度、到期才 turn、cached focus 复用、跨重启 nextCheckAt 持久化、group:<id> 工具、group.send 广播、普通 assistant 文本不广播、可选沉默、连续消息、多 Being 各自 pending/header/focus slice/独立回复、@ 仅目标 urgent 快速路径、observer 不唤醒、groupPoll/lifecycleTick/wakeBeing 单飞、active 跳过与 BUSY/失败保留 unread、markRead 失败保留 pending、DB 锁/超时/异常恢复、重启恢复、loop 启动/停止/清理、trace/focus 事件字段断言）、潜意识 focus_v1（分数→间隔、30s/2min 边界与 clamp、饱和度高延后、持久化/过期/重建、逐 session 隔离、无 pending 不调副模型、紧急快速路径、超时/失败回退）。
  - 集成测试：`tests/integration/being-flow.test.ts`，真实 SQLite + 两个 runtime + 真实 A2A 通道 + fake model provider，覆盖：A2A 标题同步与复用、peer 工具对等、A2A participants 不含 owner、owner 插话只唤醒目标会话并快速返回、pending 清零、回复 owner 不触发对端、A1→A2 正常触发 A2、长思考异步返回/排队/失败保留消息/旧客户端无标题。
  - 运行：`pnpm test`（build/typecheck/unit+integration/checks）、`pnpm mutate`、`pnpm controls`、`pnpm pack:npm`、`pnpm test:release`。
