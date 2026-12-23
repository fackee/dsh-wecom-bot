/**
 * dsh-wecom-bot — 企业微信智能机器人 ⇆ DSH agent 桥。
 *
 * 通过官方 @wecom/aibot-node-sdk 与企业微信保持 WebSocket 长连接
 * （wss://openws.work.weixin.qq.com，aibot_subscribe 订阅 + 心跳保活），
 * 收到用户消息后按"用户维度"定位一个持久 DSH 会话：
 *
 *   单聊会话 id: wecom-<botId>-u-<userid>
 *   群聊会话 id: wecom-<botId>-g-<chatid>   （需 allowGroups: true）
 *
 * 会话不存在则创建（并绑定 agentPreset），存在且未存活则恢复——
 * 历史由 DSH 会话日志持久化，因此每个用户与机器人的记忆跨重启保留。
 * 用户消息通过 agent.followup() 注入，回合结束后把最终 assistant 文本
 * 回传企业微信；开启 streamReply 时按 text-delta 流式分段推送。
 *
 * 运行时只依赖注入的 Cordis 服务与 @wecom/aibot-node-sdk，
 * 不导入 @deepseek-ai/* 运行时包，避免装载第二份 DSH 副本。
 *
 * @module dsh-wecom-bot
 */

import { randomUUID } from 'node:crypto'
import fsSync from 'node:fs'
import path from 'node:path'
import z from '@deepseek-ai/schemastery'
import sdkModule, * as sdkNamed from '@wecom/aibot-node-sdk'

/** Stable Cordis plugin name. */
export const name = 'wecom-bot-bridge'

/** Core services required before the bridge can drive a turn. */
export const inject = ['agents', 'sessions', 'agentDefaultModel', 'tools']

/** Plugin config: WeCom credentials and per-user session policy. */
export const Config = z.object({
  /** 企业微信管理后台获取的机器人 BotID；留空（且无环境变量）时桥保持休眠。 */
  botId: z.string().default(''),
  /** 机器人 Secret；留空时回退读取进程环境变量 WECOM_BOT_SECRET。 */
  secret: z.string().default(''),
  /** 机器人会话使用的 agent preset 组合 id。 */
  agentPreset: z.string().default('standard'),
  /** 会话工作目录（绝对路径）；留空使用 Host 默认目录。 */
  workspaceDir: z.string().default(''),
  /** 无人值守会话的审批策略：never=自动拒绝需审批操作；ask=转 GUI 应答。 */
  approvalPolicy: z.union(['ask', 'never']).default('never'),
  /** 是否把助手文本增量流式推送回企业微信。 */
  streamReply: z.boolean().default(true),
  /** 是否同时响应群聊（按群 chatid 建会话）。 */
  allowGroups: z.boolean().default(false),
  /** 用户当天首次进入会话时发送的欢迎语（replyWelcome，5 秒内）。 */
  greeting: z.string().default(''),
  /** 单回合处理上限（毫秒），超时向用户提示仍在处理。0 表示不限时。 */
  turnTimeoutMs: z.number().default(600000),
  /**
   * 多机器人列表。非空时忽略顶层 botId/secret（环境变量回退也只作用于单机器人模式），
   * 每个条目是一条独立长连接，可覆盖 agentPreset / allowGroups / greeting。
   */
  bots: z.array(z.object({
    /** 备注名（仅日志与会话标题用途，可选）。 */
    name: z.string().default(''),
    botId: z.string().required(),
    secret: z.string().required(),
    /** 机器人显示名称；注入消息前缀「消息来自{name}机器人: 」供 agent 识别角色。 */
    name: z.string().default(''),
    agentPreset: z.string().default(''),
    allowGroups: z.boolean().default(false),
    greeting: z.string().default(''),
  })).default([]),
})

/* ------------------------------------------------------------------ */
/* WeCom SDK surface                                                   */
/* ------------------------------------------------------------------ */

const WSClient = sdkNamed.WSClient ?? sdkModule?.WSClient ?? sdkModule?.default?.WSClient
const newReqId =
  sdkNamed.generateReqId ?? (prefix => `${prefix}_${randomUUID().replaceAll('-', '')}`)

/**
 * Last WeCom conversation context per bot session: lets the send-media tool
 * (which runs inside the agent turn) reach the client and chat the message
 * came from without threading the callback frame through DSH. Refreshed on
 * every received message; cleared when the owning client unmounts.
 */
const wecomContexts = new Map()

/**企业微信流式回复单帧 content 的字节上限（协议 20480 字节，留安全余量）。 */
const MAX_FRAME_BYTES = 20000

/**
 * 按字节安全截断 UTF-8 文本（按码点迭代，不会截断多字节字符中间）。
 * @param {string} text - 原文。
 * @param {number} maxBytes - 最大字节数。
 * @returns {string} 截断后的文本。
 */
function utf8Truncate(text, maxBytes) {
  let bytes = 0
  let out = ''
  for (const ch of String(text)) {
    const code = ch.codePointAt(0)
    const size = code > 0x7ff ? (code > 0xffff ? 4 : 3) : (code > 0x7f ? 2 : 1)
    if (bytes + size > maxBytes) break
    out += ch
    bytes += size
  }
  return out
}

/**
 * 把长文本按字节上限切分为多段，用于超长回复的多条流消息发送。
 * @param {string} text - 原文。
 * @param {number} maxBytes - 每段最大字节数。
 * @returns {string[]} 分段结果（至少为空数组，不会返回空段）。
 */
function utf8Chunks(text, maxBytes) {
  const chunks = []
  let current = ''
  let bytes = 0
  for (const ch of String(text)) {
    const code = ch.codePointAt(0)
    const size = code > 0x7ff ? (code > 0xffff ? 4 : 3) : (code > 0x7f ? 2 : 1)
    if (bytes + size > maxBytes && current !== '') {
      chunks.push(current)
      current = ''
      bytes = 0
    }
    current += ch
    bytes += size
  }
  if (current !== '') chunks.push(current)
  return chunks
}

/* ------------------------------------------------------------------ */
/* outbound media from markdown links                                  */
/* ------------------------------------------------------------------ */

/** 一条回复里最多自动转成媒体消息的本地链接数。 */
const MAX_AUTO_MEDIA = 5

/** markdown 图片/链接：`![alt](target)` / `[label](target)`（target 可带 <> 与可选 title）。 */
const OUTBOUND_LINK_RE = /(!?)\[([^\]]*)\]\(\s*(<[^>]*>|[^\s)]+)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g

/**
 * 把 markdown 链接的目标解析为本地绝对路径；外链 / 空值返回 undefined。
 * 支持 `<带空格的路径>`、`file://` URL、`%20` 转义与 `#L24` 行号后缀。
 */
function resolveLocalLinkTarget(raw, cwd) {
  let target = String(raw ?? '').trim()
  if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1).trim()
  if (target === '') return undefined
  if (/^file:/i.test(target)) {
    target = target.replace(/^file:(?:\/\/)?(?:localhost)?/i, '')
    if (!target.startsWith('/')) target = `/${target}`
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(target)) {
    return undefined // http(s) / mailto / data ...
  }
  try { target = decodeURIComponent(target) } catch { /* keep raw */ }
  const hash = target.indexOf('#')
  if (hash >= 0) target = target.slice(0, hash)
  if (target.trim() === '') return undefined
  return path.isAbsolute(target) ? target : path.resolve(cwd, target)
}

/** 只读文件头 16 字节，猜该文件适合以哪类企微素材上传（不读全文）。 */
function guessWecomUploadType(filePath, filename) {
  let fd
  try {
    fd = fsSync.openSync(filePath, 'r')
    const head = Buffer.alloc(16)
    const n = fsSync.readSync(fd, head, 0, 16, 0)
    return wecomUploadTypeOf(head.subarray(0, n), filename)
  } catch {
    return 'file'
  } finally {
    if (fd !== undefined) { try { fsSync.closeSync(fd) } catch { /* noop */ } }
  }
}

/**
 * 扫描最终回复文本里的本地图片/文件 markdown 链接，替换成「已发送…」文案，
 * 并返回待发送的媒体清单（按企微类型上限过滤；外链 / 缺失 / 超限 / 代码块内
 * 的链接保持原样）。
 *
 * @param {string} text - 最终回复全文。
 * @param {string} cwd - 相对路径的解析基准（会话工作目录）。
 * @returns {{ text: string, items: Array<{ path: string, type: string, filename: string }> }}
 */
