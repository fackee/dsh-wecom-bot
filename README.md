# dsh-wecom-bot

[![dsh-plugin](https://img.shields.io/badge/topic-dsh--plugin-blue)](https://github.com/topics/dsh-plugin)

中文 | [English](#english)

DeepSeek Harness（DSH）的企业微信智能机器人插件：通过**官方 WebSocket 长连接**接入企微智能机器人（API 模式），
把机器人收到的消息路由给当前 agent，并**按用户维度**维护持久化 DSH 会话——每个用户与机器人之间的记忆跨重启保留。

无需公网 IP、无需回调 URL：由本机主动向企微建立长连接。

## ✨ 功能

- **长连接接入**：基于官方 `@wecom/aibot-node-sdk`（`wss://openws.work.weixin.qq.com`，`aibot_subscribe` 凭证订阅 + 30s 心跳 + 断线指数退避重连）。
- **按用户会话记忆**：单聊会话 id = `wecom-<botId>-u-<userid>`，群聊 = `wecom-<botId>-g-<chatid>`；会话日志由 DSH 持久化（JSONL），重启后自动恢复，历史完整保留。
- **多机器人**：一个插件实例管理任意多个企微机器人，每个条目一条独立长连接，可单独覆盖 `agentPreset` / 群聊开关 / 欢迎语；会话天然隔离。
- **群聊 @ 触发**：可开关；自动剥离 `@机器人名` 前缀。
- **流式回复**：遵循企微「累积全文」协议——同一条流消息先显示状态占位，首个文本立即替换，打字机式增长，结束帧落定完整全文；单帧 20480 字节上限内做 UTF-8 字节安全截断/分段。
- **消息队列**：每个会话（机器人 + 用户/群）本地 FIFO 队列——同一时刻只跑一个回合，最多排队 5 条；状态占位复用正式回复的流消息（`AI处理中` 立即执行 / `等待处理` 排队中 → 出列后刷新为 `AI处理中` → 全文覆盖），不留单独的状态气泡；仅队列已满时回一条 `系统繁忙,请稍后再试`。
- **多模态回复**：最终回复里的本地图片/文件 markdown 链接自动 `uploadMedia` 并补发为企微 `image`/`file`/`video`/`voice` 消息（企微直接渲染）；也可用 `wecom_send_media` 工具显式发送。图片 ≤10MB、视频 ≤10MB、语音 ≤2MB、文件 ≤20MB。
- **三种配置方式**：
  1. 会话内 **agent 工具** `wecom_bot_config`（list / set_secret / set_name / update / add / remove）；
  2. **Plugins 配置页**（Web GUI，按 BotID 逐行填 Secret）；
  3. 直接编辑 profile YAML。
- **每机器人名称前缀**：消息注入时带「消息来自{name}机器人: 」前缀，agent 可识别当前角色。

## 📦 安装

### 方式一：一句话让 DSH 安装（推荐）

在你的 DSH 会话里说：

> 请帮我安装 dsh-wecom-bot 插件：https://github.com/fackee/dsh-wecom-bot

### 方式二：Plugins 界面安装

设置 → **Plugins** → **Add plugin**，安装源填 Git 地址：

```
git+https://github.com/fackee/dsh-wecom-bot
```

### 方式三：本地开发安装

```bash
git clone https://github.com/fackee/dsh-wecom-bot
# 在 DSH：Plugins → Add plugin → 选择该目录（本地目录安装会链接 checkout）
```

> 插件依赖 `@wecom/aibot-node-sdk` 与 `@deepseek-ai/schemastery`，安装过程会自动安装。

## 🚀 快速开始

1. **企微后台创建机器人**：管理后台 → 协作/智能工作台 → **智能机器人** → 创建 →
   **API 模式** → 接收消息方式选 **长连接** → 记下 **BotID** 与 **Secret**。
2. **配置凭证**（任选其一）：
   - 会话里对 agent 说「给机器人 `<BotID>` 配置 Secret：`<Secret>`」；
   - 或 Plugins → 企业微信机器人桥 的配置页逐行填写；
   - 或编辑 profile 的 `cordis.patch.yml` 中 `wecom-bot-bridge` 的 `bots` 列表。
3. **在企微里对话**：把机器人加为联系人（或拉进群并允许群聊），发消息即触发 agent。
4. **查看记忆**：每个用户在 DSH 侧是一个普通会话（单聊标题 `企微单聊-<机器人名称>-<userid>`，群聊 `企微群聊-<机器人名称>-<chatid>`），可在 GUI 里查看轨迹、人工接管。

## ⚙️ 配置项

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `botId` / `secret` | `''` | 单机器人模式凭证（也可用环境变量 `WECOM_BOT_ID` / `WECOM_BOT_SECRET`） |
| `bots` | `[]` | 多机器人列表；每项 `botId`/`secret` 必填，可覆盖 `name`/`agentPreset`/`allowGroups`/`greeting` |
| `agentPreset` | `standard` | 机器人会话使用的 agent preset |
| `workspaceDir` | Host 默认 | 会话工作目录（绝对路径）；**变更后所有机器人会话在下一回合自动跟随新工作区**（目录不存在会自动创建） |
| `approvalPolicy` | `never` | 无人值守：需审批操作自动拒绝；`ask` 转 GUI 应答 |
| `streamReply` | `true` | 流式回复 |
| `allowGroups` | `false` | 是否响应群聊 @ 消息（可被机器人条目覆盖） |
| `greeting` | `''` | 用户当天首次进入会话的欢迎语 |
| `turnTimeoutMs` | `600000` | 单回合等待上限 |

> ⚠️ Secret 以明文保存在本机 profile 配置中；请勿把配置文件提交到仓库或分享给他人。

## 🧠 会话与记忆机制

1. 收到 `aibot_msg_callback` 后按发送者定位持久会话：单聊 `wecom-<botId>-u-<userid>`，群聊 `wecom-<botId>-g-<chatid>`。
2. 会话不存在 → 以对应 `agentPreset` 创建；已持久化但未存活 → 自动恢复；已存活 → 复用。同一会话的连续消息进入本地 FIFO 队列串行处理（每会话最多 5 条等待）。
3. 消息经 `agent.followup()` 注入，回合结束（含子代理收敛）后回传最终文本；流式增量实时推送。
4. 上下文压力由 DSH 压缩服务自动处理。

## 🗂 文件结构

```
index.js            Host 插件：企微长连接、按用户会话、流式回复、配置工具
client.js           Web 客户端半边：Plugins 配置页（plugins.row.config 槽位）
cordis.patch.yml    bundle patch：安装后自动插入 wecom-bot-bridge 行
locale/             插件显示元数据（中/英）
icon.svg            插件图标
docs/DETAIL.md      详细使用说明
```

## ⚠️ 已知限制

- **媒体接收已支持**：图片/文件/视频自动下载解密存为 DSH 附件并注入模型；语音按转文本处理。回发：回复正文里的本地图片/文件链接自动转成企微媒体消息（最多 5 个），也可用 `wecom_send_media` 工具显式发送（图片 10MB / 视频 10MB / 语音 2MB / 文件 20MB）。
- 企微智能机器人**暂不支持「引用原消息」回复**（官方能力边界），插件按普通消息回复；入站引用内容不处理。
- 群聊消息需 `allowGroups: true` 才处理；需先 @ 机器人（企微侧行为）。
- **Plugins 配置页**在 Web GUI 可用；DSH Desktop 桌面版当前不装载第三方 bundle 的浏览器模块，桌面版请用 `wecom_bot_config` 工具或 YAML 配置（功能等价）。

## 📄 License

MIT © fackee

---

<a id="english"></a>
# dsh-wecom-bot (English)

[中文](#dsh-wecom-bot) | English

A DeepSeek Harness (DSH) plugin that bridges **WeCom (企业微信) AI bots** — API-mode long
connection — to your agent: each WeCom user gets a durable DSH session, so group and
1:1 conversations keep their memory across restarts.

No public IP and no callback URL: this machine dials out to WeCom.

## ✨ Features

- **Long connection** via the official `@wecom/aibot-node-sdk`
  (`wss://openws.work.weixin.qq.com`, `aibot_subscribe` credentials, 30 s heartbeat,
  exponential reconnect).
- **Per-user durable sessions**: 1:1 chats map to `wecom-<botId>-u-<userid>`, group chats to
  `wecom-<botId>-g-<chatid>`; DSH persists the log (JSONL), so memory survives restarts.
- **Multi-bot**: one plugin instance runs any number of bots, each with its own long
  connection and optional `agentPreset` / group switch / greeting overrides.
- **Group @-mentions**: toggleable; the leading `@bot` prefix is stripped before prompting.
- **Streaming replies** following WeCom's cumulative protocol: one stream message per
  incoming message starts with a status placeholder, replaced by real text as it arrives,
  settled with the full text at `finish`; UTF-8-safe
  truncation/chunking under the 20480-byte frame cap.
- **Per-session message queue**: one turn in flight at a time, a FIFO wait list capped at
  5 messages. Status placeholders (`AI处理中` running / `等待处理` queued) live on the
  same stream message as the eventual reply; only a full queue sends a standalone
  `系统繁忙,请稍后再试` notice.
- **Multimodal replies**: local image/file markdown links in the final reply are uploaded
  and sent as real WeCom `image`/`file`/`video`/`voice` messages (up to 5 per reply);
  `wecom_send_media` still works for explicit sends. Limits: image 10MB, video 10MB,
  voice 2MB, file 20MB.
- **Three configuration paths**: the `wecom_bot_config` agent tool, the Plugins
  configuration page (Web GUI), or the profile YAML.
- **Per-bot name prefix**: injected text carries `消息来自{name}机器人: ` so the agent knows
  which bot it is speaking as.

## 📦 Install

Let your DSH agent do it (recommended) — say:

> 请帮我安装 dsh-wecom-bot 插件：https://github.com/fackee/dsh-wecom-bot

Or install from the Plugins page with the Git spec:

```
git+https://github.com/fackee/dsh-wecom-bot
```

Or clone and add the directory as a local plugin:

```bash
git clone https://github.com/fackee/dsh-wecom-bot
```

> Dependencies (`@wecom/aibot-node-sdk`, `@deepseek-ai/schemastery`) install automatically.

## 🚀 Quick start

1. Create an **API-mode** WeCom intelligent bot with **long connection** delivery in the
   WeCom admin console; note its **BotID** and **Secret**.
2. Configure credentials with any of: the agent tool, the Plugins page, or the profile
   YAML `bots` list.
3. Talk to the bot in WeCom; every user gets their own persistent DSH session.

## ⚙️ Configuration

| Field | Default | Meaning |
| --- | --- | --- |
| `botId` / `secret` | `''` | Single-bot credentials (env: `WECOM_BOT_ID` / `WECOM_BOT_SECRET`) |
| `bots` | `[]` | Multi-bot list (`botId`/`secret` required; optional `name`, `agentPreset`, `allowGroups`, `greeting`) |
| `agentPreset` | `standard` | Agent preset for bot sessions |
| `workspaceDir` | Host default | Session working directory; when changed, all bot sessions follow it on their next message (created on demand) |
| `approvalPolicy` | `never` | Unattended: approval-requiring actions are auto-rejected; `ask` routes to the GUI |
| `streamReply` | `true` | Stream replies |
| `allowGroups` | `false` | Answer group @-mentions (per-bot override supported) |
| `greeting` | `''` | First-entry welcome text |
| `turnTimeoutMs` | `600000` | Turn wait limit |

> ⚠️ Secrets are stored in plain text in the local profile configuration — keep them private.

## 🧠 Session and memory

1. An incoming `aibot_msg_callback` resolves a durable session: `wecom-<botId>-u-<userid>`
   for 1:1, `wecom-<botId>-g-<chatid>` for groups.
2. Missing session → created with the configured `agentPreset`; persisted but not live →
   resumed; live → reused. Consecutive messages for the same session wait in a local
   FIFO queue (up to 5 waiters) and are processed one turn at a time.
3. Messages are injected with `agent.followup()`; the final text is returned when the turn
   settles (subagents included), streamed as it arrives.
4. Context pressure is handled by DSH compaction.

## 🗂 Layout

```
index.js            Host plugin: long connection, per-user sessions, streaming, config tool
client.js           Web client half: Plugins configuration page (plugins.row.config slot)
cordis.patch.yml    Bundle patch: inserts the wecom-bot-bridge row on install
locale/             Display metadata (zh/en)
icon.svg            Plugin icon
docs/DETAIL.md      Detailed usage guide
```

## ⚠️ Limitations

- Incoming media is supported: images/files/videos are downloaded, decrypted and stored as DSH attachments for the model; voice is transcribed. Outbound media: local image/file links in the reply text are auto-converted to real WeCom media messages (max 5), and `wecom_send_media` sends explicitly (image 10MB / video 10MB / voice 2MB / file 20MB).
- WeCom does not expose a native “reply quoting” API for intelligent bots; the plugin
  replies as plain messages and ignores incoming quote content.
- Group messages require `allowGroups: true` and an @-mention (WeCom-side behavior).
- The Plugins configuration page works in the Web GUI; DSH Desktop does not load
  third-party bundle browser modules yet, so on Desktop use the `wecom_bot_config` tool or
  the YAML config.

## 📄 License

MIT © fackee
