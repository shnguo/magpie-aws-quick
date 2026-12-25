[English](README.md) | [中文](README.zh-CN.md)

# magpie-aws-quick —— 在 magpie 里用你自己的 Amazon Quick（AWS Quick）账号

把**你自己**的 Amazon Quick 登录态（浏览器 OAuth 或桌面端）接成 [magpie](https://github.com/yetone/magpie) 的一个 provider（`aws-quick`），
这样经 magpie 路由的 Claude Code、Codex、Gemini CLI、OpenCode 等 Agent 都能用上 Quick 背后的模型
（以 `magpie models | grep aws-quick` 列出的为准）。

> **推荐客户端：Claude Code 或 pi（pi-agent）。** 插件主要针对这两个客户端开发。在 Claude Code 里，
> 工具调用、跨轮复用 Quick 会话、中断和大文件写入都做过端到端测试；pi 发的会话亲和头会用来持续复用同一个
> Quick 会话。其他客户端也能用，只是测得少一些。

> **想直接用 Quick 原生桌面端？** 推荐 [aws-quick-manager](https://github.com/httpdone/aws-quick-manager)：
> 在官方 Quick 客户端里一键切换账号，通过 Quick 的云端接口在账号之间转移会话，不需要反向代理。

> ⚠️ 仅供个人使用自己的账号。这是驱动 Amazon Quick 桌面客户端的内部双向 WebSocket 协议
> （非公开 API），很可能违反 AWS 服务条款，账号存在被限制/封禁的风险，后果自负。

## 工作方式

magpie 有真正的插件机制：它在 Bun 里加载 **OpenCode provider 插件**。本项目就是这样一个插件：

```
Agent ──(Anthropic / Responses / Chat / Gemini)──▶ magpie 网关 127.0.0.1:3425
      ──(OpenAI Chat Completions)──▶ 本插件的 fetch ──▶ wss://<qbs-cell>/streaming/quickwork-chat-bidirectional-stream
```

关键点：**不需要抓包、不需要代理、不需要改 app**。Amazon Quick 桌面端本身就内置一个
Python 后端（`quickwork-agent`，打包在 `resources/agent.zip` 里），以 `--outpost-only`
模式独立运行后会在 `127.0.0.1:<port>` 暴露 `/health`、`/auth/status`、`/auth/sncs-session`、
`/local/outpost-id` 等本地接口，并能读到桌面端保存在系统凭据存储里的登录态。

插件做的事：

1. **找到并启动 outpost**：优先用 app 已解压到 userData 的 `quickwork-agent`；找不到就把
   `resources/agent.zip` 解压到临时目录再跑。用**我们自己生成的 instance token** 通过
   stdin 交给子进程（与 Electron 主进程 `AgentBridge` 的契约一致），等 `/health` 就绪。
2. **取会话**：`GET /auth/sncs-session` 拿到 `{id_token, ws_host, actor_arn, …}`，
   `GET /local/outpost-id` 拿到设备 id；按 `usable_until` 缓存，临期自动重取。
3. **连聊天 WS**：`wss://<ws_host>/streaming/quickwork-chat-bidirectional-stream`
   （query: `surfaceType`/`token`/`outpostId`/`workingSessionId`/`channel`），
   发 `session_connect`（等 `session_established`/`connected` 应答），再发 `user_message`。
   上行是 `{"eventType":"rawInputEvent","payload":{"payload":base64(inner JSON)}}` 的
   二进制帧；下行是 AWS event-stream 帧（`:event-type=rawOutputEvent`，body 里同样是
   base64 包的 inner JSON）。每 25s 发 `ping`。
4. **协议翻译**：OpenAI 的 `messages` 渲染成 Quick 的 `text`（见下）——
   例外是 system prompt，它走独立的 `user_message.custom_prompt` 字段
   （已实测生效）；下行的 `text_delta`/`thinking_delta`/`turn_usage`/
   `message_complete` 转成 OpenAI 的 `content`/`reasoning_content`/`usage`。
   一个 user turn 以 `message_complete`（`continuation_expected !== true`）
   结束——与桌面渲染端判定一致。
5. **会话复用（默认开启）**：三级续接判定——见下文
   [会话复用](#会话复用thread-reuse)。

设备 ID：官方桌面端连接时总会把 profile 里的 `device_id` 作为 `outpostId` 发出去，所以直连会话也发一个按账号固定的 ID，不再发空值。
凭据管理器登录直接用桌面端 profile 里的 `device_id`（只读）；OAuth 账号在登录时生成一个 UUID，存在账号记录里，刷新令牌和重新登录都保持不变。
大图上传投递时也用同一个 ID。不同账号不共用 ID，同一账号的 ID 不会更换。设 `stableDeviceId: false` 可退回空值。
本地 outpost 模式使用 Quick 自带 agent 报告的 ID；agent 会继承环境变量 `QUICKWORK_BASE` / `QUICKWORK_ROOT`。

### 会话复用（thread reuse）

Quick 在服务端按 `thread_id` 保存会话历史，而 OpenAI 客户端每次请求都重发
完整 transcript。本插件用三级续接判定，越精确的优先级越高：

- **增量哈希链** —— 每个请求对规范化后的消息列表计算 `h[k] = H(scope,
  m1…mk)`。命中即表示客户端是在"我们已经回答过的会话"上追加了新消息，
  于是只把新增的尾部（user turn / tool result）发给上游；更早的历史由
  Quick 服务端保存，prompt cache 也保持命中。
- **模糊锚点** —— 客户端扩展压缩/改写旧消息时（compaction、历史手术），
  严格哈希链会断。此时按位置无关的锚点匹配：我们上一条回复的回显，加上
  它之前的三条消息的内容哈希。修剪造成的位置漂移不影响判定；尾部被
  改写过则仍正确地新建 thread。
- **网关会话键**。历史压缩后，如果前两种内容匹配都未命中，插件和独立代理可以用会话 ID 续接。
  每次请求都带上 **X-Magpie-Session**，同一对话沿用同一个 ID，不同对话使用不同 ID。
  如果该请求头为空或缺失，两个入口都会依次检查 session_id、X-Session-ID、X-Session-Affinity、
  X-Client-Request-ID、X-Thread-ID、X-Conversation-ID，使用第一个非空值。
  工具结果必须匹配该会话发出的调用 ID。普通文本追问需要用上一条助手回复唯一识别原会话。
  通过代码给请求处理函数或 HTTP 代理传入 sessionKey 时，处理规则与请求头一致。
  会话 ID 会去掉首尾空白，纯空白值会被忽略，超过 128 个字符时使用完整 ID 的哈希值。

- **切换账号** —— 无论是否启用工具结果附件，插件和独立代理都会在每轮发送前核对
  当前登录的 Quick 账号，按账号隔离连接和缓存的会话 ID。若 Quick 确认是同一用户，刷新令牌后
  仍可沿用原会话。若 Quick 未提供用户标识，令牌变化后会新建连接和会话。
  核对登录状态失败时，插件和代理会停止请求。如果在同一聊天中切换账号，客户端仍可能
  随本轮请求把之前的消息发给新账号。

- **scope 隔离** —— 哈希链按 `H(账号, agent_mode, system prompt)` 命名空间
  隔离：换账号、换模型或改 system prompt，都会透明地新建 thread，而不是续接到
  一个不匹配的旧会话。调整思考强度、工具描述或当轮工具选择时沿用原 thread。
  Claude Code 通过 ToolSearch 等方式新增工具时，插件按需补发定义。移除已声明的
  工具或更改其参数结构时新建 thread。指定工具只限制当轮，其他工具的发送进度会保留。
- **Claude Code 输入建议**使用独立的 Quick 会话，并在请求大小允许的范围内重放近期对话。
  即使建议仍在生成，用户的下一条消息也能续接原会话。如果 Quick 的内容检查拒绝了建议，
  插件会返回空建议。通过 AWS Quick 直连路由时，原账号仍可处理下一条用户消息。
- **中断后的续接** —— Quick 开始生成后，本轮内容可能已进入服务端历史。如果这时出错，
  插件会移除该 thread 的续接缓存。客户端重试时，插件按客户端已有的对话重建 thread。
- **编辑与分叉** —— 严格匹配会保留用户消息和工具结果中的空白字符。
  压缩改写了较早的文本时，仍可通过上述兜底规则续接。替换历史图片，或两个分支
  命中相同的锚点时，会新建 thread 并重发当前请求携带的历史，优先为本轮图片预留空间。
- **有界内存** —— 条目空闲 24 小时过期（agent 会话的轮次间隔远超半小时），
  LRU 上限 200 个 thread。缓存持久化到 `thread-sessions.json`（只存哈希 +
  thread id、待回复的调用 id、参数结构哈希和工具定义的发送进度），插件重载后仍可续接。
  如果 Quick 在生成前明确报告 thread 不存在或已过期，插件会新建 thread 并重试一次。

#### 带时间戳的请求如何复用会话

将智能体指令和权限规则保留在 **system** 或 **developer** 消息中。
插件会精确匹配这些消息合并后的文本，包括空格和换行。
如果每轮都在这里更新时间戳，即使网关会话 ID 相同，也无法复用上一轮的 Quick 会话。

把每轮可能变化的信息（如当前时间）写进**本轮新增的用户消息**。
首次请求只发送示例中的前两条消息。追问时保留这两条消息的原文，依次追加助手的实际回复和新的问题。

    {
      "model": "smart",
      "messages": [
        {"role": "system", "content": "用整分钟表示运行时长。"},
        {"role": "user", "content": "任务于 09:00 UTC 启动。现在是 09:12 UTC，已经运行了多久？"},
        {"role": "assistant", "content": "12 分钟。"},
        {"role": "user", "content": "现在是 09:17 UTC，已经运行了多久？"}
      ]
    }

### 模型：agent_mode，不是模型 id

Quick 的 `user_message` 用 `agent_mode` 选择档位，服务端再路由到具体模型
（`turn_usage` 里有 `resolved_model_id`/`served_model_id`）：

| magpie 模型 id | agent_mode | 实测 resolved_model_id（示例） |
|---|---|---|
| `fast` | fast | `us.anthropic.claude-haiku-5-5` |
| `balanced` | balanced | （随服务端路由） |
| `smart` | smart | `us.anthropic.claude-opus-5-5` |
| `advanced` | advanced，Quick 确认当前账号没有 Advanced 权限时使用 smart | （随服务端路由） |

适配器按账号查询 Advanced 权限，五分钟后重新查询已确认的结果。使用 Smart 时，流式和非流式响应的模型字段都返回 smart。未取得明确的权限结果时，先尝试 Advanced。

`X-Magpie-Effort` 头、body 的 `reasoning_effort` 或 `thinking_effort` 映射到
`thinking_effort`：`off/low/medium/high/max`。三者按此顺序检查，取第一个能识别的值，
所以无法识别的头会回退到 body。Quick 没有高于 `max` 的档位，`xhigh` 和 `ultra` 都发送 `max`。

## 安装

### 1. 前提

- **magpie**（OpenCode 插件宿主）。
- **两种登录方式任选其一**（`magpie login` 时选择）：
  - **账号登录（浏览器 OAuth）**——不需要桌面端。插件在你浏览器里重放桌面端
    自己的 OIDC+PKCE 登录流程，拿到 token 后直接连云端聊天。没装桌面端、
    没有管理员权限的机器也能用。
  - **本地凭据**——**Amazon Quick 桌面版**已安装并**登录**（Windows 默认装在
    `%LOCALAPPDATA%\Programs\quickwork\`，即 `C:\Users\<用户名>\AppData\Local\Programs\quickwork\`；
    macOS 为 `/Applications/Amazon Quick.app`）。Windows 上插件直接从
    Credential Manager 读取应用保存的会话——**不需要 agent.exe、不需要
    outpost**；token 过期走 OIDC 自动续期并写回，桌面端不受影响。其他平台
    （或读取失败时）回退到拉起内置 `quickwork-agent --outpost-only`，复用
    应用登录态——**不需要**桌面端保持运行，登录态存在系统凭据存储里。
- **Node ≥ 22**：只在跑测试时需要；插件本身是纯 ESM、无第三方依赖。

### 2. 安装本仓库的版本

```bash
magpie plugin add github:shnguo/magpie-aws-quick
magpie login aws-quick              # 按提示选择登录方式
```

如果已将本仓库克隆到本地，也可以指定本地目录安装。npm 上的
**magpie-aws-quick** 安装的是 [httpdone 发布的上游版本](https://github.com/httpdone/magpie-aws-quick)。

**替代方案：独立 OpenAI 兼容代理**——`node bin/serve.mjs` 把同一个适配层
以 OpenAI Chat Completions 形式挂在 `127.0.0.1:$PORT/v1`（默认 3426），
供不走 magpie 的客户端使用，或通过
`magpie provider add --base-url http://127.0.0.1:3426/v1` 把 Quick 作为
自定义 provider 接入。参数见文件头（建议设置 `PROXY_TOKEN` 鉴权）。

**两种登录方式**

- **账号登录（浏览器 OAuth）**：打开 `quick.aws.com/sn` 登录页，插件在本地
  回调端口接住授权码，自行完成动态客户端注册 + code 换 token + user-info，
  然后把 `{jwt, ws_host, refresh_token, …}` 存到
  `%APPDATA%\magpie-aws-quick\oauth-sessions.json`（Windows）/
  `~/.config/magpie-aws-quick/`（Linux）/
  `~/Library/Application Support/magpie-aws-quick/`（macOS），权限 `0600`。
  约 1 小时有效的 id_token 过期时用存的 refresh_token 自动续期（轮换后的
  refresh_token 也会写回文件）。请求时**不再拉起 outpost**，WS 直连租户的
  `ws_host`。
- **复制登录地址（不自动打开浏览器）**：同样的浏览器 OAuth 流程，但 magpie
  不会打开任何东西——把链接复制到你用来登录 Amazon 的浏览器里打开，登录完
  把地址栏里的完整地址粘贴到 magpie 显示的输入框。如果那个浏览器在别的
  电脑上，访问不到 `127.0.0.1` 回调：第一次粘贴会记下账号信息并提示再来
  一次，第二次粘贴即可完成（保存 15 分钟内有效）。
- **本地凭据**：Windows 上直接读 Credential Manager 里的会话直连聊天
  （OIDC 自动续期 + 写回，桌面端 token 保持有效）；其他平台或读取失败时
  回退到拉起内置 outpost 并调用 `/auth/sncs-session` 校验；未登录会明确
  报错提示先去登录。

### 账号卡片上的用量

账号卡片和 Usage 页显示当月已用和可用的 Agent 小时数、套餐及试用到期时间。
Quick 提供会话计数时，卡片还会显示滚动五小时窗口已用的分钟数和额度。
对应月度配额的重置时间优先采用 Quick 返回的时间。额外的用量查询失败时，
卡片仍显示套餐额度，并按下月初估算月度重置时间。

### 选项

**每次保存都会覆盖之前的全部插件选项。** 先用插件名 **magpie-aws-quick**
查看当前设置。登录时使用的名称是 **aws-quick**。

    magpie plugin options magpie-aws-quick

请在 Magpie 输出的 JSON 中修改设置。如果尚未设置任何选项，就从空对象开始。
把所有仍需使用的选项保留在同一个对象中。例如，漏掉 **claudeChatAgentIds**
就会删除已保存的智能体映射。

假设目前只设置了 **showQuickTools**，值为 **false**。以下命令适用于 Bash 和 zsh。
第一条命令保留该设置，并将流式响应的保活间隔设为 10 秒。第二条命令用于核对保存结果。

    magpie plugin options magpie-aws-quick '{"showQuickTools":false,"sseKeepaliveMs":10000}'
    magpie plugin options magpie-aws-quick

保存后，Magpie 会自动重启插件宿主进程。如需**清空所有已保存的选项**并恢复默认值，请运行
<code>magpie plugin options magpie-aws-quick off</code>。

**PowerShell 用户请注意。** 使用 Windows PowerShell 5.1、PowerShell 7.0–7.2
或 Legacy 模式时，可能需要[转义 JSON 中的双引号](https://learn.microsoft.com/zh-cn/powershell/module/microsoft.powershell.core/about/about_parsing?view=powershell-7.5#passing-arguments-that-contain-quote-characters)。
在 PowerShell 7.3 及以上版本中，使用 Windows 或 Standard 模式直接调用 magpie.exe
时会保留这些双引号。

- 在 **claudeChatAgentIds** 中，把各 Quick 用户的 actor ARN 映射到该用户已发布的智能体 ID。Claude Code 和 Claude Desktop 会话使用对应智能体，每个智能体使用独立的 Quick 会话。其他客户端、未配置的账号和权限审查继续使用提供方默认设置。
- **webSearch** 控制 Quick 内置的联网搜索。默认情况下，只要客户端提供了工具，适配器就会关闭内置搜索。在现有选项中加入 **"webSearch": true** 后，客户端提供 Read 等可选工具时，是否联网搜索由 Quick 自身的设置决定。设为 **false** 可始终关闭内置搜索。独立代理支持 **QUICK_WEB_SEARCH=1** 和 **QUICK_WEB_SEARCH=0**。
  WebSearch、web_search 等客户端搜索工具优先。即使启用了此选项，强制调用工具、明确禁用工具、权限审核和后台输入建议也会关闭内置搜索。
- **sseKeepaliveMs** 设置流式响应静默多久后发送一条 SSE 注释，默认 15,000 毫秒。设为 0 可关闭。独立代理通过 **QUICK_SSE_KEEPALIVE_MS** 接受同一设置。
- **attachOversizedResultsOnReuse** 默认关闭。将它设为 JSON 布尔值 **true** 后，复用线程时原本会被截短的客户端工具结果将通过文本附件发送。独立代理可设置 **QUICK_ATTACH_OVERSIZED_RESULTS_ON_REUSE=1**。
  适配器会把这些结果的完整内容和对应的调用参数上传到当前线程的 Quick 云端工作区。能放进消息的结果仍随消息发送。上传被拦截或失败时，适配器会返回错误，暂停发送本轮消息。新建线程的处理方式保持不变。
- **rejectOversizedImages** 默认关闭。如需让客户端缩图后重试，请在现有插件选项中加入 **"rejectOversizedImages": true**。独立代理可设置 **QUICK_REJECT_OVERSIZED_IMAGES=1**。
  适配器在上传任何附件或发送聊天消息之前检查本轮图片，包括工具结果中的图片。能直接内联的图片不占上传额度。
  - 按解码后的字节计算，单张超过 **10 MiB** 或本轮上传合计超过 **20 MiB** 时，返回 HTTP 413 和 **image_too_large**。请缩小图片或分批发送。
  - 本轮需要上传的图片超过 **4 张** 时，返回 HTTP 400 和 **too_many_images**。请分批发送。
  - 网关可能改写错误码，也可能将原图转发给已配置的备用服务商。启用前请检查网关的回退设置。错误消息中也包含原因和具体限制。
- `headerWaitMs`（默认 `10000`）：流式请求在 Quick 给出首个输出**或**超过
  该时长后返回响应头——Quick 跑自带工具时可能长时间静默，而网关对响应头
  的等待是有上限的。`0` 表示和以前一样等到首个输出。
- `idleTimeoutMs`（默认 `300000`）：一轮 Quick turn 超过该时长没有任何进展
  （keepalive 不算）就中止，报 503 `timeout`；同时给 Quick 发它自己的
  `stop_generation` 帧，避免服务端继续空跑。客户端中止请求或取消响应流也会停止当前轮次。`0` 关闭。
- `showQuickTools`（默认 `true`）：把 Quick 自带工具的 `tool_start` 以
  `[Quick: <名称>]` 推理行的形式透出，长时间 agentic 轮次不再看起来像卡死；
  `false` 隐藏。
- `stableDeviceId`（默认 `true`）：直连会话把按账号固定的设备 ID 作为
  `outpostId` 发送（见上文"设备 ID"）；`false` 改发空值。

## 常见问题

**已经能自动续期，为什么 Magpie 还会提示重新登录？**
浏览器登录的令牌有效期剩余两分钟或更短时，聊天和用量查询会按需续期。
同一登录的并发请求会共用续期结果。如果续期期间完成了新登录，插件会保留新登录。
如果 Quick 拒绝当前的刷新令牌，聊天会返回 HTTP 401，用量查询会将该账号标为登录失效。
在 Magpie 中重新登录受影响的账号即可。遇到临时服务错误时，插件会保留登录信息，方便稍后重试。

**登录第二个账号后，第一个账号失效了。**
多半是在同一个浏览器里先退出了第一个账号，再登录第二个。退出登录会吊销第一个账号的凭证，插件就无法再刷新它。
请换一个浏览器，或者用无痕窗口登录另一个账号，不要在浏览器里退出已经添加的账号。

## 已知限制

- **账号额度**。Quick 提示账号额度已用尽时，插件返回 HTTP 429。如果流式响应已经开始，
  插件会在当前响应流中发送错误。两种情况下，插件都会查询额度恢复时间。冷却期间，
  后续请求会定期复查会话和月度额度。确认额度恢复后，当前请求即可继续使用该账号。
  Quick 给出重置时间时，冷却响应会返回 Retry-After 秒数和重置时间戳，供 Magpie 安排重试。
- **工具调用是文本约定模拟**：Quick 的 agent 在服务端自带工具链（浏览器、本地文件、MCP 等），
  `tool_start`/`tool_result` 等事件由它自己执行、客户端只观测，`message_complete.tool_calls`
  恒为空。客户端传入的 OpenAI `tools` 通过提示词注入为 `<tool_call>{json}</tool_call>`
  文本约定，由插件解析成标准 `tool_calls` 返回；`tool` 角色的结果渲染为
  `[tool_result …]` 续接同一 thread。Quick 会把工具定义保存在 thread 历史中。
  将 **parallel_tool_calls** 设为 false 后，每轮最多向客户端返回一个工具调用。客户端回传结果后，Quick 可在下一轮请求其他调用。
  参数定义优先保留必填项和约束。剩余空间用于单位、含义等说明，每个字段最多 80 个 UTF-8 字节。后续轮次可在同一线程补发。
  适配器记录已发送的描述和参数结构。后续轮次有足够空间时，会把缺失的参数结构作为完整的
  JSON 值一次发出，即使它超过 8 KiB。在此之前，Quick 可以使用已收到的概要。强制调用会为必填参数预留空间。
  每轮补发的工具描述共用 8 KiB 的编码文本额度。被截短的描述从上次断点续发，改动后的描述从头替换。
  解除单轮工具限制后，其他工具沿用已发送的定义。若本轮缩短了工具描述、将参数结构改为概要，
  或省略了参数结构，Magpie 会在回复中注明各自的数量。显式要求 JSON 输出时，
  提示位于推理字段，便于直接解析正文。Markdown 行内代码和代码块中的调用示例
  会原样返回。响应正常结束时，即便工具调用的闭合标签被截断，适配器也能恢复参数完整且有效的 JSON 调用。
  当客户端明确声明参数为数值或布尔类型时，适配器会将引号内无前导零的安全非负整数、
  小写的“true”和“false”转换为相应类型。嵌套字段沿用同一规则，字符串类型的 ID 保持原样。
  仅当客户端声明的 apply_patch 工具接受字符串类型的 input 且没有其他必填项时，
  适配器才会把完整的纯文本补丁放进 input 字段。
  客户端声明的 WebSearch、web_search 等搜索函数在 Quick 侧使用独立名称。客户端收到原函数名后，可用返回的调用 ID 在同一线程回传结果。工具列表变更导致同一个名称改指另一个函数时，适配器会新建线程。
  指定必须调用工具的请求若以普通文本告终，适配器返回错误。若模型通过
  Quick 自己的原生工具通道调用了客户端声明的工具，插件会识别该调用并按
  普通 `tool_calls` 返回，并在 Quick 把它重写成文本之前中止本轮。
  Quick 自带工具的执行结果不会映射为 OpenAI `tool_calls`（那是它内部过程）。
- **内容检查**。若 Quick 明确拦截聊天请求，适配器返回 HTTP 400，错误类型为 content_filter。
  若流式响应已开始，则在流中返回错误，不发送成功结束标记。普通回复中引用的拦截提示仍按原文返回。
- **空回复**。普通请求若只收到推理、提示或空白，适配器返回 HTTP 502。流式响应已开始时，会在流中返回错误。Claude Code 的可选输入建议仍允许静默结束。
- **图片：小图内联，大图走云端上传**：能放进消息帧的内联图片（`data:` URL、
  Anthropic base64 块、工具结果里的图片）仍作为 `user_message.attachments`
  的 base64 发出；更大的图（每张最多 10 MiB、每轮最多 4 张、合计最多 20 MiB、仅限
  内联数据）会通过 Quick 自己的附件上传流程传到账号的云端会话工作区——
  和 Quick 应用里附加文件是同一个位置。远程 URL 和非图片文件
  （`file`/`input_file`）仍不支持。默认情况下，跳过图片或上传失败时，适配器会向模型提示图片缺失。
  启用 **rejectOversizedImages** 后，本轮图片超出本地上传限制时会向客户端返回错误。历史图片被跳过或上传失败时仍沿用原来的提示。
  云端上传在直连会话（OAuth / 凭据管理器登录）和本地 outpost 回退路径上
  都可用：outpost 的 `sncs-session` 同样提供上传所需的 `id_token` /
  `ws_host`（已实测）。
- **采样参数**：`temperature` 等不在协议内，传了也会被服务端忽略（`capabilities.temperature:false`）。
- **会话与账号绑定**。切回原账号时，若历史精确匹配，适配器会向原线程补发在其他账号上发生的文本对话。
  若期间出现工具调用或图片，则在新线程中重放，保留调用参数、结果和附件。
- **多窗口/并发**：同一 QuickSocket 上不同 thread 可并行 turn；同一 thread 的并发请求会被拒绝（`busy`）。
- **消息体积**：整个 `user_message` 帧服务端上限 64KB（`text` 与
  指令及附件共享）。适配器按序列化后的字节数为当前用户消息预留空间，再放入工具定义。
  空间不足时先缩短工具描述，再把较大的 schema 压缩为参数概要，保留嵌套字段、
  必填标记、枚举和校验约束。工具为可选时，超长输入仍为调用格式和工具名保留空间。
  必须调用工具时，同时保留完整的本轮问题和可用于调用的参数概要；两者无法同时容纳时，
  在发送该轮消息前返回 HTTP 413。复用线程时，适配器先为本轮问题和调用标识预留空间，再由本轮工具结果共享剩余空间。只要能放进帧中，单个结果可以超过 16 KiB。
  如果适配器截短了发给 Quick 的上下文，流式和非流式响应都会在推理字段中注明受影响的部分，包括系统指令、较早的对话、本轮用户输入或工具结果。
  切换账号或原线程失效时，适配器会为最近一批工具结果及各自的调用参数预留空间。遇到较长的追问，小结果仍可随消息发送。较大的结果需要附件时，适配器会把调用和结果一起上传至新线程的工作区，Quick 可以读取附件，无需再次调用客户端工具。较早的历史使用剩余空间。
  普通对话的系统指令与本轮消息编码后若能放进同一帧，就会完整发送。超限时在可用空间内保留指令的开头和结尾。
  Claude Code 的 Auto 权限审核要求策略和待审记录完整放进同一帧，超限时在请求
  Quick 前返回 HTTP 413。可使用 Claude Code 的 Manual 模式自行确认工具请求。
- **OAuth 登录仅限 consumer/social 通道**：重放的是桌面端 `quick.aws.com/sn`
  的 `social` provider 流程。走企业 IdP 的租户如果 issuer 不是 Amazon 社交 IdP
  可能无法完成——这种情况请改用本地凭据方式。OAuth 路径会发送固定的生成设备 ID，
  但不运行本地 agent，需要已连接设备的服务端能力（本机文件、应用）不适用于此路径。

## 安全与凭据

- instance token 是插件每次启动随机生成的，**只**通过 stdin 交给子进程，不落盘、不进日志。
- 本地凭据路径下 `id_token`/`ws_host`/`actor_arn` 等只在内存中流转；会话缓存
  只存哈希 + thread id（无消息内容），持久化到 `thread-sessions.json`，
  插件重载后仍可续接 thread。
- OAuth 路径会把 `{jwt, refresh_token, client_secret, …}` 存入
  `oauth-sessions.json`（0600）——这是 refresh token 轮换的必然要求，
  与 Quick 桌面端自身在系统凭据存储里保存登录态等价；请保护好自己的用户目录。
- Windows 本地登录根据 `~/.quickwork/profiles.json` 确定当前 Quick 配置，
  只按名称读取对应的会话及其分片，不列出凭据管理器中的其他条目。
  未标记当前配置时，若只有一份配置就使用它。无法唯一确定配置或读取不到
  会话时，登录会回退到桌面端自带的代理。续期时通过标准输入将新令牌交给
  PowerShell，写回原凭据及已有的 `session@` 副本。
- outpost 的 `/auth/*` 全部要求 `Authorization: Bearer <instance token>`；
  `/health` 是唯一公开端点。
- 插件不会修改 Amazon Quick 的任何文件；`agent.zip` 解压到系统临时目录
  （`<tmp>/magpie-aws-quick/agent/<size>-<mtime>/`），可用 `cacheDir` 选项改位置。

## 开发

本分支对上游功能的取舍及原因见[上游决策记录](https://github.com/shnguo/magpie-aws-quick/blob/main/docs/upstream-decisions.md)。

```bash
npm test          # node --test test/*.test.mjs（fake WS server，无需真账号）
node _research/smoke-plugin.mjs fast   # 真实冒烟（需要本机 Quick 已登录）
```

协议细节见 [PROTOCOL.zh-CN.md](PROTOCOL.zh-CN.md)。研究过程与抓包记录在 `_research/`（不随插件发布）。

## 许可

MIT。Amazon Quick 是 AWS 的产品，本插件与 Amazon/AWS 无隶属关系。

## 社区

有问题、bug 报告、建议，或想一起折腾？Issue 和 PR 非常欢迎——
**[linux.do](https://linux.do)** 是找我和这个插件社区的最佳入口。
