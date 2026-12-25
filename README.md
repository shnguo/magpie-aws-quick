[English](README.md) | [中文](README.zh-CN.md)

# magpie-aws-quick — Use your own Amazon Quick (AWS Quick) account in magpie

Turns **your own** Amazon Quick sign-in (browser OAuth or desktop login) into a [magpie](https://github.com/yetone/magpie)
provider (`aws-quick`), so agents routed through magpie — Claude Code, Codex,
Gemini CLI, OpenCode, etc. — can use the models behind Quick
(see `magpie models | grep aws-quick`).

> **Recommended clients: Claude Code or pi (pi-agent).** The plugin is
> developed against these two. In Claude Code, tool calls, thread reuse
> across turns, interrupts and large file writes are tested end-to-end; pi's
> session-affinity headers are used to keep reusing the same Quick thread.
> Other clients work too, but get less testing.

> **Prefer the native Quick desktop app?** [aws-quick-manager](https://github.com/httpdone/aws-quick-manager)
> switches accounts in the official Quick app in one click and copies chat
> sessions between accounts through Quick's cloud API, with no reverse proxy.

> ⚠️ For personal use with your own account only. This drives the desktop
> client's internal bidirectional WebSocket protocol (not a public API) and
> very likely violates AWS terms of service; your account may be limited or
> banned. Use at your own risk.

## How it works

magpie has a real plugin mechanism: it loads **OpenCode provider plugins** in
Bun. This project is exactly such a plugin:

```
Agent ──(Anthropic / Responses / Chat / Gemini)──▶ magpie gateway 127.0.0.1:3425
      ──(OpenAI Chat Completions)──▶ this plugin's fetch ──▶ wss://<qbs-cell>/streaming/quickwork-chat-bidirectional-stream
```

The key point: **no packet capture, no proxy, no app patching**. The Amazon
Quick desktop app already bundles a Python backend (`quickwork-agent`, packed
in `resources/agent.zip`). Run standalone with `--outpost-only`, it exposes
local endpoints — `/health`, `/auth/status`, `/auth/sncs-session`,
`/local/outpost-id` — on `127.0.0.1:<port>`, and it can read the login state
the desktop app stores in the system credential store.

What the plugin does:

1. **Finds and starts the outpost**: prefers the `quickwork-agent` the app
   already extracted into userData; otherwise extracts `resources/agent.zip`
   to a temp dir and runs it. It hands the child a **self-generated instance
   token** over stdin (the same contract as the Electron main process's
   `AgentBridge`), then waits for `/health`.
2. **Gets a session**: `GET /auth/sncs-session` returns
   `{id_token, ws_host, actor_arn, …}`; `GET /local/outpost-id` returns the
   device id. Cached until `usable_until`, refreshed automatically.
3. **Connects the chat WS**:
   `wss://<ws_host>/streaming/quickwork-chat-bidirectional-stream`
   (query: `surfaceType`/`token`/`outpostId`/`workingSessionId`/`channel`),
   sends `session_connect` (waits for `session_established`/`connected`),
   then `user_message`. Uplink frames are binary
   `{"eventType":"rawInputEvent","payload":{"payload":base64(inner JSON)}}`;
   downlink frames are AWS event-stream messages (`:event-type=rawOutputEvent`,
   body likewise base64-wrapped inner JSON). A `ping` goes out every 25s.
4. **Protocol translation**: OpenAI `messages` are rendered into Quick's
   `text` (below) — except the system prompt, which rides the dedicated
   `user_message.custom_prompt` field (verified live); downlink
   `text_delta`/`thinking_delta`/`turn_usage`/`message_complete` become
   OpenAI `content`/`reasoning_content`/`usage`. A user turn ends at
   `message_complete` with `continuation_expected !== true` — the same
   rule the desktop renderer uses.
5. **Thread reuse (on by default)**: exact continuation tracking over an
   incremental hash chain — see [Thread reuse](#thread-reuse) below.

Device ids: the desktop app always sends its profile's `device_id` as `outpostId`, so direct sessions send a stable per-account one too instead of an empty value. Credential Manager sign-ins reuse the desktop profile's own `device_id` (read-only); OAuth accounts get a UUID generated once at sign-in and stored on the account record, kept across token refreshes and re-logins. The same id goes into oversized-image delivery. Accounts never share an id, and an id is never rotated. `stableDeviceId: false` goes back to the empty value. The local-outpost backend uses whatever id Quick's own agent reports; the agent inherits `QUICKWORK_BASE` / `QUICKWORK_ROOT` from the environment.

### Thread reuse

Quick keeps conversation history server-side per `thread_id`, but OpenAI
clients resend the entire transcript on every request. This plugin tracks
continuations through three tiers, most precise first:

- **Incremental hash chain** — each request computes `h[k] = H(scope,
  m1…mk)` over the canonically rendered message list. A cache hit means
  the client appended to a conversation we already answered, so only the
  new tail (user turns / tool results) goes upstream; Quick's server-side
  history supplies the rest and its prompt cache stays warm.
- **Fuzzy anchors** — when a client extension prunes or rewrites old
  turns (compaction, history surgery), the strict chain breaks. The
  plugin then matches position-independent anchors: the echo of our own
  last reply plus the three messages that preceded it. Position drift
  from trimming doesn't matter; a rewritten tail still starts fresh.
- **Gateway session key.** If both content checks miss after compaction, the
  plugin and standalone proxy can use a stable chat ID. Send the same
  **X-Magpie-Session** value on each request in a chat. Give each new chat its
  own ID. If that header is blank or absent, both check session_id, X-Session-ID,
  X-Session-Affinity, X-Client-Request-ID, X-Thread-ID and X-Conversation-ID
  in order, using the first nonblank value.
  A tool result must answer a call from that thread. For a text follow-up, the
  last assistant reply must identify the thread unambiguously.
  If you supply sessionKey directly to the handler or HTTP proxy, it follows
  the same rules as a header. Surrounding whitespace is trimmed, blank IDs
  are ignored, and IDs longer than 128 characters are hashed in full.

- **Account switches** — The plugin and standalone proxy check the current Quick
  login before each turn, regardless of tool result attachment settings.
  Accounts use separate connections and cached thread IDs. A token refresh
  keeps the thread when Quick identifies the same user. Without a user ID, a
  token change starts a new connection and thread. A failed login check stops
  the request. If you switch accounts in the same chat, the client can still
  send earlier messages to the new account as part of the request.

- **Scope isolation** — the chain is namespaced by
  `H(account, agent_mode, system prompt)`: switching accounts, models or
  system prompt starts a fresh thread rather than resuming a stale one.
  The same thread supports changes in thinking effort, tool descriptions,
  and per-turn tool choice. New tools, including those loaded by Claude Code's
  ToolSearch, get their missing definitions incrementally. Removing a declared
  tool or changing its parameter contract starts a fresh thread. A forced
  choice limits the current turn and preserves the other tools' delivery records.
- **Claude Code prompt suggestions** run on a separate Quick thread with
  a bounded replay of recent history. The next user message can continue
  on the original thread even while Claude is generating a suggestion. If
  Quick's content check declines the suggestion, the adapter returns an
  empty suggestion. On the direct AWS Quick route the account stays
  available for the next message.
- **Interrupted turns** — once Quick shows that generation has started, a
  failed turn can already be part of its server-side history. The adapter
  drops that cached continuation so a caller retry rebuilds from the
  conversation the client actually has.
- **Edited and branched conversations** — strict matching preserves whitespace
  in user and tool messages. Compaction may rewrite older text and still match
  through the fallback rules above. Replacing a historical image or matching
  the same anchors on two branches starts a fresh thread with a replay of the
  supplied conversation. The current turn gets first claim on attachment space.
- **Bounded memory** — entries expire after 24h idle (agent sessions pause
  far longer than that between turns) and the store is LRU-capped at 200
  threads. The cache persists to `thread-sessions.json` (hashes + thread
  ids, outstanding call ids, schema hashes and tool delivery progress) so reuse
  survives plugin reloads. If Quick explicitly reports a missing or expired
  thread before generation starts, the adapter retries once on a fresh thread.

#### Reusing a thread with changing timestamps

Keep agent instructions and permission rules in **system** or **developer**
messages. The plugin matches their combined text exactly, including whitespace.
Updating a timestamp there prevents reuse of the previous Quick thread, even
with the same gateway session ID.

Put changing facts such as the current time in the **new user message**.
For the first request, send just the first two messages below. For the
follow-up, keep those messages unchanged and append the actual assistant
reply and the new question.

    {
      "model": "smart",
      "messages": [
        {"role": "system", "content": "Report elapsed time in whole minutes."},
        {"role": "user", "content": "The job started at 09:00 UTC. It is now 09:12 UTC. How long has it run?"},
        {"role": "assistant", "content": "12 minutes."},
        {"role": "user", "content": "It is now 09:17 UTC. How long has it run?"}
      ]
    }

### Models: agent_mode, not model ids

Quick's `user_message` selects a tier via `agent_mode`; the server routes to a
concrete model (`resolved_model_id`/`served_model_id` in `turn_usage`):

| magpie model id | agent_mode | observed resolved_model_id (example) |
|---|---|---|
| `fast` | fast | `us.anthropic.claude-haiku-5-5` |
| `balanced` | balanced | (server-routed) |
| `smart` | smart | `us.anthropic.claude-opus-5-5` |
| `advanced` | advanced, or smart when Quick confirms the account lacks Advanced | (server-routed) |

The adapter checks Advanced access per account and refreshes a confirmed setting after five minutes. If it selects Smart, the response model is smart in both JSON and streaming. If the setting is unavailable, it attempts Advanced.

The `X-Magpie-Effort` header, body `reasoning_effort` or body `thinking_effort`
maps to `thinking_effort`: `off/low/medium/high/max`. They're checked in that
order and the first recognized value wins, so an unrecognized header falls back
to the body. Quick has nothing above `max`, so `xhigh` and `ultra` both send `max`.

## Install

### 1. Requirements

- **magpie** (the OpenCode plugin host).
- **One of two sign-in paths** (pick at `magpie login`):
  - **Browser OAuth** — nothing else needed. The plugin replays the app's own
    OIDC+PKCE login in your browser and chats on the stored token directly.
    Works on machines without the desktop app, and without administrator rights.
  - **Local credentials** — the Amazon Quick **desktop app** installed and
    **signed in** (`%LOCALAPPDATA%\Programs\quickwork\` on Windows — i.e.
    `C:\Users\<you>\AppData\Local\Programs\quickwork\`; `/Applications/Amazon Quick.app`
    on macOS). On Windows the plugin reads the app's stored session directly
    from Credential Manager — **no agent.exe, no outpost** while the token is
    fresh; expiry is covered by OIDC refresh with write-back so the desktop
    app keeps working. On other platforms (or if the read fails) it falls
    back to spawning the bundled `quickwork-agent --outpost-only`, which
    reuses the app's login state — **the desktop app does not need to stay
    running**; the session lives in the OS credential store.
- **Node ≥ 22**: only needed to run tests; the plugin itself is pure ESM with
  zero third-party dependencies.

### 2. Install this fork

```bash
magpie plugin add github:shnguo/magpie-aws-quick
magpie login aws-quick              # pick a sign-in method when prompted
```

Magpie also accepts the path to a local checkout of this fork. The npm package
**magpie-aws-quick** installs the [upstream release from httpdone](https://github.com/httpdone/magpie-aws-quick).

**Alternative: standalone OpenAI-compatible proxy** — `node bin/serve.mjs`
serves the same adapter on `127.0.0.1:$PORT/v1` (default port 3426) for
clients that don't go through magpie, or to add Quick as a custom magpie
provider via `magpie provider add --base-url http://127.0.0.1:3426/v1`.
See the file header for options (`PROXY_TOKEN` auth recommended).

**Sign-in methods**

- **账号登录（Browser OAuth）**: opens `quick.aws.com/sn`, waits on a localhost
  callback, performs client registration + code exchange itself, then stores
  `{jwt, ws_host, refresh_token, …}` in
  `%APPDATA%\magpie-aws-quick\oauth-sessions.json` (Windows) /
  `~/.config/magpie-aws-quick/` (Linux) /
  `~/Library/Application Support/magpie-aws-quick/` (macOS), mode `0600`.
  The ~1-hour id_token is auto-refreshed via the stored refresh token
  (rotation persisted). No outpost is spawned at request time — the chat
  WebSocket goes straight to the tenant's `ws_host`.
- **复制登录地址（Copy sign-in link）**: the same browser OAuth flow, but
  magpie opens nothing — copy the link into the browser you sign in to
  Amazon with, then paste the address-bar URL into the box magpie shows.
  On another computer the browser can't reach the `127.0.0.1` callback: the
  first paste saves the account info and asks you to start again — the
  second paste finishes the login (saved info valid for 15 minutes).
- **本地凭据（Local credentials）**: on Windows reads the app's session from
  Credential Manager and chats directly (OIDC auto-refresh, write-back keeps
  the app's tokens valid); elsewhere or on failure it boots the bundled
  outpost and calls `/auth/sncs-session` — a clear error tells you to sign in
  to the app first if it isn't.

### Usage on the account card

The account card and Usage page show monthly agent hours, plan and trial expiry.
When Quick supplies session counters, the card also shows minutes used in the
rolling five-hour window. The card uses Quick’s reset time for the matching
monthly pool. If the profile lookup is unavailable, the card still shows the
entitlements and estimates the monthly reset at the start of the next month.

### Options

**Each save replaces the full set of plugin options.** Read the current settings
first. Use **magpie-aws-quick** here and **aws-quick** for login.

    magpie plugin options magpie-aws-quick

Edit the JSON Magpie prints, or start with an empty object if no options are set.
Keep every setting you still need in the same object. Leaving out
**claudeChatAgentIds**, for example, removes your saved agent mappings.

Suppose **showQuickTools** is your only saved option and its value is **false**.
The first command below keeps that value and sets the streaming keepalive
interval to 10 seconds. The second checks the result. Run these in Bash or zsh.

    magpie plugin options magpie-aws-quick '{"showQuickTools":false,"sseKeepaliveMs":10000}'
    magpie plugin options magpie-aws-quick

Magpie restarts the plugin host automatically. To **clear all saved options**
and restore the defaults, run
<code>magpie plugin options magpie-aws-quick off</code>.

**PowerShell.** In Windows PowerShell 5.1, PowerShell 7.0–7.2 or Legacy mode,
you may need to [escape the double quotes in the JSON](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_parsing?view=powershell-7.5#passing-arguments-that-contain-quote-characters).
In PowerShell 7.3 and later, Windows and Standard modes preserve those quotes
when calling magpie.exe directly.

- Map each signed-in Quick user’s actor ARN to its published agent ID with **claudeChatAgentIds**. Claude Code and Claude Desktop use the matching agent for chat. Each agent uses a separate Quick thread. Other callers, unmapped accounts, and permission reviews use the existing provider default.
- **webSearch** controls Quick’s built-in web search. By default the adapter disables it when the client provides tools. Add **"webSearch": true** to your existing options to let Quick use its own settings alongside optional tools such as Read. Set it to **false** to disable built-in search on every turn. The standalone proxy accepts **QUICK_WEB_SEARCH=1** or **QUICK_WEB_SEARCH=0**.
  Client search functions such as WebSearch and web_search take priority. Required calls, explicit no-tool requests, permission reviews and background prompt suggestions keep built-in search off when you opt in.
- **sseKeepaliveMs** sets how long a streaming response can stay silent before sending an SSE comment. The default is 15,000 milliseconds. Set it to 0 to disable comments. The standalone proxy accepts the same value through **QUICK_SSE_KEEPALIVE_MS**.
- **attachOversizedResultsOnReuse** is off by default. Set it to the JSON boolean **true** to send client tool results that would otherwise be shortened on a reused thread as a text attachment. The standalone proxy accepts **QUICK_ATTACH_OVERSIZED_RESULTS_ON_REUSE=1**.
  This uploads the complete affected results and their call arguments to that thread’s Quick cloud workspace. Results that fit stay inline. A blocked or failed upload returns an error before sending the turn. The option leaves fresh-thread delivery unchanged.
- **rejectOversizedImages** is off by default. To let a client resize images and retry, add **"rejectOversizedImages": true** to your existing plugin options. For the standalone proxy, set **QUICK_REJECT_OVERSIZED_IMAGES=1**.
  The adapter checks the current turn, including images in tool results, before uploading anything or sending a chat message. Images that fit inline do not count against upload limits.
  - An upload over **10 MiB** or a batch over **20 MiB** in decoded bytes returns HTTP 413 with **image_too_large**. Resize the image or split the batch.
  - More than **four uploads** returns HTTP 400 with **too_many_images**. Split the batch across turns.
  - A gateway can rewrite the error code or send the original images to a configured fallback provider. Check your fallback settings before enabling this option. The error message also includes the reason and limit.
- `headerWaitMs` (default `10000`): streaming requests return response headers
  after Quick's first output **or** this long, whichever comes first — Quick
  can sit silent while its own tools run, and gateways cap how long they wait
  for headers. `0` waits for the first output as before.
- `idleTimeoutMs` (default `300000`): abort a turn that shows no Quick progress
  (real events; keepalives don't count) for this long — surfaces as a 503
  `timeout` error, and Quick gets its own `stop_generation` frame so the turn
  doesn't keep running server-side. Aborting the request or cancelling the
  response stream also stops the active Quick turn.
  `0` disables the watchdog.
- `showQuickTools` (default `true`): surface Quick's built-in tool activity
  (`tool_start`) as `[Quick: <name>]` reasoning lines so long agentic turns
  don't look dead; `false` hides them.
- `stableDeviceId` (default `true`): direct sessions send a stable
  per-account device id as `outpostId` (see Device ids above); `false` sends
  an empty value.

## FAQ

**Why does Magpie ask me to sign in again if Quick renews automatically?**
Chat and usage checks renew a saved browser login on demand when its token
has two minutes or less remaining. They coordinate renewals for the same
login and keep a newer sign-in if one arrives during a refresh.
If Quick rejects the current refresh token, chat returns HTTP 401 and the
usage check flags that account as expired. Sign in again for the affected
account in Magpie. A temporary service error leaves the login available for retry.

**After signing in to a second account, the first one stopped working.**
You most likely signed out of the first account in the same browser before
signing in to the second. Signing out revokes that account's credentials, so
the plugin can no longer refresh it. Sign in each account in a different
browser or in a private/incognito window, without signing out of the others.

## Known limitations

- **Account quota.** If Quick reports that the account has reached its usage limit,
  the plugin returns HTTP 429. If a stream has already started, it reports the
  error in that stream. In both cases the plugin checks when the quota resets.
  During cooldown, incoming requests periodically recheck Quick’s session and
  monthly usage. A recovered account can serve the waiting request. For a
  server-reported reset, the cooldown response includes Retry-After in seconds
  and the reset timestamp so Magpie can schedule the next attempt.
- **Tool calls are a text-convention simulation**: Quick's agent owns a
  server-side toolchain (browser, local files, MCP, …); its `tool_start`/
  `tool_result` events are executed by Quick itself while clients only observe,
  and `message_complete.tool_calls` is always empty. OpenAI `tools` sent by
  the client are injected as a `<tool_call>{json}</tool_call>` text convention
  and parsed back into standard `tool_calls`; `tool`-role results render as
  `[tool_result …]` continuing the same thread. Quick keeps tool definitions in thread history.
  When **parallel_tool_calls** is false, the adapter forwards at most one client call per turn. After the client returns its result, Quick can request the next call.
  Parameter definitions preserve mandatory instructions and constraints first. Spare space carries up to 80 UTF-8 bytes of explanation per field, including units. A reused thread can receive missing explanations later.
  The adapter tracks which descriptions and schemas have reached Quick. A later
  turn sends each missing parameter schema as one complete JSON value if it
  fits alongside the current request, even when the schema exceeds 8 KiB.
  Until then, Quick can use any outline it has received. A required call
  reserves room for its mandatory arguments. Description updates share an 8 KiB
  allowance per turn. A shortened description resumes at its first missing
  character, and a changed description replaces the earlier one. Lifting a
  forced choice restores access to tools using their previously supplied definitions.
  When a request needs shorter tool descriptions, parameter outlines, or omitted
  schemas, Magpie adds a note to the reply with the counts. For explicit JSON
  output, the note goes in the reasoning field so the document stays parseable.
  Inline and fenced Markdown examples of tool calls pass through as text.
  At the end of a completed response, the adapter can recover a valid JSON
  tool call if its closing tag was cut short.
  When the client schema clearly requires a number or boolean, the adapter
  converts quoted safe unsigned integers without leading zeros and lowercase
  “true” or “false”, including in nested fields. String IDs stay unchanged.
  A complete freeform patch becomes the input field of a declared apply_patch
  tool only when that field accepts a string and no other field is required.
  Caller-declared search functions such as WebSearch and web_search receive distinct
  names inside Quick. The client sees its original function name and uses the
  returned call ID to send the result on the same thread. The adapter starts a fresh thread
  if a change to the tool list gives a name to a different function.
  A required choice produces an error if Quick completes without the requested
  client call. If Quick invokes a client-declared tool through Quick's own native tool channel, the plugin recognizes the call and
  emits it as a normal `tool_calls` item, stopping the turn before Quick can
  rewrite it as text. Quick's built-in tool results are never mapped to OpenAI
  `tool_calls` (that's its internal process).
- **Content rejections.** When Quick explicitly blocks a chat request, the
  adapter returns HTTP 400 with error type content_filter. If streaming has
  started, it sends the error in the stream without a success finish.
  Replies that quote the warning remain ordinary text.
- **Empty replies.** If an ordinary turn ends with only reasoning, notices or
  whitespace, the adapter returns HTTP 502, or an error event if streaming has
  already started. Claude Code’s optional prompt suggestions can still be silent.
- **Images: small ones inline, larger ones uploaded.** Inline images (`data:`
  URLs, Anthropic base64 blocks, images inside tool results) that fit the
  frame go as `user_message.attachments` base64; bigger ones (up to 10 MiB
  each, 4 per turn, 20 MiB total, inline data only) are uploaded through
  Quick's own attachment flow and land in the account's cloud session
  workspace — the same place the Quick app puts them. Remote URLs and
  non-image files (`file`/`input_file` parts) are still unsupported; a
  skipped or failed upload normally adds a note for the model. With
  **rejectOversizedImages** enabled, local upload limits on the current turn
  return an error instead. Historical images and upload failures keep the note.
  Cloud upload works on direct sessions (OAuth / Credential Manager
  sign-in) and on the local-outpost fallback: outpost sessions carry the same
  `id_token` / `ws_host`, which is all the upload flow needs (verified live).
- **Sampling params**: `temperature` etc. don't exist in the protocol and are
  ignored server-side (`capabilities.temperature:false`).
- **Sessions are account-bound.** When a chat returns to an account, an exact
  history match allows its thread to receive the intervening text conversation.
  Intervening tool exchanges or images use fresh-thread replay so their
  arguments, results and attachments travel together.
- **Concurrency**: different threads can run turns in parallel on one
  QuickSocket; concurrent requests on the same thread are rejected (`busy`).
- **OAuth sign-in is consumer/social only**: it replays the desktop app's
  `quick.aws.com/sn` flow (`social` provider). Enterprise-IdP tenants whose
  issuer is not the Amazon social IdP may not complete this flow — use the
  local-credentials method on a machine with the app installed instead. The
  OAuth path sends a stable generated device id but runs no local agent, so
  any server feature that needs a connected device (local files/apps) won't
  apply.
- **Message size**: the whole `user_message` frame is hard-capped at 64 KB
  server-side (text, instructions and attachments share it). The adapter measures the serialized frame and reserves space for the current
  user message before adding the tool catalog. It shortens tool descriptions
  first, then converts schemas to typed outlines that retain nested fields,
  required flags, enum values and validation constraints. Even a very large
  optional-tool turn reserves space for the call format and a tool name.
  A required choice reserves a callable argument outline and the full current
  question. If they cannot fit together, the adapter returns HTTP 413 before
  sending that turn. On a reused thread, current tool results share the space
  left after the question and call labels. An individual result can exceed
  16 KiB when it fits. If the adapter shortens the context it sends to Quick,
  it identifies the affected system instructions, earlier messages, current user
  input or tool results in the reasoning field for streaming and buffered responses.
  When rebuilding a thread after an account switch or an
  expired thread, the adapter reserves room for the latest batch of tool
  results and the arguments that produced each one. A long follow-up can keep
  a small result inline. When a larger batch needs an attachment, the adapter
  uploads the calls and results together to the new thread’s workspace. Quick can read
  the attachment without repeating the client tools. Older history uses the
  remaining space. Ordinary chat keeps full system
  instructions when they fit alongside the encoded turn. Oversized instructions retain
  their opening and closing text when space permits. Claude Code Auto permission reviews require the complete policy
  and transcript in one frame. An oversized review returns HTTP 413 before
  contacting Quick. In Claude Code, Manual mode lets you approve tool requests.

## Security & credentials

- The instance token is randomly generated per launch and passed to the child
  **only** via stdin — never written to disk or logs.
- On the local-credentials path, `id_token`/`ws_host`/`actor_arn` etc. live
  only in memory; session-cache entries store only hashes + thread ids —
  persisted to `thread-sessions.json` (no message content) so thread reuse
  survives plugin reloads.
- On the OAuth path, `{jwt, refresh_token, client_secret, …}` is persisted in
  `oauth-sessions.json` (mode `0600`) — unavoidable for refresh-token
  rotation, equivalent to the desktop app keeping its sign-in in the OS
  credential store. Protect your user profile accordingly.
- On Windows, local sign-in uses `~/.quickwork/profiles.json` to look up
  only the active Quick profile and its session chunks in Credential Manager.
  If no profile is marked active, a single profile is sufficient. If the
  choice is unclear or the session is unavailable, sign-in falls back to
  the desktop agent. The plugin never lists the credential store. It passes
  refreshed tokens to PowerShell over stdin and updates the same credential
  and its `session@` copy if present.
- Every outpost `/auth/*` endpoint requires
  `Authorization: Bearer <instance token>`; `/health` is the only public one.
- The plugin never modifies any Amazon Quick files; `agent.zip` is extracted
  to a temp dir (`<tmp>/magpie-aws-quick/agent/<size>-<mtime>/`), overridable
  via the `cacheDir` option.

## Development

See the [upstream decision log](https://github.com/shnguo/magpie-aws-quick/blob/main/docs/upstream-decisions.md) for the features this fork reviewed and the reasons behind each decision.

```bash
npm test          # node --test test/*.test.mjs (fake WS server, no real account)
node _research/smoke-plugin.mjs fast   # live smoke (needs Quick signed in locally)
```

Protocol details in [PROTOCOL.md](PROTOCOL.md). Research notes and captures
live in `_research/` (not shipped with the plugin).

## License

MIT. Amazon Quick is an AWS product; this plugin is not affiliated with
Amazon/AWS.

## Community

Questions, bug reports, suggestions, or want to tinker together? Issues and
pull requests are very welcome — **[linux.do](https://linux.do)** is the
best place to find me and the community around this plugin.
