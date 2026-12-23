# 企业微信机器人桥（WeCom bot bridge）

把企业微信「智能机器人」（API 模式 · 长连接）接入 DSH：机器人收到用户消息后，
按**用户维度**触发当前 DSH agent，并保持该用户与机器人的长久会话记忆。
支持**单机器人**与**多机器人**两种配置形态，提供**会话内工具、Plugins 页面、YAML** 三种配置方式。

参考文档：[通过长连接配置智能机器人（企业微信帮助中心）](https://open.work.weixin.qq.com/help2/pc/cat?doc_id=21661)。
协议基于官方 `@wecom/aibot-node-sdk`：`wss://openws.work.weixin.qq.com` 长连接，
`aibot_subscribe` 凭证订阅（BotID + Secret）+ 30 秒心跳 + 断线指数退避重连。

## 企微后台准备

企业微信管理后台 → 协作/智能工作台 → 智能机器人 → 创建机器人 → 选择 **API 模式** →
接收消息方式选择 **长连接** → 记录 **BotID** 与 **Secret**。

## 配置方式（三选一）

### 方式一：在会话里直接对话配置（推荐，Desktop 可用）

插件注册了 `wecom_bot_config` 工具，任何 DSH 会话（包括桌面版）里直接对 agent 说：

- 「列出企微机器人配置」
- 「给机器人 `aibXhyjz…` 设置 Secret，值是 `xxxx`」
- 「添加企微机器人：BotID `aibYyy…`，Secret `yyy`，preset 用 standard，欢迎语‘你好’」
- 「删除机器人 `aibZzz…`」

agent 会调用工具完成原子写入（ConfigEditor 校验），插件自动重启并重连。`list` 输出中 Secret 打码显示（前 4 字符+长度）。

### 方式二：Plugins 配置页（Web GUI）

Web GUI 的 **Plugins → 企业微信机器人桥** 行上点「配置」，出现按 BotID 逐行填 Secret 的表单界面（增删机器人、校验重复、保存即重连）。
⚠️ Desktop 桌面版当前未装载第三方插件的浏览器模块，此界面在 Web 页面可用、桌面版暂不可见（已在排查）。

### 方式三：直接编辑 profile YAML

`~/.dsh/profiles/desktop/cordis.patch.yml` 中该插件的 `bots` 列表（见下节格式）。编辑保存后重启 Desktop 生效。

## 单机器人 vs 多机器人

- **单机器人**：填顶层 `botId` + `secret`，所有机器人会话使用全局
  `agentPreset` / `allowGroups` / `greeting`。
- **多机器人**：在 GUI 配置页添加多个条目（等价于配置 `bots` 列表；列表非空时
  忽略顶层 `botId`/`secret` 与环境变量）。每个条目是一条**独立长连接**，可单独覆盖：

  ```yaml
  bots:
    - botId: bot-aaa
      name: 工作室管理          # 可选：机器人显示名称
      secret: sss-aaa
      agentPreset: standard      # 留空用全局 agentPreset
      allowGroups: false         # 留空用全局 allowGroups
      greeting: 你好，我是运维助手  # 留空不发欢迎语
    - botId: bot-bbb
      secret: sss-bbb
      name: 学情反馈
      agentPreset: review
  ```

  不同机器人的会话天然隔离：会话 id 携带 botId 前缀
  （`wecom-bot-aaa-u-zhangsan` 与 `wecom-bot-bbb-u-zhangsan` 是两个互不相关的
  会话记忆）。`botId` 重复的条目会在保存前被 UI 拦截，运行时也会跳过并告警。
- **共享字段**（`workspaceDir` / `approvalPolicy` / `streamReply` /
  `turnTimeoutMs` 等）对所有机器人生效。

## 机器人名称与消息前缀

每个机器人条目可配置 `name`（显示名称，也可用 `wecom_bot_config` 的
`set_name` / `add` 设置）。用户消息注入 agent 会话前统一加前缀：

```text
消息来自{name}机器人: <用户原文>
```

未配置 `name` 时回退使用 BotID；两条都缺失时原文透传。这样 agent 能识别
消息来自哪个机器人、按对应角色响应。会话创建/恢复时会自动把会话挂到
`workspaceDir` 所属的工作区分组（幂等；等价于 GUI 建会话时的
`workspace.attachSession`），机器人会话不再落入「未分组」。

## 配置界面（Plugins 配置页）

行配置页里的自定义界面基于 DSH `plugins.row.config` 槽位实现：

- 列出已配置机器人，逐行编辑 **BotID → Secret**（掩码显示、可切换明文）、
  preset 覆盖、群聊开关、欢迎语；
- **＋ 添加机器人** / 删除行；**保存并重连** 把整份 `bots` 列表原子写入插件配置
  （经 ConfigEditor 校验），插件随即自动重启并按新列表重连；
- 保存前的本地校验：每行必须有 BotID 与 Secret，且 BotID 不重复。

## 会话与记忆机制

1. 插件在 Host 进程内为**每个机器人**保持一条企微长连接（出站 WebSocket，
   **无需公网 IP / 回调 URL**）。
2. 收到 `aibot_msg_callback` 后按发送者定位持久会话：
   - 单聊：`wecom-<botId>-u-<userid>`
   - 群聊（需 `allowGroups: true`）：`wecom-<botId>-g-<chatid>`
3. 会话不存在 → 以对应 `agentPreset` 组合创建（工作目录 `workspaceDir`）；
   已持久化但未存活 → 自动恢复；已存活 → 复用。同一会话的连续消息进入本地
   FIFO 队列串行处理（见下节「消息队列与状态提示」）。
4. 消息经 `agent.followup()` 注入，回合结束（含子代理收敛）后回传最终文本；
   `streamReply: true` 时按文本增量流式推送。
5. 每个用户的完整历史由 DSH 会话日志持久化（JSONL），跨重启保留——即
   「某个用户与机器人的长久会话记忆」；上下文压力由压缩服务自动处理。

## 会话标题

新建会话时写入标题（经 `sessionTitle.rename`，source=`user`，会锁住 DSH 的
首条消息 LLM 自动起名）：

| 会话类型 | 标题格式 | 举例 |
| --- | --- | --- |
| 单聊 | `企微单聊-<机器人名称>-<userid>` | `企微单聊-教务机器人-wojIo…` |
| 群聊 | `企微群聊-<机器人名称>-<chatid>` | `企微群聊-教务机器人-group1` |

- `<机器人名称>` 取 `bots[].name`，未配置时回退用 botId。
- 企微回调只提供 userid / chatid，没有姓名 / 群名，末尾这两个标识即用户/群标识。
- 老会话若仍是旧版默认标题 `企微 <userid>`，下一条消息到来时自动迁移为新格式；
  用户手动改过的标题不会被动。

## 消息队列与状态提示

每个会话（同一机器人 + 同一用户/群，按 session id 隔离）有一个**本地内存队列**：

1. 用户消息**先入列**：会话空闲 → 立即出列执行；已有回合在执行 → 排队等待
   （严格 FIFO 顺序，不会并发交错）。
2. 队列最多容纳 **5 条等待消息**（另有 1 条正在执行）。队列满时新消息不再入列。
3. 收到消息即回一条**前置状态消息**（独立的一次性消息，不占用正式回复的流）：

   | 状态 | 前置消息 |
   | --- | --- |
   | 立即出列执行 | `AI处理中` |
   | 已排队等待 | `等待处理` |
   | 队列已满（丢弃） | `系统繁忙,请稍后再试` |

   排队的消息被出列、真正开始执行时会再收到一条 `AI处理中`，随后是正常的
   流式回复（`AI思考中……` 占位 → 累积全文 → finish 帧落定）。
4. 队列是内存态：插件重载 / 进程重启会丢弃尚未执行的排队消息（DSH 会话历史
   不受影响）。正在执行的消息超过 `turnTimeoutMs` 时按原逻辑提示超时并让出
   位置，后续排队消息继续出列。
5. `msgid` 重推去重在入列前生效：重复回调不会占用队列名额。
6. 排队期间企微媒体下载链接（约 5 分钟有效）可能过期：该消息轮到时会按原有
   容错以下载失败注记进入提示词，不影响回合继续。

## 工作区与老会话

`workspaceDir` 是权威配置：**变更后所有机器人会话（含老会话）在下一条消息时自动
对齐到新工作区**——目录不存在会先自动创建；旧目录是否还在都无所谓。已对齐的会话
不做任何写入。老版本中"换工作区后旧会话报 directory does not exist"的问题已由该
机制解决。

## 支持的消息

文本、语音（已转文本）、图文混排中的文本段会作为 prompt 注入；
图片 / 文件 / 视频暂不支持，会回复提示。同一 `msgid` 的重推会被去重；
同一用户的连续消息串行处理，避免回合交错。

## 配置项

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `botId` / `secret` | `''` | 单机器人模式凭证；留空回退 `WECOM_BOT_ID` / `WECOM_BOT_SECRET` |
| `bots` | `[]` | 多机器人列表，每项 `botId`/`secret` 必填，可覆盖 preset/群聊/欢迎语 |
| `agentPreset` | `standard` | 机器人会话使用的 agent preset 组合（可被条目覆盖） |
| `workspaceDir` | Host 默认 | 会话工作目录（绝对路径），全部机器人共享 |
| `approvalPolicy` | `never` | `never`：无人值守，需审批操作自动拒绝；`ask`：转 GUI 应答 |
| `streamReply` | `true` | 流式回传助手文本增量 |
| `allowGroups` | `false` | 是否响应群聊消息（可被条目覆盖） |
| `greeting` | `''` | 用户首次进入会话的欢迎语（可被条目覆盖） |
| `turnTimeoutMs` | `600000` | 单回合等待上限，超时提示稍后再试 |

## 群聊

- 机器人需要 `allowGroups: true`（可全局或按机器人）才会响应群消息；
  `@机器人 内容` 中的 `@机器人名` 前缀会被剥离后再注入。
- **消息引用不做处理**：入站 `quote` 内容与回复引用块均已移除（企业侧自行处理
  引用展示）；机器人只按收到的文本触发回合、按普通消息回复。

## 流式与占位

- 回复开始时立即显示 **AI思考中……** 占位帧；模型产出首个文本后立即被替换为
  “打字机”式累积全文；回合结束时以权威全文落定。
- 前置状态消息（`AI处理中` / `等待处理` / `系统繁忙,请稍后再试`）是独立的一次性
  流消息（`finish=true`），与正式回复的流式占位互不干扰。
- 企微 stream 协议为**累积全文**语义（每帧 content = 截止当前的完整文本），
  单帧上限 20480 字节（按 UTF-8 字节安全截断/分段，不劈多字节字符）。

## 限制

- **媒体接收已支持**（v1.4.0）：图片（PNG/JPEG/GIF/WebP，magic bytes 嗅探）、文件、视频
  自动下载解密并存为 DSH 附件（图片以图像块注入模型，文件/视频以文件块注入，agent 可读取）；
  语音按转文本处理。下载或保存失败时以「[图片1 …]」注记出现在提示词里，不影响回合。
- **媒体回发**（v1.5.0）：agent 可通过 `wecom_send_media` 工具把工作区里的文件/图片/
  视频/语音发回企微对话（上传走官方三步分片通道，单文件 ≤50MB；图片按内容识别格式）。
  默认发给最近一次消息来源，可用 `chatid` 指定目标。
- 机器人会话默认不弹审批（`approvalPolicy: never`）；需要人工审批时改为 `ask`，
  审批会出现在 Web GUI 对应会话中。
- 流式回复遵循企微协议的**累积全文**语义：每一帧 content 都是截止当前的完整
  文本（客户端相邻帧 diff 出打字机效果），finish 帧即最终落定消息。单帧上限
  20480 字节（按 UTF-8 字节安全截断/分段，不截断多字节字符）；超过单帧上限的
  长回复自动分段为多条流消息。
- 环境变量兜底只在单机器人模式生效；多机器人模式每个条目必须自带 `secret`。
