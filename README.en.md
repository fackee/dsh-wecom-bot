# dsh-wecom-bot

[![dsh-plugin](https://img.shields.io/badge/topic-dsh--plugin-blue)](https://github.com/topics/dsh-plugin)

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
- **Streaming replies** following WeCom's cumulative protocol: an `AI思考中……` placeholder,
  replaced by real text as it arrives, settled with the full text at `finish`; UTF-8-safe
  truncation/chunking under the 20480-byte frame cap.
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

Or clone and add the directory as a local plugin.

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
| `workspaceDir` | Host default | Session working directory |
| `approvalPolicy` | `never` | Unattended: approval-requiring actions are auto-rejected; `ask` routes to the GUI |
| `streamReply` | `true` | Stream replies |
| `allowGroups` | `false` | Answer group @-mentions (per-bot override supported) |
| `greeting` | `''` | First-entry welcome text |
| `turnTimeoutMs` | `600000` | Turn wait limit |

> ⚠️ Secrets are stored in plain text in the local profile configuration — keep them private.

## ⚠️ Limitations

- Media messages (image/file/video) are not supported yet.
- WeCom does not expose a native “reply quoting” API for intelligent bots.
- The Plugins configuration page works in the Web GUI; DSH Desktop does not load
  third-party bundle browser modules yet, so on Desktop use the `wecom_bot_config` tool or
  the YAML config.

## 📄 License

MIT © fackee