function extractOutboundMedia(text, cwd) {
  const source = String(text ?? '')
  if (!source.includes('](')) return { text: source, items: [] }
  const items = []
  const seen = new Set()
  let out = ''
  let cursor = 0
  let converted = 0

  for (const match of source.matchAll(OUTBOUND_LINK_RE)) {
    if (converted >= MAX_AUTO_MEDIA) break
    const index = match.index ?? 0
    const [, , rawLabel, rawTarget] = match
    // 代码块 / 行内代码里的示例链接不动（粗略反引号奇偶判断）。
    if (((source.slice(0, index).match(/`/g) ?? []).length % 2) === 1) continue

    const target = resolveLocalLinkTarget(rawTarget, cwd)
    if (target === undefined) continue
    let stat
    try { stat = fsSync.statSync(target) } catch { continue }
    if (!stat.isFile() || stat.size === 0) continue

    const filename = path.basename(target)
    const type = guessWecomUploadType(target, filename)
    const limit = WECOM_MEDIA_LIMITS[type] ?? WECOM_MEDIA_LIMITS.file
    if (stat.size > limit) continue

    if (!seen.has(target)) {
      if (items.length >= MAX_AUTO_MEDIA) continue
      seen.add(target)
      items.push({ path: target, type, filename })
    }
    converted += 1
    const label = String(rawLabel ?? '').trim()
    const display = label !== '' ? label : filename
    const kind = type === 'image' ? '图片' : type === 'video' ? '视频' : type === 'voice' ? '语音' : '文件'
    out += source.slice(cursor, index) + `（已发送${kind}：${display}）`
    cursor = index + match[0].length
  }
  if (cursor === 0) return { text: source, items: [] }
  out += source.slice(cursor)
  return { text: out, items }
}

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

/** Brand-compatible session id minting; runtime strings carry no brand. */
const asSessionId = value => /** @type {string} */ (value)

/** Sanitize a WeCom identifier into a filesystem-safe session-id fragment. */
function idFragment(value) {
  return String(value ?? 'unknown').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80)
}

/** Resolve the durable session identity for one incoming message body. */
function sessionKeyFor(config, body) {
  const bot = idFragment(config.botId)
  if (body?.chattype === 'group' && body?.chatid) {
    return asSessionId(`wecom-${bot}-g-${idFragment(body.chatid)}`)
  }
  return asSessionId(`wecom-${bot}-u-${idFragment(body?.from?.userid)}`)
}

/**
 * 机器人会话标题：`企微单聊-<机器人名称>-<用户标识>` /
 * `企微群聊-<机器人名称>-<群标识>`。企微回调只提供 userid / chatid，没有
 * 姓名 / 群名，所以末尾使用这两个标识符；机器人名称为空时回退用 botId。
 */
function sessionTitleFor(eff, body, userid) {
  const botLabel = String(eff?.name ?? '').trim() || String(eff?.botId ?? '').trim()
  const isGroup = body?.chattype === 'group'
  const peer = isGroup ? (String(body?.chatid ?? '').trim() || userid) : userid
  return `企微${isGroup ? '群聊' : '单聊'}-${botLabel}-${peer}`
}

/** 旧版自动标题（「企微 <userid>」）——用于把已有会话迁移到新格式。 */
const LEGACY_SESSION_TITLE_RE = /^企微 \S+$/

/** Build an identified user-role message; mirrors dsh-llm createUserMessage. */
function makeUserMessage(blocks) {
  const content = Object.freeze(blocks.map(block => Object.freeze(block)))
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content,
    source: Object.freeze({ kind: 'user' }),
  })
}

/**
 * Prefix one user text with the receiving bot's identity so the agent can
 * recognize which robot relayed the message and respond in the right role.
 * Uses the configured display name; falls back to the raw botId; a fully
 * unidentified entry passes the text through unchanged.
 */
function prefixBotSource(eff, text) {
  const name = String(eff?.name ?? '').trim()
  const label = name !== '' ? name : String(eff?.botId ?? '').trim()
  if (label === '') return String(text)
  // 名称已以「机器人」结尾时不重复追加（避免「家长机器人机器人」）。
  const suffix = label.endsWith('机器人') ? '' : '机器人'
  return `消息来自${label}${suffix}: ${String(text)}`
}

/** Admit a numeric position as an existing Session event offset. */
function atSeq(value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`session seq must be a non-negative safe integer, got ${String(value)}`)
  }
  return value
}

/**
 * Collect the promptable payload from one WeCom message body: text segments
 * (text / voice ASR / mixed) plus downloadable media items (image, file,
 * video — each carrying a five-minute encrypted URL and its own AES key).
 */
function collectIncoming(body) {
  const parts = { texts: [], images: [], files: [] }
  if (!body) return parts
  if (typeof body.text?.content === 'string' && body.text.content.trim() !== '') {
    parts.texts.push(body.text.content)
  }
  if (typeof body.voice?.content === 'string' && body.voice.content.trim() !== '') {
    parts.texts.push(body.voice.content)
  }
  if (typeof body.image?.url === 'string' && body.image.url !== '') {
    parts.images.push({ url: body.image.url, aeskey: body.image.aeskey })
  }
  if (typeof body.file?.url === 'string' && body.file.url !== '') {
    parts.files.push({ url: body.file.url, aeskey: body.file.aeskey })
  }
  if (typeof body.video?.url === 'string' && body.video.url !== '') {
    parts.files.push({ url: body.video.url, aeskey: body.video.aeskey })
  }
  const items = body.mixed?.msg_item
  if (Array.isArray(items)) {
    for (const item of items) {
      if (typeof item?.text?.content === 'string' && item.text.content.trim() !== '') {
        parts.texts.push(item.text.content)
      } else if (typeof item?.image?.url === 'string' && item.image.url !== '') {
        parts.images.push({ url: item.image.url, aeskey: item.image.aeskey })
      }
    }
  }
  return parts
}

/**
 * Sniff one image's media type from magic bytes (never trust extensions):
 * PNG / JPEG / GIF / WebP — the raster formats the attachment path accepts.
 * @returns an ImageMediaType value, or null when the bytes are not one.
 */
function sniffImageMediaType(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer ?? [])
  if (bytes.length < 4) return null
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif'
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp'
  return null
}

/** Read the preset a session log records, mirroring the headless adoption rules. */
function recordedPreset(header, events) {
  let preset = typeof header?.agentPreset === 'string' && header.agentPreset !== ''
    ? header.agentPreset
    : undefined
  if (events) {
    try {
      for (const event of events) {
        const candidate = /** @type {any} */ (event)
        if (candidate?.type !== 'agent-preset/selected') continue
        const selected = candidate?.data?.agentPreset
        if (typeof selected === 'string' && selected !== '') preset = selected
      }
    } catch { /* non-iterable event snapshot */ }
  }
  return preset
}

/** Await and dispose an observation handle across both dispose protocols. */
async function disposeObservation(observation) {
  if (!observation) return
  try {
    if (typeof observation[Symbol.asyncDispose] === 'function') await observation[Symbol.asyncDispose]()
    else if (typeof observation.dispose === 'function') await observation.dispose()
    else if (typeof observation[Symbol.dispose] === 'function') observation[Symbol.dispose]()
  } catch { /* disposal is best-effort */ }
}

/**
 * Aggregate one turn interval's final assistant text and end reason,
 * following the headless runner's durable-log summary.
 */
function summarizeSession(session, firstSeq) {
  let started = false
  let text = ''
  let reason
  const length = Number(session?.seq ?? 0)
  for (let seq = firstSeq; seq < length; seq++) {
    const event = session?.eventAt?.(atSeq(seq))
    if (event === undefined) break
    if (event.type === 'turn/start') {
      started = true
      reason = undefined
      continue
    }
    if (!started) continue
    if (event.type === 'assistant/message') {
      const joined = (event.data?.message?.content ?? [])
        .filter(block => block?.type === 'text')
        .map(block => block.text)
        .join('')
      if (joined !== '') text = joined
    }
    if (event.type === 'turn/end') reason = event.data?.reason
  }
  return { text, reason }
}

/* ------------------------------------------------------------------ */
/* WeCom streamer                                                      */
/* ------------------------------------------------------------------ */

/**
 * Attach a cumulative text streamer for one turn.
 *
 * 企微流式协议语义：每一帧的 content 都是「到目前为止的全文」，客户端对相邻
 * 两帧做 diff 渲染打字机效果；finish=true 帧的 content 即最终落定的消息。
 * 因此本 streamer 维护累积全文：`placeholder` 非空时立即下发占位首帧；
 * text-delta 到来时追加到 full，首个真实文本立即替换占位；随后节流地把
 * full 的（字节安全）快照逐帧下发；结束时以权威全文（回合摘要）作为
 * finish 帧落定。超长文本自动分段为多条流消息。
 *
 * `seedStreamId` 指定一条已经发过前置占位（如「AI处理中」）的流消息，直接
 * 沿用它继续更新——最终回复会覆盖占位，聊天里只留下一条消息。
 *
 * @returns a handle with `finish(finalText)` and `abort()`.
 */
function attachStreamer(ctx, agent, client, frame, logger, placeholder, seedStreamId) {
  const FLUSH_CHARS = 400
  const FLUSH_MS = 1200
  const seeded = typeof seedStreamId === 'string' && seedStreamId !== ''
  let streamId = seeded ? seedStreamId : newReqId('stream')
  const state = { full: '', sent: 0, opened: seeded, finished: false, pumping: false, urgent: false, reopens: 0 }

  const sendFrame = async (content, finish) => {
    try {
      await client.replyStream(frame, streamId, content, finish === true)
      state.opened = true
      return true
    } catch (error) {
      logger?.warn?.(`wecom-bot: 流式回复帧发送失败：${error?.message ?? String(error)}`)
      // 企微流消息有刷新时限（约 6 分钟，从用户消息起算）；排队或长回合可能
      // 让它过期。换一个新的 streamId 重开一条流消息，避免用户只看到占位。
      if (state.reopens >= 3) return false
      state.reopens += 1
      streamId = newReqId('stream')
      try {
        await client.replyStream(frame, streamId, content, finish === true)
        state.opened = true
        logger?.warn?.('wecom-bot: 流消息已过期，已用新的 streamId 重开')
        return true
      } catch (error2) {
        logger?.warn?.(`wecom-bot: 重开流消息失败：${error2?.message ?? String(error2)}`)
        return false
      }
    }
  }

  // placeholder 非空时：模型还在推理、没有文本输出时先显示它（默认调用方
  // 已用 seedStreamId 发过「AI处理中」等占位，故 placeholder 传空）。
  const initial = String(placeholder ?? '')
  if (initial !== '') void sendFrame(initial, false)

  const pump = async () => {
    if (state.finished || state.pumping) return
    if (state.full === '') return
    // urgent：首个真实文本到达，立即发一帧替换占位；其后按新增量阈值节流。
    const fresh = state.full.length - state.sent
    if (state.urgent !== true && fresh < FLUSH_CHARS) return
    state.pumping = true
    try {
      // 每帧都携带截止当前的完整全文（协议要求），并做字节安全截断。
      const content = utf8Truncate(state.full, MAX_FRAME_BYTES)
      const ok = content === '' ? false : await sendFrame(content, false)
      if (ok) {
        state.sent = state.full.length
        state.urgent = false
      }
    } finally {
      state.pumping = false
    }
  }

  const timer = setInterval(() => { void pump() }, FLUSH_MS)
  timer.unref?.()
  const dispose = ctx.on('agent/assistant-stream', ({ agent: subject, frame: liveFrame }) => {
    if (subject !== agent || state.finished) return
    const chunk = /** @type {any} */ (liveFrame)?.chunk
    if (chunk?.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text !== '') {
      state.full += chunk.text
      if (state.sent === 0) state.urgent = true // 首个真实文本：立即替换占位帧
      void pump()
    }
  })

  const waitPumpSettled = async () => {
    while (state.pumping) await new Promise(resolve => setTimeout(resolve, 40))
  }

  return {
    /**
     * Close the stream. `finalText`（回合摘要的权威全文）作为 finish 帧落定；
     * 与流内累积不一致时以 finalText 为准。超长文本分段为多条流消息。
     */
    async finish(finalText) {
      if (state.finished) return
      state.finished = true
      clearInterval(timer)
      dispose()
      await waitPumpSettled()
      const text = String(finalText ?? state.full ?? '')
      if (text === '') {
        // 已开流的空回合：以空帧落定（真实反映"没有文本回复"）。
        if (state.opened) await sendFrame('', true)
        return
      }
      const chunks = utf8Chunks(text, MAX_FRAME_BYTES)
      if (chunks.length <= 1) {
        await sendFrame(text, true)
        return
      }
      // 超长文本：当前流以首段收尾，余下各段作为独立一次性流消息。
      await sendFrame(chunks[0], true)
      for (let i = 1; i < chunks.length; i++) {
        try {
          await client.replyStream(frame, newReqId('stream'), chunks[i], true)
        } catch (error) {
          logger?.error?.(`wecom-bot: 分段回复发送失败：${error?.message ?? String(error)}`)
          return
        }
      }
    },
    /** Stop consuming deltas without sending anything further. */
    abort() {
      if (state.finished) return
      state.finished = true
      clearInterval(timer)
      dispose()
    },
  }
}

/* ------------------------------------------------------------------ */
/* plugin                                                              */
/* ------------------------------------------------------------------ */

/**
 * Mount the WeCom bridge.
 * @param ctx - Host root context carrying the agent/session services.
 * @param config - validated bridge configuration.
 */
export function apply(ctx, config) {
  const logger = {
    info: (...args) => { try { ctx.logger?.info?.(...args) } catch { /* noop */ } },
    warn: (...args) => { try { ctx.logger?.warn?.(...args) } catch { /* noop */ } },
    error: (...args) => { try { ctx.logger?.error?.(...args) } catch { /* noop */ } },
  }
  registerConfigTool(ctx, config, logger)
  registerSendMediaTool(ctx, logger)
  if (typeof WSClient !== 'function') {
    logger.error('wecom-bot: @wecom/aibot-node-sdk 未提供 WSClient，桥保持休眠')
    return
  }

  // 多机器人：bots 列表非空时逐条装配独立长连接；为空时回退到顶层单机器人
  // 配置（此时才允许 WECOM_BOT_ID / WECOM_BOT_SECRET 环境变量兜底）。
  const entries = Array.isArray(config.bots) && config.bots.length > 0
    ? config.bots
    : [{
      botId: (config.botId ?? '').trim() !== '' ? config.botId.trim() : String(process.env.WECOM_BOT_ID ?? '').trim(),
      secret: (config.secret ?? '').trim() !== '' ? config.secret : String(process.env.WECOM_BOT_SECRET ?? ''),
    }]

  const seenIds = new Set()
  let mounted = 0
  for (const bot of entries) {
    const botId = String(bot?.botId ?? '').trim()
    const secret = String(bot?.secret ?? '')
    if (botId === '' || secret === '') {
      logger.warn(`wecom-bot: 跳过 botId/secret 不完整的机器人条目（botId: ${botId === '' ? '(空)' : botId}）`)
      continue
    }
    if (seenIds.has(botId)) {
      logger.warn(`wecom-bot: 重复的 botId ${botId}，该条目已跳过`)
      continue
    }
    seenIds.add(botId)
    const eff = {
      botId,
      secret,
      name: String(bot?.name ?? '').trim(),
      agentPreset: String(bot?.agentPreset ?? '').trim() !== '' ? String(bot.agentPreset) : config.agentPreset,
      allowGroups: bot?.allowGroups === undefined || bot?.allowGroups === null
        ? config.allowGroups === true
        : bot.allowGroups === true,
      greeting: String(bot?.greeting ?? ''),
    }
    ctx.effect(() => mountClient(ctx, config, eff, logger), `wecom-bot.client.${botId}`)
    mounted++
  }
  if (mounted === 0) {
    logger.warn('wecom-bot: 没有可装配的机器人（bots 列表为空或 botId/secret 缺失，亦无环境变量兜底），桥保持休眠')
    return
  }
  logger.info(`wecom-bot: 桥已装配 ${mounted} 个机器人（${[...seenIds].join(', ')}），per-user 会话已启用`)
}

/**
 * Mount one WeCom long connection for a single bot entry.
 * @param ctx - Host root context carrying the agent/session services.
 * @param config - validated bridge configuration (shared fields).
 * @param eff - effective per-bot fields: botId, secret, agentPreset, allowGroups, greeting.
 * @param logger - guarded Host logger.
 */
function mountClient(ctx, config, eff, logger) {
  if (typeof WSClient !== 'function') return

  /**
   * 每会话本地开关箱（mailbox）：同一时刻至多 1 个回合执行中，其余消息
   * 在这里排队等待。key 是 sessionKeyFor() 得到的会话 id（含 botId，天然
   * 按「机器人 + 用户/群」隔离）。存在即代表该会话有回合在跑或正在收尾。
   * @type {Map<string, { pending: Array<object> }>}
   */
  const mailboxes = new Map()
  /** 每个会话最多排队等待的消息条数（不含正在执行的那一条）。 */
  const MAX_QUEUE_LENGTH = 5
  /** Recent message ids for redelivery deduplication. */
  const seen = new Map()

  function markSeen(msgid) {
    if (!msgid) return false
    const now = Date.now()
    for (const [key, ts] of seen) {
      if (now - ts > 600_000) seen.delete(key)
    }
    if (seen.has(msgid)) return true
    seen.set(msgid, now)
    if (seen.size > 1000) {
      const oldest = seen.keys().next().value
      if (oldest !== undefined) seen.delete(oldest)
    }
    return false
  }

  /** 发送一条独立的一次性提示消息（仅队列已满的「系统繁忙」用）。 */
  function notifyStatus(client, frame, text) {
    void sendText(client, frame, text)
  }

  /**
   * 在一条**流式占位消息**上展示前置状态（finish=false）。之后正式回复会
   * 用同一个 streamId 把内容整体覆盖掉（AI处理中 → 回复），因此聊天里
   * 不会留下单独的「AI处理中」/「等待处理」记录。
   */
  function showStatusStream(client, frame, streamId, text) {
    void client.replyStream(frame, streamId, text, false).catch(error => {
      logger.warn(`wecom-bot: 状态占位「${text}」发送失败：${error?.message ?? String(error)}`)
    })
  }

  /**
   * 出列时把「等待处理」占位刷新成「AI处理中」（复用同一条流消息）。
   * 若排队太久让旧流过期，则新开一条流消息。
   * @returns 可继续用于正式回复的 streamId。
   */
  async function promoteQueuedStatus(item) {
    try {
      await item.client.replyStream(item.frame, item.streamId, 'AI处理中', false)
      return item.streamId
    } catch (error) {
      logger.warn(`wecom-bot: 「等待处理」占位刷新失败（可能已过期）：${error?.message ?? String(error)}`)
      const fresh = newReqId('stream')
      try {
        await item.client.replyStream(item.frame, fresh, 'AI处理中', false)
      } catch (error2) {
        logger.warn(`wecom-bot: 「AI处理中」占位发送失败：${error2?.message ?? String(error2)}`)
      }
      return fresh
    }
  }

  /**
   * 把一条已校验的用户消息投进该会话的本地队列：
   *  - 会话空闲：立即出列执行，回「AI处理中」；
   *  - 已有回合执行中：排队等待（上限 MAX_QUEUE_LENGTH 条），回「等待处理」；
   *  - 队列已满：丢弃，回「系统繁忙,请稍后再试」。
   */
  function submitMessage(key, item) {
    const box = mailboxes.get(key)
    if (box !== undefined) {
      if (box.pending.length >= MAX_QUEUE_LENGTH) {
        logger.warn(`wecom-bot: 会话 ${key} 队列已满（等待 ${box.pending.length}/${MAX_QUEUE_LENGTH}），拒绝新消息`)
        notifyStatus(item.client, item.frame, '系统繁忙,请稍后再试')
        return
      }
      item.streamId = newReqId('stream')
      box.pending.push(item)
      logger.info(`wecom-bot: 会话 ${key} 回合执行中，消息已排队（第 ${box.pending.length}/${MAX_QUEUE_LENGTH} 位）`)
      showStatusStream(item.client, item.frame, item.streamId, '等待处理')
      return
    }

    const created = { pending: [] }
    mailboxes.set(key, created)
    item.streamId = newReqId('stream')
    showStatusStream(item.client, item.frame, item.streamId, 'AI处理中')
    void drainMailbox(key, created, item)
  }

  /**
   * 串行消费一个会话的队列：先执行入列的当前消息，然后依次出列后续等待
   * 消息（FIFO）。执行期间 mailbox 一直存在，新消息会排队而不是并发执行；
   * 全部处理完后删除 mailbox，恢复空闲。
   */
  async function drainMailbox(key, box, first) {
    let current = first
    try {
      while (current !== undefined) {
        try {
          await processMessage(current.client, current.frame, current.body, current.text, current.userid, current.parts, current.streamId)
        } catch (error) {
          logger.error(`wecom-bot: 会话 ${key} 队列消息处理异常：${error?.stack ?? error}`)
        }
        current = box.pending.shift()
        if (current !== undefined) {
          logger.info(`wecom-bot: 会话 ${key} 出列执行下一条消息（队列剩余 ${box.pending.length} 条）`)
          current.streamId = await promoteQueuedStatus(current)
        }
      }
    } finally {
      if (mailboxes.get(key) === box) mailboxes.delete(key)
    }
  }

  /** Resolve the absolute working directory for bot sessions. */
  function resolveCwd() {
    const configured = String(config.workspaceDir ?? '').trim()
    if (configured !== '') {
      return path.isAbsolute(configured) ? configured : path.resolve(process.cwd(), configured)
    }
    try {
      const fallback = ctx.get('workingDirectory')?.defaultDirectory
      if (typeof fallback === 'string' && fallback !== '') return fallback
    } catch { /* optional peer */ }
    return process.cwd()
  }

  /** Whether one absolute path is an existing directory. */
  function isUsableDirectory(dirPath) {
    if (typeof dirPath !== 'string' || dirPath === '') return false
    try {
      return fsSync.statSync(dirPath).isDirectory()
    } catch {
      return false
    }
  }

  /** Create one directory (recursive); returns whether it is usable afterwards. */
  function ensureDir(dirPath) {
    if (isUsableDirectory(dirPath)) return true
    try {
      fsSync.mkdirSync(dirPath, { recursive: true })
      logger.info(`wecom-bot: 工作目录不存在，已创建 ${dirPath}`)
      return true
    } catch (error) {
      logger.warn(`wecom-bot: 工作目录创建失败 ${dirPath}：${error?.message ?? error}`)
      return false
    }
  }

  /**
   * Align one agent's working directory with the configured workspace before
   * every turn. `workspaceDir` is the authoritative deployment setting: when
   * the user moves to a new workspace, existing bot sessions follow it —
   * whether their recorded cwd was deleted (self-heal) or still valid
   * (migration). New sessions are created directly in the configured
   * workspace; the directory is created on demand.
   */
  async function alignWorkingDirectory(agent) {
    const wd = ctx.get('workingDirectory')
    if (wd === undefined || typeof wd.get !== 'function' || typeof wd.set !== 'function') return
    let current
    try {
      current = wd.get(agent.session)
    } catch {
      return
    }
    const desired = resolveCwd()
    if (current === desired) return // already aligned (also covers the common no-op turn)
    if (typeof desired !== 'string' || desired === '') return
    if (!ensureDir(desired)) {
      logger.warn(`wecom-bot: 配置的工作区不可用（${desired}），本轮仍可能失败`)
      return
    }
    try {
      await wd.set(agent, desired)
      logger.info(`wecom-bot: 会话工作目录已对齐配置（${current || '(空)'} → ${desired}）`)
    } catch (error) {
      logger.warn(`wecom-bot: 工作目录切换失败（${current || '(空)'} → ${desired}）：${error?.message ?? error}`)
    }
  }

  /** Current provider/model pair for a fresh or resumed run. */
  function buildAgentOptions() {
    try {
      const selection = ctx.get('agentDefaultModel')?.currentSelection?.()
      return selection ? { ...selection } : {}
    } catch (error) {
      logger.warn(`wecom-bot: 读取默认模型失败（${error?.message ?? error}），将使用运行时默认`)
      return {}
    }
  }

  /** Preset-mounting setup callback for one acquire call. */
  function presetSetup(presetId) {
    return async (agentCtx) => {
      const preset = String(presetId ?? '').trim()
      const presets = ctx.get('agentPresets')
      if (presets && preset !== '') await presets.mount(agentCtx, preset)
    }
  }

  /**
   * Attach a bot session to the workspace owning its cwd, so the GUI sidebar
   * groups it under that workspace instead of "Ungrouped". Mirrors what
   * session.create does for GUI sessions (`workspace.attachSession`).
   * Idempotent and best-effort: an unavailable registry or a cwd without a
   * workspace record only logs, never fails message processing.
   */
  async function attachToWorkspace(sessionId, userid) {
    let workspaceRegistry
    try {
      workspaceRegistry = ctx.get('workspaceRegistry')
    } catch {
      workspaceRegistry = undefined
    }
    if (!workspaceRegistry?.resolveByPath) return
    try {
      const cwd = resolveCwd()
      const workspace = await workspaceRegistry.resolveByPath(cwd)
      if (workspace === undefined) {
        logger.info(`wecom-bot: cwd ${cwd} 未注册为工作区，会话 ${sessionId} 保持未分组`)
        return
      }
      if (!workspace.attachSession) return
      await workspace.attachSession(sessionId)
      logger.info(`wecom-bot: 会话 ${sessionId}（用户 ${userid}）已归入工作区 ${workspace.path}`)
    } catch (error) {
      logger.warn(`wecom-bot: 会话 ${sessionId} 归入工作区失败（不影响消息处理）：${error?.message ?? String(error)}`)
    }
  }

  /**
   * Acquire the live agent for one durable per-user session: reuse a live
   * agent, resume the persisted log, or create a brand-new session.
   */
  async function acquireAgent(sessionId, userid, body) {
    const agents = ctx.get('agents')
    // 归档会话的 pre-step 会被官方监听者拒绝（每回合 blocked），机器人会永久
    // 卡在占位帧上：检测到即自动解除归档（registry 对未归档 id 无写入 no-op）。
    // 触发源通常是用户在 GUI 里清理了某个工作区，连带归档了机器人会话。
    try {
      const registry = ctx.get('workspaceRegistry')
      const archived = registry?.archivedSessionIds
      if (Array.isArray(archived) && archived.includes(sessionId) && typeof registry.unarchiveSession === 'function') {
        await registry.unarchiveSession(sessionId)
        logger.warn(`wecom-bot: 会话 ${sessionId} 处于归档状态，已自动解除（否则每个回合都会被拒绝）`)
      }
    } catch (error) {
      logger.warn(`wecom-bot: 归档状态检查失败（不影响本次处理）：${error?.message ?? String(error)}`)
    }
    const live = agents?.get?.(sessionId)
    if (live !== undefined && live !== null) {
      await live.whenIdle?.()
      refreshLegacyTitle(live, userid, body)
      return live
    }
    const agentOptions = buildAgentOptions()
    const query = ctx.get('sessionQuery')
    if (query?.observeSession) {
      let observation
      try {
        observation = await query.observeSession(sessionId)
      } catch {
        observation = undefined
      }
      if (observation) {
        try {
          const usePreset = recordedPreset(observation.header, observation.events) ?? eff.agentPreset
          const handle = await agents.resume({
            resumeSessionId: sessionId,
            agentOptions,
            setup: presetSetup(usePreset),
          })
          // Repair membership for sessions persisted before attach existed
          // (idempotent: re-attaching an already-attached session is a no-op).
          await attachToWorkspace(sessionId, userid)
          refreshLegacyTitle(handle.agent, userid, body)
          logger.info(`wecom-bot: 已恢复会话 ${sessionId}（用户 ${userid}）`)
          return handle.agent
        } finally {
          await disposeObservation(observation)
        }
      }
    }
    const createCwd = resolveCwd()
    if (!isUsableDirectory(createCwd)) ensureDir(createCwd)
    const handle = await agents.create({
      sessionId,
      meta: { cwd: createCwd },
      agentOptions,
      setup: presetSetup(eff.agentPreset),
    })
    refreshLegacyTitle(handle.agent, userid, body)
    await attachToWorkspace(sessionId, userid)
    logger.info(`wecom-bot: 已创建会话 ${sessionId}（用户 ${userid}，cwd ${resolveCwd()}）`)
    return handle.agent
  }

  /**
   * 把旧版自动标题「企微 <userid>」迁移到新命名格式；用户手动改过的标题
   * （不匹配旧格式）保持不动。新建会话（尚无标题）也由此写入新标题。
   */
  function refreshLegacyTitle(agent, userid, body) {
    try {
      const titleService = ctx.get('sessionTitle')
      if (typeof titleService?.get !== 'function' || typeof titleService?.rename !== 'function') return
      const snapshot = titleService.get(agent.session)
      const current = snapshot?.title
      if (current !== undefined && !LEGACY_SESSION_TITLE_RE.test(current)) return
      const next = sessionTitleFor(eff, body, userid)
      if (next !== current) titleService.rename(agent.session, next)
    } catch (error) {
      logger.warn(`wecom-bot: 会话标题更新失败（不影响消息处理）：${error?.message ?? error}`)
    }
  }

  /** Drive one turn to quiescence with a bounded wait. */
  async function waitQuiescent(agent, timeoutMs) {
    const subagents = ctx.get('subagents')
    const work = (async () => {
      while (true) {
        const idleSeq = Number(agent.session.seq)
        await agent.whenIdle()
        let treeBusy = false
        try {
          treeBusy = subagents ? await subagents.waitForTreeWork(agent) : false
        } catch {
          treeBusy = false
        }
        if (!treeBusy && agent.status === 'idle' && Number(agent.session.seq) === idleSeq) return
        await new Promise(resolve => setTimeout(resolve, 60))
      }
    })()
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      let timer
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`回合超过 ${Math.round(timeoutMs / 1000)} 秒仍未完成`)), timeoutMs)
      })
      timer?.unref?.()
      try {
        await Promise.race([work, timeout])
      } finally {
        clearTimeout(timer)
      }
    } else {
      await work
    }
  }

  /**
   * Passive one-shot stream reply carrying the complete text.
   * `streamId` 给定时复用它（把占位的那条流消息落定），否则新开一条。
   */
  async function sendText(client, frame, text, streamId) {
    const payload = utf8Truncate(String(text ?? ''), MAX_FRAME_BYTES)
    if (payload === '') return
    try {
      await client.replyStream(frame, streamId ?? newReqId('stream'), payload, true)
    } catch (error) {
      logger.error(`wecom-bot: 回复发送失败：${error?.message ?? String(error)}`)
    }
  }

  /**
   * 把回复文本里识别出的本地图片/文件补发为企微媒体消息：
   * uploadMedia（分片上传）→ media_id → replyMedia（独立一条图片/文件消息）。
   * 失败只记日志，不影响已落定的文字回复。
   */
  async function sendOutboundMedia(client, frame, items) {
    for (const item of items) {
      try {
        const buffer = fsSync.readFileSync(item.path)
        if (buffer.length === 0) continue
        const upload = await client.uploadMedia(buffer, { type: item.type, filename: item.filename })
        if (upload?.media_id === undefined || upload.media_id === '') throw new Error('上传未返回 media_id')
        await client.replyMedia(
          frame,
          item.type,
          upload.media_id,
          item.type === 'video' ? { title: item.filename } : undefined,
        )
        logger.info(`wecom-bot: 回复中的本地${item.type === 'image' ? '图片' : item.type === 'video' ? '视频' : item.type === 'voice' ? '语音' : '文件'} ${item.path} 已转为企微媒体消息`)
      } catch (error) {
        logger.warn(`wecom-bot: 自动发送本地媒体失败（${item.path}）：${error?.message ?? String(error)}`)
      }
    }
  }

  /**
   * Download and durably store one message's media as DSH attachments, then
   * convert them into user-message content blocks. Images go through
   * `saveImage` (media type sniffed from magic bytes; on rejection, e.g. a
   * limit, they fall back to file attachments); files and videos go through
   * `saveFile`. Every failure degrades to a bracketed note in the prompt text
   * instead of failing the turn.
   */
  async function collectMediaBlocks(client, parts) {
    const blocks = []
    const notes = []
    const attachments = ctx.get('attachments')
    let imageIndex = 0
    let fileIndex = 0

    const saveAsFile = async (buffer, name) => {
      if (attachments === undefined || typeof attachments.saveFile !== 'function') return undefined
      return await attachments.saveFile({
        data: buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer ?? []),
        name,
      })
    }

    for (const image of parts.images) {
      imageIndex += 1
      const label = `图片${imageIndex}`
      try {
        if (typeof image.aeskey !== 'string' || image.aeskey === '') {
          notes.push(`[${label} 缺少解密密钥，无法下载]`)
          continue
        }
        const { buffer, filename } = await client.downloadFile(image.url, image.aeskey)
        const mediaType = sniffImageMediaType(buffer)
        const name = typeof filename === 'string' && filename !== '' ? filename : label
        if (mediaType !== null && attachments !== undefined && typeof attachments.saveImage === 'function') {
          try {
            const ref = await attachments.saveImage({
              data: buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer),
              mediaType,
              name,
            })
            blocks.push({ type: 'image', attachment: ref })
            continue
          } catch (error) {
            notes.push(`[${label} ${error?.message ?? '保存失败'}，已改存为文件]`)
          }
        }
        const ref = await saveAsFile(buffer, mediaType === null
          ? (name.includes('.') ? name : `${name}.bin`)
          : name)
        if (ref !== undefined) {
          blocks.push({ type: 'file', attachment: ref })
        } else {
          notes.push(`[${label} 保存失败：附件服务不可用]`)
        }
      } catch (error) {
        notes.push(`[${label} 下载失败：${error?.message ?? String(error)}]`)
      }
    }

    for (const file of parts.files) {
      fileIndex += 1
      const label = fileIndex === 1 && parts.images.length === 0 ? '文件' : `文件${fileIndex}`
      try {
        if (typeof file.aeskey !== 'string' || file.aeskey === '') {
          notes.push(`[${label} 缺少解密密钥，无法下载]`)
          continue
        }
        const { buffer, filename } = await client.downloadFile(file.url, file.aeskey)
        const ref = await saveAsFile(buffer, typeof filename === 'string' && filename !== '' ? filename : label)
        if (ref !== undefined) {
          blocks.push({ type: 'file', attachment: ref })
        } else {
          notes.push(`[${label} 保存失败：附件服务不可用]`)
        }
      } catch (error) {
        notes.push(`[${label} 下载失败：${error?.message ?? String(error)}]`)
      }
    }

    return { blocks, notes }
  }

  /** Process one deduplicated user message end to end. */
  async function processMessage(client, frame, body, text, userid, parts, streamId) {
    const sessionId = sessionKeyFor(eff, body)
    // Register the conversation for wecom_send_media: the chat the message
    // came from (group chatid / single-chat userid) and the owning client.
    wecomContexts.set(sessionId, {
      client,
      chatid: body?.chattype === 'group' ? String(body.chatid) : userid,
      botId: eff.botId,
      userid,
      at: Date.now(),
    })
    try {
      await ctx.get('loader')?.await?.()
      const agent = await acquireAgent(sessionId, userid, body)
      // 每回合把会话工作目录对齐到配置的 workspaceDir：换工作区后所有
      // 机器人会话（含老会话）自动跟随新工作区；目录不存在则自动创建。
      await alignWorkingDirectory(agent)
      try {
        if (config.approvalPolicy !== undefined) {
          ctx.get('approval')?.setPolicy?.(agent, config.approvalPolicy)
        }
      } catch { /* policy is best-effort */ }

      // 下载并保存媒体（在占位帧之前：下载可能耗时，先让用户看到思考中）。
      const media = await collectMediaBlocks(client, parts ?? { images: [], files: [] })

      const firstSeq = Number(agent.session.seq)
      // 前置占位（AI处理中 / 等待处理）已经在 streamId 上发过，这里直接沿用同一条
      // 流消息继续写：首个文本会替换掉占位，finish 帧落定最终回答。
      const streamer = config.streamReply === true
        ? attachStreamer(ctx, agent, client, frame, logger, '', streamId)
        : undefined
      let failure
      let failureSeq = 0
      const stopErrors = ctx.on('agent/error', ({ agent: subject, error }) => {
        if (subject === agent) {
          failure = error
          failureSeq = Number(agent.session.seq)
        }
      })
      const stopTerminal = ctx.on('session/event', (session, event) => {
        if (session === agent.session && event?.type === 'turn/end'
          && failure !== undefined && Number(event.seq) >= failureSeq) {
          failure = undefined
        }
      })
      let timedOut = false
      try {
        const blocks = []
        const promptText = prefixBotSource(eff, text) + (media.notes.length > 0 ? `\n${media.notes.join('\n')}` : '')
        if (promptText.trim() !== '' || media.blocks.length === 0) {
          blocks.push({ type: 'text', text: promptText === '' ? '（无文字内容）' : promptText })
        }
        blocks.push(...media.blocks)
        agent.followup(makeUserMessage(blocks))
        try {
          await waitQuiescent(agent, config.turnTimeoutMs)
        } catch (error) {
          timedOut = true
          logger.warn(`wecom-bot: 会话 ${sessionId} 等待回合超时：${error?.message ?? error}`)
        }
      } finally {
        stopErrors()
        stopTerminal()
      }

      try {
        await ctx.get('sessions')?.flush?.(agent.session)
      } catch { /* flush is best-effort */ }

      const outcome = summarizeSession(agent.session, firstSeq)
      if (timedOut) {
        // 累积协议：用落定帧把占位/部分内容替换为超时提示。
        if (streamer !== undefined) await streamer.finish('⏳ 还在处理上一个请求，完成后会继续；请稍后再发一条消息。')
        else await sendText(client, frame, '⏳ 还在处理上一个请求，完成后会继续；请稍后再发一条消息。', streamId)
        return
      }
      if (failure !== undefined || outcome.reason?.kind === 'error') {
        const detail = failure?.message ?? outcome.reason?.error?.message ?? '未知错误'
        if (streamer !== undefined) await streamer.finish(`⚠️ 处理失败：${detail}`)
        else await sendText(client, frame, `⚠️ 处理失败：${detail}`, streamId)
        return
      }
      // 回复正文里指向本地图片/文件的 markdown 链接 → 换成「已发送…」文案，
      // 随后以真正的企微图片/文件消息补发（企微里能直接看/下载）。
      const outbound = extractOutboundMedia(outcome.text, resolveCwd())
      const finalText = outcome.text === '' ? '（本轮没有产生文本回复）' : outbound.text
      if (streamer !== undefined) {
        // finish 帧携带权威全文（协议：finish 帧 content 即最终落定消息）。
        await streamer.finish(finalText)
      } else {
        await sendText(client, frame, finalText, streamId)
      }
      if (outbound.items.length > 0) await sendOutboundMedia(client, frame, outbound.items)
    } catch (error) {
      logger.error(`wecom-bot: 会话 ${sessionId} 处理失败：${error?.stack ?? error}`)
      await sendText(client, frame, `⚠️ 处理失败：${error?.message ?? String(error)}`, streamId)
    }
  }

  /** Route one WeCom callback frame into the bridge. */
  function handleMessage(client, frame) {
    const body = /** @type {any} */ (frame?.body)
    const userid = body?.from?.userid
    if (!userid) return
    const isGroup = body?.chattype === 'group'
    if (isGroup && body?.chatid === undefined) return
    if (isGroup && eff.allowGroups !== true) return
    if (markSeen(body?.msgid)) return
    const parts = collectIncoming(body)
    if (isGroup && parts.texts.length > 0) {
      // 群聊 @ 触发的消息通常以「@机器人名 」开头：剥离后再注入 prompt。
      parts.texts[0] = parts.texts[0].replace(/^@[^@\s]{1,64}\s*/, '').trim()
      if (parts.texts[0] === '') parts.texts.shift()
    }
    const text = parts.texts.filter(item => item.trim() !== '').join('\n').trim()
    const hasMedia = parts.images.length > 0 || parts.files.length > 0
    if (text === '' && !hasMedia) return // 纯 @ 或空消息：不触发回合
    submitMessage(sessionKeyFor(eff, body), { client, frame, body, text, userid, parts })
  }

  // Mount the long connection; the returned closure disposes it. Registered
  // by apply() inside ctx.effect() per bot entry.
  const client = new WSClient({
    botId: eff.botId,
    secret: eff.secret,
    logger: {
      debug: () => { /* SDK debug noise stays off */ },
      info: message => logger.info(`wecom-bot[${eff.botId}][sdk]: ${message}`),
      warn: message => logger.warn(`wecom-bot[${eff.botId}][sdk]: ${message}`),
      error: message => logger.error(`wecom-bot[${eff.botId}][sdk]: ${message}`),
    },
  })
  client.on('connected', () => logger.info(`wecom-bot[${eff.botId}]: 已连接企业微信长连接`))
  client.on('authenticated', () => logger.info(`wecom-bot[${eff.botId}]: 机器人认证成功，开始接收消息`))
  client.on('disconnected', reason => logger.warn(`wecom-bot[${eff.botId}]: 连接断开：${reason}`))
  client.on('reconnecting', attempt => logger.warn(`wecom-bot[${eff.botId}]: 第 ${attempt} 次重连…`))
  client.on('error', error => logger.error(`wecom-bot[${eff.botId}]: 连接错误：${error?.message ?? String(error)}`))
  client.on('message', frame => handleMessage(client, frame))
  client.on('event', frame => {
    const kind = /** @type {any} */ (frame?.body)?.event?.event_type
      ?? /** @type {any} */ (frame?.body)?.event?.type
    logger.info(`wecom-bot[${eff.botId}]: 收到事件 ${String(kind ?? '(未知)')}`)
  })
  client.on('event.enter_chat', frame => {
    if (String(eff.greeting ?? '').trim() === '') return
    void client.replyWelcome(frame, {
      msgtype: 'text',
      text: { content: String(eff.greeting) },
    }).catch(error => logger.warn(`wecom-bot[${eff.botId}]: 欢迎语发送失败：${error?.message ?? error}`))
  })
  client.connect()
  logger.info(`wecom-bot[${eff.botId}]: 桥已装配（preset ${eff.agentPreset || '(默认)'}，群聊 ${eff.allowGroups ? '开' : '关'}）`)
  return () => {
    try {
      client.disconnect()
    } catch { /* already down */ }
    mailboxes.clear()
    seen.clear()
    for (const [key, context] of wecomContexts) {
      if (context.client === client) wecomContexts.delete(key)
    }
  }
}

/* ------------------------------------------------------------------ */
/* configuration tool                                                  */
/* ------------------------------------------------------------------ */

/** Mask one secret for display: presence and rough size, never the value. */
function maskSecret(secret) {
  const text = String(secret ?? '')
  if (text === '') return '(未设置)'
  return `${text.slice(0, 4)}…（${text.length} 字符）`
}

/** Render one configured bot entry as a readable line. */
function renderBot(bot, index) {
  const name = String(bot?.name ?? '').trim()
  return `${index + 1}.${name ? ` 「${name}」` : ''} ${bot.botId}  secret=${maskSecret(bot.secret)}  preset=${bot.agentPreset || '(全局)'}  群聊=${bot.allowGroups ? '开' : '关'}${bot.greeting ? `  欢迎语="${bot.greeting}"` : ''}`
}

/**
 * Register the model-facing configuration tool. Available even while the
 * bridge is dormant, so an agent can set up the very first bot credentials.
 */
function registerConfigTool(ctx, config, logger) {
  const tools = ctx.get('tools')
  if (tools === undefined || typeof tools.register !== 'function') {
    logger.warn('wecom-bot: tools 服务不可用，配置工具未注册')
    return
  }

  /**
   * 完整配置快照：每次写入都携带全部字段，保证 profile 层不会因缺少字段
   * 而丢掉共享配置（尤其是 workspaceDir / approvalPolicy 等）。
   * @param bots - 机器人列表。
   * @param workspaceDirOverride - 可选的全局工作目录覆盖（update 动作用）。
   * @param base - 全局字段的最新持久化值（编辑回调传入的 cur）；缺省用激活快照。
   */
  const fullConfig = (bots, workspaceDirOverride, base) => {
    const g = (base && typeof base === 'object') ? base : config
    return {
      botId: String(g.botId ?? ''),
      secret: String(g.secret ?? ''),
      agentPreset: String(g.agentPreset ?? ''),
      workspaceDir: workspaceDirOverride !== undefined ? String(workspaceDirOverride) : String(g.workspaceDir ?? ''),
      approvalPolicy: g.approvalPolicy ?? 'never',
      streamReply: g.streamReply !== false,
      allowGroups: g.allowGroups === true,
      greeting: String(g.greeting ?? ''),
      turnTimeoutMs: Number(g.turnTimeoutMs) > 0 ? Number(g.turnTimeoutMs) : 600000,
      bots,
    }
  }

  const definition = {
    name: 'wecom_bot_config',
    description:
      '管理 wecom-bot-bridge 插件的企业微信机器人配置。list 列出已配置机器人（Secret 打码）；'
      + 'set_secret 为指定 BotID 设置/更新 Secret；set_name 设置/更新机器人显示名称（注入消息前缀「消息来自{name}机器人: 」，name 以“机器人”结尾时不重复追加）；'
      + 'update 更新已有机器人的可选字段（allowGroups/agentPreset/greeting/name/secret，botId 留空且给出 allowGroups 时应用到全部机器人；给出 workspaceDir 时修改全局工作目录）；'
      + 'add 新增或覆盖机器人（upsert：BotID 已存在时以本次配置为准，未给出的字段保留原值）；remove 删除机器人。'
      + '每次保存都完整保留全局设置（工作区/审批策略等），不会因增删机器人而丢失。保存后插件自动重启并按新配置重连。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'set_secret', 'set_name', 'update', 'add', 'remove'],
          description: 'list 列出 | set_secret 设密 | set_name 设名 | update 更新字段 | add 新增 | remove 删除。',
        },
        botId: {
          type: 'string',
          description: '机器人 BotID。set_secret / set_name / update（单机器人）/ remove 时必填；update 时留空且给出 allowGroups 会应用到全部机器人。',
        },
        secret: {
          type: 'string',
          description: '该 BotID 对应的 Secret。set_secret / add 时必填；update 可选。',
        },
        name: {
          type: 'string',
          description: '机器人显示名称。set_name 必填；add/update 可选。消息注入时前缀「消息来自{name}机器人: 」供 agent 识别角色。',
        },
        agentPreset: {
          type: 'string',
          description: '可选（add/update）：该机器人的 agent preset 覆盖；留空用全局 agentPreset。',
        },
        allowGroups: {
          type: 'boolean',
          description: '可选（add/update）：是否响应群聊 @ 消息。update 时若 botId 留空则应用到全部机器人。',
        },
        greeting: {
          type: 'string',
          description: '可选（add/update）：用户当天首次进入会话时的欢迎语。',
        },
        workspaceDir: {
          type: 'string',
          description: '可选（update）：全部机器人会话的工作目录（绝对路径）。update 时给出即修改全局配置。',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { report: { type: 'string' } },
        required: ['report'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.report }],
    },
    async execute(args, exec) {
      const editor = ctx.get('configEditor')
      const entry = ctx.fiber?.entry
      if (editor === undefined || typeof editor.edit !== 'function' || entry === undefined) {
        throw new Error('当前 profile 未提供配置编辑器，无法保存机器人配置')
      }

      // 机器人列表以「编辑器当前持久化值」为准（cur.bots），config 快照只作兜底，
      // 避免同进程连续多次写入时用旧快照覆盖新配置。
      const latestBots = (cur) => {
        const source = Array.isArray(cur?.bots) ? cur.bots : (Array.isArray(config.bots) ? config.bots : [])
        return source.map(bot => ({ ...bot }))
      }
      const idOf = bot => String(bot?.botId ?? '').trim()
      const findBot = (bots, id) => bots.find(bot => idOf(bot) === id)

      /**
       * 在编辑回调内对最新列表应用 mutator 并写入完整配置快照。
       * mutator 抛错则本次编辑整体失败、不落盘。
       */
      const applyBots = async (mutator, workspaceDirOverride) => {
        let report
        await editor.edit(entry, (cur) => {
          const bots = latestBots(cur)
          report = mutator(bots)
          return fullConfig(bots, workspaceDirOverride, cur)
        })
        return report
      }

      if (args.action === 'list') {
        // list 只读：用编辑器当前用户层值渲染（读不到时退回 config 快照）。
        let snapshot
        try {
          const row = editor.configuration?.().find(row =>
            row.entry === entry || (entry?.id !== undefined && row.entry?.id === entry.id))
          const rows = row?.override?.bots
          snapshot = Array.isArray(rows) ? rows : config.bots
        } catch {
          snapshot = config.bots
        }
        const current = (Array.isArray(snapshot) ? snapshot : []).map(bot => ({ ...bot }))
        const lines = current.length === 0
          ? ['（尚未配置任何机器人）']
          : current.map((bot, index) => renderBot(bot, index))
        return { report: `企业微信机器人配置（共 ${current.length} 个）：\n${lines.join('\n')}` }
      }

      const botId = String(args.botId ?? '').trim()
      if (args.action === 'set_secret') {
        if (botId === '' || String(args.secret ?? '') === '') {
          throw new Error('set_secret 需要 botId 和 secret 两个参数')
        }
        const report = await applyBots((bots) => {
          const target = findBot(bots, botId)
          if (target === undefined) {
            throw new Error(`未找到 BotID "${botId}"；当前已配置：${bots.map(idOf).join(', ') || '(无)'}`)
          }
          target.secret = String(args.secret)
          return `已更新 ${botId} 的 Secret。插件正在重启并按新配置重连。`
        })
        return { report }
      }

      if (args.action === 'set_name') {
        if (botId === '') {
          throw new Error('set_name 需要 botId 参数')
        }
        const name = String(args.name ?? '').trim()
        const report = await applyBots((bots) => {
          const target = findBot(bots, botId)
          if (target === undefined) {
            throw new Error(`未找到 BotID "${botId}"；当前已配置：${bots.map(idOf).join(', ') || '(无)'}`)
          }
          target.name = name
          return name === ''
            ? `已清除 ${botId} 的显示名称（此后消息前缀回退为 BotID）。插件正在重启并按新配置重连。`
            : `已设置 ${botId} 的显示名称为「${name}」，后续消息将以「消息来自${name}${name.endsWith("机器人") ? "" : "机器人"}: 」前缀注入。插件正在重启并按新配置重连。`
        })
        return { report }
      }

      if (args.action === 'update') {
        // 全局字段：workspaceDir（全部机器人会话的工作目录）。
        const workspaceDir = String(args.workspaceDir ?? '').trim()
        // botId 留空且给出 allowGroups → 应用到全部机器人（批量开关群聊）。
        const applyAll = botId === '' && args.allowGroups !== undefined
        const report = await applyBots((bots) => {
          const targets = applyAll ? bots : bots.filter(bot => idOf(bot) === botId)
          if (targets.length === 0 && workspaceDir === '') {
            throw new Error(`未找到 BotID "${botId}"；当前已配置：${bots.map(idOf).join(', ') || '(无)'}（若要改全局工作目录请给 workspaceDir 参数）`)
          }
          for (const target of targets) {
            if (args.name !== undefined) target.name = String(args.name).trim()
            if (args.agentPreset !== undefined) target.agentPreset = String(args.agentPreset)
            if (args.allowGroups !== undefined) target.allowGroups = args.allowGroups === true
            if (args.greeting !== undefined) target.greeting = String(args.greeting)
            if (args.secret !== undefined && args.secret !== '') target.secret = String(args.secret)
          }
          const parts = []
          if (workspaceDir !== '') parts.push(`全局工作目录 → ${workspaceDir}`)
          if (targets.length > 0) parts.push(`已更新 ${targets.map(t => idOf(t)).join(', ')}${args.allowGroups !== undefined ? `（群聊=${args.allowGroups === true ? '开' : '关'}）` : ''}`)
          return `${parts.join('；')}。插件正在重启并按新配置重连。`
        }, workspaceDir !== '' ? workspaceDir : undefined)
        return { report }
      }

      if (args.action === 'add') {
        if (botId === '' || String(args.secret ?? '') === '') {
          throw new Error('add 需要 botId 和 secret 两个参数')
        }
        // Upsert 语义：BotID 已存在时以本次给出的配置为准（未给出的字段保留旧值），
        // 并把该条目移到列表末尾（列表顺序 = 最近更新顺序）。
        const draft = {
          botId,
          secret: String(args.secret),
          name: args.name !== undefined ? String(args.name).trim() : undefined,
          agentPreset: args.agentPreset !== undefined ? String(args.agentPreset) : undefined,
          allowGroups: args.allowGroups !== undefined ? args.allowGroups === true : undefined,
          greeting: args.greeting !== undefined ? String(args.greeting) : undefined,
        }
        const report = await applyBots((bots) => {
          const existingIndex = bots.findIndex(bot => idOf(bot) === botId)
          if (existingIndex >= 0) {
            const merged = { ...bots[existingIndex] }
            for (const [key, value] of Object.entries(draft)) {
              if (value !== undefined && !(key === 'secret' && value === '')) merged[key] = value
            }
            bots.splice(existingIndex, 1)
            bots.push(merged)
            const renamed = draft.name !== undefined && draft.name !== '' ? `，名称「${draft.name}」` : ''
            return `机器人 ${botId} 已存在，已按本次配置覆盖更新${renamed}（未给出的字段保留原值），并移到列表末尾。插件正在重启并按新配置重连。`
          }
          bots.push({
            botId,
            secret: draft.secret,
            name: draft.name ?? '',
            agentPreset: draft.agentPreset ?? '',
            allowGroups: draft.allowGroups ?? false,
            greeting: draft.greeting ?? '',
          })
          return `已添加机器人 ${botId}${draft.name ? `（「${draft.name}」）` : ''}。插件正在重启并按新配置重连。`
        })
        return { report }
      }

      // remove
      if (botId === '') throw new Error('remove 需要 botId 参数')
      const report = await applyBots((bots) => {
        const next = bots.filter(bot => idOf(bot) !== botId)
        if (next.length === bots.length) {
          throw new Error(`未找到 BotID "${botId}"；当前已配置：${bots.map(idOf).join(', ') || '(无)'}`)
        }
        return `已删除机器人 ${botId}（剩余 ${next.length} 个）。插件正在重启并按新配置重连。`
      })
      return { report }
    },
  }

  ctx.effect(() => tools.register(definition), 'wecom-bot.config-tool')
  logger.info('wecom-bot: 配置工具 wecom_bot_config 已注册')
}

/* ------------------------------------------------------------------ */
/* send-media tool                                                     */
/* ------------------------------------------------------------------ */

/**
 * 企微各类临时素材的大小上限（官方长连接文档）：
 * 图片 10MB、语音 2MB、视频 10MB、普通文件 20MB。
 */
const WECOM_MEDIA_LIMITS = {
  image: 10 * 1024 * 1024,
  voice: 2 * 1024 * 1024,
  video: 10 * 1024 * 1024,
  file: 20 * 1024 * 1024,
}

/** 把一个素材类型的上限格式化成 MB 文案。 */
function wecomLimitLabel(type) {
  return `${Math.round((WECOM_MEDIA_LIMITS[type] ?? WECOM_MEDIA_LIMITS.file) / (1024 * 1024))}MB`
}

/** Classify one upload as image / voice / video / file for WeCom. */
function wecomUploadTypeOf(buffer, filename) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer ?? [])
  if (bytes.length >= 4) {
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image'
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image'
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image'
  }
  const ext = String(filename ?? '').split('.').pop().toLowerCase()
  if (ext === 'amr') return 'voice'
  if (ext === 'mp4') return 'video'
  return 'file'
}

/**
 * Register the model-facing send-media tool. It uploads a workspace file
 * through the WeCom chunked path and pushes it into the WeCom conversation
 * the session last received a message from (or an explicit chatid).
 */
function registerSendMediaTool(ctx, logger) {
  const tools = ctx.get('tools')
  if (tools === undefined || typeof tools.register !== 'function') return

  const definition = {
    name: 'wecom_send_media',
    description:
      '向企业微信对话发送图片/文件/视频/语音。path 是要发送的文件路径（绝对路径，或相对当前会话工作目录）；'
      + '默认发给当前用户正在对话的企微会话（本回合或最近一条消息的来源），也可用 chatid 指定。'
      + '素材上限：图片 ≤10MB（PNG/JPEG/GIF）、视频 ≤10MB（MP4）、语音 ≤2MB（AMR）、文件 ≤20MB。'
      + '图片按内容识别（PNG/JPEG/GIF），其余按扩展名归类；回复正文里的本地图片/文件 markdown 链接也会自动转成媒体消息。',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: '要发送的文件路径（绝对路径，或相对当前会话工作目录）。',
        },
        chatid: {
          type: 'string',
          description: '可选：目标会话 id（单聊为用户 userid，群聊为群 chatid）。缺省发送到当前会话最近一次消息来源。',
        },
        filename: {
          type: 'string',
          description: '可选：在企微中展示的文件名；缺省用 path 的文件名。',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { report: { type: 'string' } },
        required: ['report'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.report }],
    },
    async execute(args, exec) {
      const sessionId = exec?.agent?.session?.id
      const context = sessionId !== undefined ? wecomContexts.get(sessionId) : undefined
      const chatid = String(args.chatid ?? '').trim() !== ''
        ? String(args.chatid).trim()
        : context?.chatid
      if (chatid === undefined || chatid === '' || context?.client === undefined) {
        throw new Error('该会话没有已知的企微对话来源：先收到一条该用户/群的消息后再发送，或显式给出 chatid')
      }

      const rawPath = String(args.path ?? '').trim()
      if (rawPath === '') throw new Error('需要 path 参数：要发送的文件路径')
      const resolved = path.isAbsolute(rawPath) ? rawPath : path.resolve(process.cwd(), rawPath)
      let buffer
      try {
        buffer = fsSync.readFileSync(resolved)
      } catch (error) {
        throw new Error(`无法读取文件 ${resolved}：${error?.message ?? error}`)
      }
      if (buffer.length === 0) throw new Error(`文件为空：${resolved}`)

      const filename = String(args.filename ?? '').trim() !== ''
        ? String(args.filename).trim()
        : path.basename(resolved)
      const uploadType = wecomUploadTypeOf(buffer, filename)
      const limit = WECOM_MEDIA_LIMITS[uploadType] ?? WECOM_MEDIA_LIMITS.file
      if (buffer.length > limit) {
        const kind = uploadType === 'image' ? '图片' : uploadType === 'voice' ? '语音' : uploadType === 'video' ? '视频' : '文件'
        throw new Error(`${kind}超过企微上限 ${wecomLimitLabel(uploadType)}：${buffer.length} 字节（${resolved}）`)
      }
      const upload = await context.client.uploadMedia(
        buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer),
        { type: uploadType, filename },
      )
      if (upload?.media_id === undefined || upload?.media_id === '') {
        throw new Error(`上传失败：未返回 media_id（${filename}）`)
      }
      await context.client.sendMediaMessage(chatid, uploadType, upload.media_id)
      return {
        report: `已向企微会话 ${chatid} 发送${uploadType === 'image' ? '图片' : uploadType === 'voice' ? '语音' : uploadType === 'video' ? '视频' : '文件'}「${filename}」（${Math.ceil(buffer.length / 1024)} KB）。`,
      }
    },
  }

  ctx.effect(() => tools.register(definition), 'wecom-bot.send-media-tool')
  logger.info('wecom-bot: 发送工具 wecom_send_media 已注册')
}
