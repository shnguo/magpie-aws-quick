// Serve one OpenAI Chat Completions request through an Amazon Quick chat turn.
//
// Quick has no OpenAI-shaped HTTP API: the desktop client talks to a bidi
// WebSocket (`session_connect` → `user_message` → text_delta/thinking_delta/…
// → message_complete). This module renders the OpenAI message list into Quick's
// text protocol, runs the turn on a cached thread, and re-emits the event
// stream as chat.completion / chat.completion.chunk.
//
// OpenAI `tools` have no wire channel either, but the model emits a
// caller-defined <tool_call>{json}</tool_call> convention as plain text when
// the instruction is inline and strong (verified live). lib/tools.mjs owns the
// preamble + streaming parser; results return as role:'tool' messages rendered
// into the next turn's text.
import { createHash } from 'node:crypto'
import { QuickSocket, QuickWsError, usageLimitError } from './quickws.mjs'
import { advancedModeEnabled } from './advanced-mode.mjs'
import { checkQuotaCooldown, markQuotaExhausted } from './usage.mjs'
import { OutpostError } from './outpost.mjs'
import { uploadImage, uploadToolResults } from './attach.mjs'
import { isPermissionReview, prepareReview, readReview } from './review.mjs'
import {
  normalizeTools, createToolCatalog, createToolCallParser, createSourcesStripper, returnedToolCalls, createToolReplayFilter,
} from './tools.mjs'
import {
  AGENT_MODES, MODELS, modeFor, effortFor, renderTranscript, renderDelta, renderToolCalls, textOf,
  escapedBytes, frameBytes, capText, capMiddle, setInstructions, TRUNC_MARK, UPSTREAM_TEXT_LIMIT,
  HISTORY_HEAD_RESERVE, markClipped, canonRole, pickImages, latestToolResults, messagesForReplay, renderHistoryIndex,
  checkImageUploads, MAX_UPLOAD_IMAGE_BYTES, MAX_UPLOAD_TOTAL_BYTES, MAX_UPLOADS,
} from './translate.mjs'
import {
  chainHashes, sessionScope, quickAccount, normalizeSessionKey, claimContinuation, extendHash, replyMessage,
  replyAnchor, tailAnchor, imageHistoryKey,
} from './sessions.mjs'

const SURFACE = 'QUICK_WORK_DESKTOP_WINDOWS'
const APP_VERSION = '1.2.4660'
// Reserve room for instructions while sizing the transcript and tools. The
// final payload gives instructions all remaining space in the encoded frame.
const SYSTEM_PROMPT_RESERVE = 32 * 1024
// Text room kept free when inline images claim the frame.
const IMAGE_TEXT_RESERVE = 8 * 1024
// The attachment ID, hash and workspace path (sent twice) can cost more
// than a small inline exchange. Keep sub-1 KiB optional replays local to the frame.
const MIN_OPTIONAL_REPLAY_FILE_BYTES = 1024
// Numeric plugin option with a default; 0 is a real value (disables the timer).
const msOpt = (v, fallback) => {
  if (v == null || v === '') return fallback
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}
// Sentinel for "headerWaitMs elapsed while waiting for first output".
const HDR_WAIT = Symbol('header-wait')
const TURN_TOOL_EVENTS = new Set([
  'tool_start', 'tool_arguments', 'tool_arguments_edited', 'tool_progress', 'tool_result', 'tool_error',
])
const TURN_HISTORY_EVENTS = new Set([
  'message_start', 'message_split', 'message_complete', 'text_delta', 'text_complete',
  'thinking_start', 'thinking_delta', 'thinking_complete', ...TURN_TOOL_EVENTS,
  'turn_usage', 'turn_aborted', 'stream_truncated',
])

export const PLAIN_TEXT_NOTE = 'Reply formatting: don\'t emit AWS Quick UI tags (such as <decision>, <option> or a sources block) — this client shows them as raw text; when the user needs to choose, ask with a short numbered list. This only affects how replies are formatted, not code or file contents.'
// With client tools, a formatting note alone reads as "put files in the chat":
// verified live, the model then pasted the code instead of calling Write.
// Placeholder tool name handed to the client when a <tool_call> can't be
// parsed (see consume): no client has it, so nothing runs.
export const INVALID_CALL_TOOL = 'aws_quick_invalid_tool_call'
export const TOOLS_STILL_APPLY = 'When the user asks you to make or change something (a page, script, file or project), do it on the user\'s machine with the client tools — write the file rather than pasting its contents into the reply.'

const LOCAL_FILE_TOOLS = new Set([
  'read', 'write', 'edit', 'multiedit', 'glob', 'grep', 'ls', 'applypatch',
  'readfile', 'fileread', 'readtextfile', 'readmultiplefiles', 'readmediafile', 'writefile', 'editfile',
  'listdir', 'listdirectory', 'listdirectorywithsizes', 'listfiles', 'searchfiles', 'directorytree', 'getfileinfo',
  'createdirectory', 'listalloweddirectories', 'movefile', 'renamefile', 'copyfile', 'deletefile',
])
function isLocalFileTool({ clientName }) {
  const name = clientName.toLowerCase().replace(/^mcp__filesystem__/, '').replace(/[_-]/g, '')
  return LOCAL_FILE_TOOLS.has(name)
}

// Omitting the flag leaves the choice to Quick's settings. Only opt in on
// automatic turns. Match a search operation at the end of the name, so
// namespaced tools count but clear_web_search_history does not.
function disableQuickSearch(webSearch, catalog, body, promptSuggestion) {
  if (webSearch === false || catalog.disabled || catalog.required) return true
  if (webSearch !== true) return catalog.visible.length > 0
  if (promptSuggestion) return true
  const choice = body.tool_choice
  if (choice != null && choice !== 'auto' && choice?.type !== 'auto') return true
  // Some callers advertise search by type alone, outside the function list.
  if (Array.isArray(body.tools) && body.tools.some(t => /^web_search(?:_preview)?(?:_\d{8})?$/i.test(t?.type))) return true
  return catalog.visible.some(({ clientName }) => /(?:^|[._:/-])(?:web[_-]?search(?:_preview)?|search[_-]?web)$/i.test(clientName))
}

function errorResponse(status, message, type = 'api_error', code = status) {
  return new Response(JSON.stringify({ error: { message, type, code } }), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

// Magpie can rewrite error.code, so keep the actionable reason in the text too.
function imageLimitError(limit) {
  if (limit === 'count') {
    const message = 'This adapter allows at most ' + MAX_UPLOADS + ' image uploads per turn (too_many_images). Split the images across requests.'
    return Object.assign(new Error(message), { status: 400, clientCode: 'too_many_images' })
  }
  const single = limit === 'single'
  const mib = (single ? MAX_UPLOAD_IMAGE_BYTES : MAX_UPLOAD_TOTAL_BYTES) / (1024 * 1024)
  const message = 'This adapter limits image uploads to ' + mib + ' MiB ' +
    (single ? 'per image (image_too_large). Resize the image and retry.' : 'per turn (image_too_large). Resize the images or split the request.')
  return Object.assign(new Error(message), { status: 413, clientCode: 'image_too_large' })
}

function failureResponse(err) {
  const response = errorResponse(httpStatus(err), err?.message ?? String(err), errorType(err), err?.clientCode)
  if (err?.signIn === 'expired') response.headers.set('x-magpie-sign-in', 'expired')
  return response
}

function quotaResponse({ until, bucket, reported }) {
  const seconds = Math.max(1, Math.ceil((until - Date.now()) / 1000))
  if (!reported) {
    return errorResponse(429, 'Amazon Quick usage limit reached. This account is cooling down while its reset time is being checked.', 'rate_limit_error')
  }
  const minutes = Math.ceil(seconds / 60)
  const span = minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`
  // Magpie reads "resets in" for short waits and the absolute timestamp with
  // "monthly" for longer ones. Retry-After also serves standalone HTTP users.
  const message = `Amazon Quick usage limit reached. The ${bucket} quota resets in ${span}.`
  return Response.json({
    error: { message, type: 'rate_limit_error', code: 429, resets_at: Math.ceil(until / 1000) },
  }, { status: 429, headers: { 'retry-after': String(seconds) } })
}

// Quick can send its quota error as an otherwise successful assistant message.
const quotaSentences = [
  "you've reached your usage limit. check your profile for details.",
  'you have reached your usage limit. check your profile for details.',
]
const MAX_QUOTA_PREFIX = 160

function normalizeQuotaText(text) {
  return text.trim().toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, ' ').replace(/limit\.\s*/, 'limit. ')
}

function isQuotaSentence(text) {
  const normalized = normalizeQuotaText(text)
  return quotaSentences.some(sentence => normalized === sentence || normalized + '.' === sentence)
}

function errorType(err) {
  if (err?.kind === 'guardrail') return 'content_filter'
  if (err?.status === 400 || err?.status === 413 || err?.status === 422) return 'invalid_request_error'
  if (err?.kind === 'auth') return 'authentication_error'
  if (err?.status === 429 || err?.kind === 'quota') return 'rate_limit_error'
  return 'api_error'
}

function httpStatus(err) {
  if (err instanceof OutpostError || err instanceof QuickWsError) {
    if (err.kind === 'guardrail') return 400
    if (err.kind === 'auth') return 401
    if (err.kind === 'abort') return 499
    if (err.kind === 'quota') return 429
    if (err.kind === 'spawn' || err.kind === 'timeout') return 503
  }
  return err?.status && err.status >= 400 && err.status < 600 ? err.status : 502
}

const sockets = new WeakMap() // Outpost → { account, ready, socket }

function accountChanged() {
  return Object.assign(new Error('Quick account changed during the request. Retry on the intended account.'), { status: 409 })
}

function loginActor(session) {
  return typeof session.actor_arn === 'string' ? session.actor_arn.trim() : ''
}

function accountBinding(session) {
  if (typeof session?.ws_host !== 'string' || !session.ws_host.trim() ||
      typeof session.id_token !== 'string' || !session.id_token.trim()) {
    throw new OutpostError('Quick session is missing a host or login token. Sign in again.', { kind: 'auth', status: 401 })
  }
  const account = quickAccount(session)
  // The same tenant can have multiple users. Without an actor, a new login
  // or token refresh must start fresh. Never store the token in a cache key.
  if (!loginActor(session)) {
    return account + '|login:' + createHash('sha256').update(session.id_token).digest('hex')
  }
  return account
}

async function accountSession(outpost, { boundAccount } = {}) {
  const session = await outpost.session()
  if (boundAccount !== undefined && accountBinding(session) !== boundAccount) throw accountChanged()
  return session
}

async function socketFor(outpost, options) {
  const account = options.boundAccount
  const cached = sockets.get(outpost)
  if (cached && cached.account === account) return cached.ready
  // Publish the pending lookup before yielding. A later desktop sign-in
  // replaces this entry, even if the first device lookup hasn't finished.
  const entry = { account }
  sockets.set(outpost, entry)
  entry.ready = (async () => {
    if (cached?.socket) await cached.socket.close()
    const outpostId = await outpost.outpostId()
    if (sockets.get(outpost) !== entry) throw accountChanged()
    // OAuth-provisioned sessions (direct backend) have no local outpost; the
    // server accepts an empty outpostId. A *local* outpost returning none is a
    // real auth failure though.
    if (!outpostId && !outpost.direct) throw new OutpostError('outpost 未返回设备 id（/local/outpost-id），请确认已登录 Amazon Quick', { kind: 'auth', status: 401 })
    entry.socket = new QuickSocket({
      getSession: () => accountSession(outpost, options),
      outpostId,
      extra: {
        surfaceType: options?.surfaceType || SURFACE,
        appVersion: options?.appVersion || APP_VERSION,
        channel: options?.channel,
      },
      log: options?.log,
      diagnosticLog: options?.diagnosticLog,
    })
    return entry.socket
  })()
  try {
    return await entry.ready
  } catch (err) {
    if (sockets.get(outpost) === entry) sockets.delete(outpost)
    throw err
  }
}

/** Usage object from a turn_usage event payload (snake_case wire fields). */
function usageFrom(u) {
  if (!u || typeof u !== 'object') return null
  const input = Number(u.input_tokens ?? u.inputTokens) || 0
  const cached = Number(u.cache_read_tokens ?? u.cached_input_tokens ?? u.cachedInputTokens) || 0
  const written = Number(u.cache_write_tokens ?? u.cacheWriteTokens) || 0
  const completion = Number(u.output_tokens ?? u.outputTokens) || 0
  // Quick reports non-cached input, cache reads and cache writes separately;
  // OpenAI prompt_tokens is the whole prompt side.
  const prompt = input + cached + written
  const total = Number(u.total_tokens ?? u.totalTokens) || prompt + completion
  const cost = Number(u.cost_usd ?? u.costUsd)
  const ctx = Number(u.context_window ?? u.contextWindow)
  const resolved = u.resolved_model_id ?? u.served_model_id ?? u.resolvedModelId
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: total || prompt + completion,
    ...(cached ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
    // Quick-reported extras; OpenAI clients ignore unknown usage fields.
    ...(Number.isFinite(cost) && cost > 0 ? { cost } : {}),
    ...(Number.isFinite(ctx) && ctx > 0 ? { context_window: ctx } : {}),
    ...(typeof resolved === 'string' && resolved ? { resolved_model_id: resolved } : {}),
  }
}

function addUsage(acc, u) {
  if (!u) return acc
  acc = acc ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
  // Each agentic step re-reads the whole thread, so summing prompts counted
  // the same context once per step — clients size their context window from
  // prompt_tokens (Claude Code auto-compacted on it). The prompt is the
  // latest step's; only completions accumulate.
  if (u.prompt_tokens) {
    acc.prompt_tokens = u.prompt_tokens
    if (u.prompt_tokens_details?.cached_tokens) acc.prompt_tokens_details = { cached_tokens: u.prompt_tokens_details.cached_tokens }
    else delete acc.prompt_tokens_details
  }
  acc.completion_tokens += u.completion_tokens || 0
  acc.total_tokens = acc.prompt_tokens + acc.completion_tokens
  if (u.cost) acc.cost = (acc.cost || 0) + u.cost
  // Window and model are per-turn facts, not sums: keep the latest.
  if (u.context_window) acc.context_window = u.context_window
  if (u.resolved_model_id) acc.resolved_model_id = u.resolved_model_id
  return acc
}

// Logging is best effort. Neither a thrown error nor a pending/rejected host
// write should interrupt the WebSocket or delay the chat response.
function bestEffortLogger(write) {
  if (typeof write !== 'function') return undefined
  return line => {
    try { Promise.resolve(write(line)).catch(() => {}) } catch {}
  }
}

/** One metadata-only line per reported step, for comparing context readings. */
export function usageLogLine(threadId, reused, u, truncated) {
  const cached = u.prompt_tokens_details?.cached_tokens || 0
  return `[aws-quick] usage thread=${String(threadId).slice(0, 8)} reused=${Boolean(reused)}` +
    ` prompt=${u.prompt_tokens} cached=${cached} out=${u.completion_tokens}` +
    (u.context_window ? ` ctx=${u.context_window}` : '') +
    (/^[a-zA-Z0-9._:/-]{1,256}$/.test(u.resolved_model_id ?? '') ? ` model=${u.resolved_model_id}` : '') +
    (truncated ? ' truncated' : '')
}

const newCallId = () => `call_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`

// Claude Code 2.1.331 forks the visible transcript for a one-shot suggestion.
// Quick receives the same session ID and tools as the foreground chat.
const CLAUDE_SUGGESTION_SHA256 = '848ab6d7d37cb9e01ff58d81467438a21ff26e5287bbf510e76d387df592fb0d'
function isClaudeCaller(callerAgent) {
  return callerAgent === 'claude' || callerAgent === 'claude-desktop'
}

function isClaudePromptSuggestion(callerAgent, messages) {
  if (!isClaudeCaller(callerAgent)) return false
  const last = messages.at(-1)
  if (last?.role !== 'user') return false
  let text = last.content
  if (Array.isArray(text) && text.length === 1 && ['text', 'input_text'].includes(text[0]?.type)) {
    text = text[0].text
  }
  return typeof text === 'string' && text.startsWith('[SUGGESTION MODE:') &&
    createHash('sha256').update(text).digest('hex') === CLAUDE_SUGGESTION_SHA256
}

function containsUserParts(text, parts) {
  let offset = 0
  return parts.every(part => {
    const start = text.indexOf(part, offset)
    offset = start + part.length
    return start >= 0
  })
}

// Notices belong beside reasoning in both response formats. They can precede
// an upstream refusal, so only model output (or the deadline) commits headers.
function turnNotice(text) {
  return { type: 'reasoning', text: '\n' + text + '\n', notice: true }
}

/**
 * Normalized turn output:
 *   {type:'meta', threadId, reused, mode}
 *   {type:'text', text}                 visible answer delta
 *   {type:'reasoning', text}            thinking_delta
 *   {type:'tool_call', id, name, arguments}   parsed <tool_call> block (arguments = JSON string)
 *   {type:'usage', usage}               turn_usage (per message)
 *   {type:'reasoning', text, notice:true}   non-fatal adapter/status notice
 *   {type:'done', …}                    terminal bookkeeping
 */
async function* runTurn({ outpost, socket, body, systemText, base, review, sessions, promptSuggestion, imageCheck, options, signal }) {
  const { agent_mode: mode, thinking_effort: effort } = base
  if (review) {
    // Reviews are one-shot even when Magpie supplied the main chat's session ID.
    const result = await readReview(socket, review, signal, msOpt(options?.idleTimeoutMs, 300_000))
    if (isQuotaSentence(result.text)) throw usageLimitError()
    yield { type: 'meta', threadId: review.threadId, reused: false, mode }
    for (const raw of result.usage) {
      const usage = usageFrom(raw)
      if (usage) {
        options.diagnosticLog?.(usageLogLine(review.threadId, false, usage, false))
        yield { type: 'usage', usage }
      }
    }
    yield { type: 'text', text: result.text }
    return
  }
  const messages = body.messages
  const convo = messages.filter((m) => m.role !== 'system' && m.role !== 'developer')
  const declared = normalizeTools(body.tools)
  const catalog = createToolCatalog(declared, body.tool_choice, body.parallel_tool_calls)
  const tools = catalog.visible
  const searchOff = disableQuickSearch(options.webSearch, catalog, body, promptSuggestion)
  // Quick's model sometimes calls a client tool through its own native
  // function calling (tool_start → tool_arguments → tool_result) instead of
  // our <tool_call> text convention; Quick has no such tool, so it errors
  // "Unknown tool" and the model rewrites everything as text — one observed
  // request took 285 s that way. consume() salvages those: a tool_arguments
  // event naming a client tool becomes a regular tool_call, then the turn is
  // stopped before the error+rewrite step. Only a unique wire spelling can
  // identify a client tool when Quick changes the case.
  const canonClientTool = name => promptSuggestion ? null : catalog.matchWireName(name)
  const reservedInstructions = capText(systemText, SYSTEM_PROMPT_RESERVE + escapedBytes(TRUNC_MARK), escapedBytes)
  let stats
  const sessionKey = normalizeSessionKey(options?.sessionKey)
  // Quick's own tool_start/tool_progress/tool_result events are agent-internal;
  // showQuickTools surfaces each tool_start as a [Quick: name] reasoning line.
  const showQuickTools = options?.showQuickTools !== false
  // custom_prompt is a real per-turn instruction channel (verified live). Use
  // it to tell the model this session is app-driven: with client tools, steer
  // local-environment work to the <tool_call> protocol; on direct backends
  // (OAuth / Credential Manager — no outpost, hence no connected device) also
  // say built-in device tools cannot run, so the model doesn't burn agentic
  // turns on guaranteed failures. The local-outpost path may genuinely have a
  // device attached, so the claim stays off there.
  const directBackend = !!outpost?.direct
  const baseCustomPrompt = tools.length
    ? directBackend
      ? 'Calling context: this chat is driven by an external application. The client tools listed in the message are executed by that application on the user\'s machine; this session has no connected device, so built-in device tools (local files, apps) cannot run here. For questions about the user\'s project, files or code, call the client tools to read current contents — use complete tool results already supplied and read again only for missing or changed information.'
      : 'Calling context: this chat is driven by an external application. The client tools listed in the message are executed by that application on the user\'s machine — for questions about the user\'s project, files or code, call them to read current contents; use complete tool results already supplied and read again only for missing or changed information.'
    : directBackend
      ? 'Calling context: this chat is driven by an external application and has no connected device. Built-in tools that need the user\'s device (local files, apps) cannot run in this session — say so plainly rather than attempting them.'
      : ''
  // Quick's own system prompt asks for Quick-app UI markup (decision cards,
  // artifacts). External clients render plain text/Markdown, so that markup
  // leaks as raw tags. Scoped so code/file output (e.g. HTML <option>) is unaffected.
  const localFileNote = directBackend && mode === 'fast' && tools.some(isLocalFileTool)
    ? 'Quick’s built-in file_read, ripgrep, fdfind and folder_list cannot see files on the client’s machine. For local paths, use the available client file tools.'
    : ''
  const customPrompt = [baseCustomPrompt, localFileNote, catalog.disabled ? 'For this turn respond in plain text without calling client tools.' : '',
    tools.length ? TOOLS_STILL_APPLY : '', catalog.searchNote, PLAIN_TEXT_NOTE].filter(Boolean).join(' ')

  const identity = options?.identity || 'local'
  // A Quick thread retains the agent that opened it, including on account failover.
  const threadMode = base.chat_agent_id ? JSON.stringify([mode, base.chat_agent_id]) : mode
  const scope = sessionScope(identity, threadMode, systemText, null)
  const hashes = chainHashes(scope, convo)
  const lastAsst = convo.findLastIndex(m => canonRole(m.role) === 'assistant')
  let reuse = claimContinuation(sessions, hashes, convo, sessionKey, () => {
    // Earlier fork versions included effort and either canonical schemas or
    // the full declarations plus choice in the hash.
    const modeKey = threadMode + '|' + (effort ?? '')
    return [catalog.contracts, [declared, body.tool_choice ?? 'auto']].map(
      oldCatalog => sessionScope(identity, modeKey, systemText, oldCatalog))
  })
  // Additions can be described incrementally. A removed tool or a changed
  // contract must not leave obsolete instructions active in the Quick thread.
  if (reuse && ((!reuse.entry.schemaHashes && catalog.aliases.size) ||
      Object.entries(reuse.entry.schemaHashes ?? {}).some(([id, hash]) => !catalog.matchesSchema(id, hash)))) {
    sessions.set(reuse.key, reuse.entry)
    reuse = undefined
  }
  const taken = reuse ? [[reuse.key, reuse.entry], ...sessions.takeAliases(reuse.entry.threadId)] : []
  function restoreTaken() {
    for (const [key, entry] of taken) if (!sessions.has(key)) sessions.set(key, entry)
    taken.length = 0
  }
  const currentMessages = convo.slice(lastAsst + 1)
  const userParts = currentMessages.filter(m => canonRole(m.role) === 'user').map(m => textOf(m.content)).filter(Boolean)
  const returned = returnedToolCalls(convo[lastAsst]?.tool_calls, currentMessages, reuse?.entry.wireTails, catalog.aliases, declared)
  const currentQuestion = userParts.join('\n\n')
  const questionBytes = escapedBytes(currentQuestion)
  const imageReserve = Math.max(IMAGE_TEXT_RESERVE, catalog.required ? questionBytes : Math.min(20 * 1024, questionBytes))
  const promptFor = continuation => continuation?.entry.omittedParallelCalls
    ? customPrompt + ' The client received only the first tool call from your previous turn. Request any further calls you still need after reading the returned result.'
    : customPrompt

  let threadId = reuse ? reuse.entry.threadId : crypto.randomUUID()
  // Deliver the queued uploads into tid's cloud workspace, in parallel.
  // Failures degrade to the not-delivered note; aborts propagate.
  const uploadAll = async (tid, images) => {
    if (!images.toUpload.length) return { entries: [], failed: 0 }
    const sess = await accountSession(outpost, options)
    const devId = await Promise.resolve(outpost.outpostId?.()).catch(() => '')
    const results = await Promise.allSettled(images.toUpload.map((img) =>
      uploadImage({
        session: sess, image: img, name: img.name, threadId: tid, outpostId: devId || undefined,
        fetchImpl: options?.fetchImpl ?? globalThis.fetch, signal,
      })
    ))
    const entries = []
    let failed = 0
    for (const r of results) {
      if (r.status === 'fulfilled') { entries.push(r.value); continue }
      if (signal?.aborted || r.reason?.name === 'AbortError') throw r.reason
      failed++
      options?.log?.(`[aws-quick] image upload failed: ${String(r.reason?.message ?? r.reason).slice(0, 200)}`)
    }
    return { entries, failed }
  }
  let reused = Boolean(reuse)
  const resultFileName = 'tool-results-' + base.message_id + '.txt'
  const resultFileNote = path => 'Read the complete latest client tool results from the attached Quick workspace file ' +
    path + ' to continue without repeating those calls.\n\n'
  const blockSeparatorBytes = escapedBytes('\n\n')
  function replayBytes(replay) {
    if (!replay) return 0
    let bytes = -blockSeparatorBytes
    for (const block of replay.values()) {
      if (block.length > UPSTREAM_TEXT_LIMIT) return Infinity
      bytes += escapedBytes(block) + blockSeparatorBytes
      if (bytes > UPSTREAM_TEXT_LIMIT) return Infinity
    }
    return bytes
  }

  // With no room for history, retain results in place and give the remaining
  // bytes to the latest user messages first. Only optional questions may clip.
  function compactReplay(replay, questionRoom) {
    const kept = new Map(replay)
    for (let i = currentMessages.length - 1; i >= 0 && questionRoom > blockSeparatorBytes; i--) {
      const message = currentMessages[i]
      if (canonRole(message.role) !== 'user') continue
      const text = capMiddle(textOf(message.content), questionRoom - blockSeparatorBytes, escapedBytes)
      if (!text) continue
      kept.set(message, text)
      questionRoom -= escapedBytes(text) + blockSeparatorBytes
    }
    return convo.filter(m => kept.has(m)).map(m => kept.get(m)).join('\n\n')
  }

  function finishPayload(tid, payload, prompt, preamble, text, frameStats, { prefix = '', suffix = '', fitReminders, droppedHistory = [] } = {}) {
    const compose = (toolsText, index = '') => ((toolsText ? toolsText + '\n\n' : '') + prefix + index + text + suffix) || '(empty)'
    payload.text = compose(preamble.text)
    setInstructions(payload, systemText, prompt, tid, frameStats)
    let size = frameBytes(tid, payload)
    const annotated = preamble.withParameterNotes(UPSTREAM_TEXT_LIMIT - size)
    if (annotated !== preamble.text) {
      payload.text = compose(annotated)
      size = frameBytes(tid, payload)
    }
    // Restore older reminders only after the caller instructions, field
    // descriptions, current results and attachments have their space.
    if (fitReminders) {
      const expanded = fitReminders(UPSTREAM_TEXT_LIMIT - size)
      if (expanded !== text) {
        text = expanded
        payload.text = compose(annotated)
        size = frameBytes(tid, payload)
      }
    }
    // Index only complete omissions, after every existing part of the frame
    // has had its turn. Keep the previews together ahead of the transcript.
    if (droppedHistory.length) {
      const index = renderHistoryIndex(droppedHistory, UPSTREAM_TEXT_LIMIT - size, catalog.aliases)
      if (index) {
        payload.text = compose(annotated, index)
        size = frameBytes(tid, payload)
      }
    }
    if (size > UPSTREAM_TEXT_LIMIT) {
      throw Object.assign(new Error('Quick message exceeds the encoded frame budget.'), { status: 413 })
    }
  }

  function preparePayload(tid, continuation, images, uploaded, replay, resultFile) {
    // An inline draft may be replaced by an uploaded replay. Report only what we send.
    stats = {}
    const payload = { ...base, message_id: crypto.randomUUID(), text: '' }
    if (searchOff) payload.web_search_enabled = false
    const attachments = images.attachments.concat(uploaded.entries)
    if (resultFile) attachments.push(resultFile)
    if (images.attachments.length && uploaded.entries.length) {
      attachments.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }))
    }
    if (attachments.length) payload.attachments = attachments
    const turnPrompt = promptFor(continuation)
    setInstructions(payload, reservedInstructions, turnPrompt)

    // Measure the real envelope, including attachments and JSON escaping.
    // Protect the incoming user text before letting the catalog occupy space.
    const available = UPSTREAM_TEXT_LIMIT - frameBytes(tid, payload)
    const messages = continuation?.delta ?? messagesForReplay(convo, replay, Boolean(resultFile))
    const missing = images.skipped + uploaded.failed
    const imageNote = missing ? `\n\n[${missing} image(s) not delivered: too large, upload failed, or not inline data]` : ''
    const salvage = continuation?.entry.salvageCalls
    const salvagePrefix = salvage?.length
      ? '[Your previous turn was interrupted after you called these tools; the client executed them. Ignore any "Unknown tool" error recorded for them: they run on the client, so keep calling client tools with <tool_call> blocks.]\nassistant: ' + renderToolCalls(salvage, catalog.aliases) + '\n\n'
      : ''
    const dc = continuation?.entry.droppedCall
    const droppedPrefix = dc
      ? `[Note: your previous tool call${dc.name ? ` for ${catalog.aliases.get(dc.name) ?? dc.name}` : ''} ${dc.reason === 'unterminated'
        ? 'was cut off before it was complete, so the client never ran it. Call it again; if the content is long, split it into several smaller calls (e.g. write the file in parts).'
        : 'was not valid JSON, so the client never ran it. Call it again with valid JSON (escape newlines and quotes inside strings).'
      } Any error for ${INVALID_CALL_TOOL} below is just the placeholder for that failed call.]\n\n`
      : ''
    const prefix = salvagePrefix + droppedPrefix
    const fileNote = resultFile ? resultFileNote(resultFile.path) : ''
    const contentBudget = available - escapedBytes(imageNote) - escapedBytes(fileNote)
    const hasHistory = messages.length > 1
    const minimum = catalog.minimumBytes
    const separator = minimum ? escapedBytes('\n\n') : 0
    const room = contentBudget - separator
    const tooLarge = () => Object.assign(new Error('The full current user message and the required client tool arguments do not fit in one Quick frame.'), { status: 413 })
    if (catalog.required && questionBytes + minimum > room) throw tooLarge()
    if (minimum > room) throw Object.assign(new Error('Quick frame has insufficient space for the client tool instructions.'), { status: 413 })
    const inlineReplay = resultFile ? null : replay
    const resultBytes = replayBytes(inlineReplay)
    const protectedBytes = resultBytes + (userParts.length ? blockSeparatorBytes + questionBytes : 0)
    const reserve = Math.max(hasHistory || !userParts.length ? 8 * 1024 : 0, questionBytes + (hasHistory ? 128 : 0),
      inlineReplay ? protectedBytes + HISTORY_HEAD_RESERVE + IMAGE_TEXT_RESERVE : 0)
    const toolBudget = Math.max(minimum, room - escapedBytes(prefix) - reserve)
    const preamble = catalog.prepare({ maxBytes: toolBudget, previous: continuation?.entry.toolCoverage, stats })
    const budget = room - escapedBytes(preamble.text)
    const keptPrefix = capText(prefix, Math.max(0, budget - questionBytes - 128), escapedBytes)
    const maxBytes = Math.max(0, budget - escapedBytes(keptPrefix))
    const droppedHistory = []
    let fitReminders
    const clippedResults = continuation && options?.attachOversizedResultsOnReuse === true ? new Set() : undefined
    const renderOptions = {
      maxBytes, stats: {}, replay: inlineReplay, droppedHistory, clippedResults,
      aliases: catalog.aliases, previousCalls: convo[lastAsst]?.tool_calls,
      deferReminders: fit => { fitReminders = fit },
    }
    function noteOmittedHistory(deliveredResults) {
      const lastAssistant = messages.findLastIndex(m => canonRole(m.role) === 'assistant')
      for (const m of messages.slice(0, lastAssistant + 1)) {
        if (deliveredResults?.has(m)) continue
        droppedHistory.push(m)
        const role = canonRole(m.role)
        if (role === 'tool' || role === 'function') markClipped(renderOptions.stats, 'toolResults')
        else if (textOf(m.content) || m.tool_calls?.length) markClipped(renderOptions.stats)
      }
    }
    const needsFile = bytes => catalog.required || bytes > maxBytes || bytes >= MIN_OPTIONAL_REPLAY_FILE_BYTES
    function planUpload(results) {
      if (catalog.required) {
        // Reject before upload if even the shortest possible file reference
        // would leave insufficient room for the required, complete question.
        const minimumFile = { type: 'file', name: resultFileName, size: 0, mimeType: 'text/plain',
          path: '', attachmentId: '', contentSha256: '0'.repeat(64) }
        const fileOverhead = Buffer.byteLength(JSON.stringify(minimumFile)) + escapedBytes(resultFileNote(''))
        if (questionBytes + fileOverhead > maxBytes) throw tooLarge()
      }
      return { upload: results }
    }
    function keepResults(results, bytes) {
      const compact = compactReplay(results, maxBytes - bytes)
      if (!containsUserParts(compact, userParts)) markClipped(renderOptions.stats, 'input')
      return compact
    }
    let bodyText
    if (inlineReplay && protectedBytes + HISTORY_HEAD_RESERVE > maxBytes) {
      if (protectedBytes > maxBytes && needsFile(resultBytes)) return planUpload(inlineReplay)
      bodyText = keepResults(inlineReplay, resultBytes)
      noteOmittedHistory(inlineReplay)
    } else {
      bodyText = continuation ? renderDelta(messages, renderOptions) : renderTranscript(messages, '', renderOptions)
      if (clippedResults?.size) {
        // Measure the normal delta first. Only results that would lose content
        // should leave the frame, even when calls complete out of order.
        const results = latestToolResults([convo[lastAsst], ...messages], catalog.aliases)
        const overflow = new Map([...results].filter(([m]) => clippedResults.has(m)))
        // If a very long question also displaced small parallel results,
        // give them another chance inline once the large results move out.
        const small = new Map()
        for (const [m, block] of overflow) {
          if (block.length < MIN_OPTIONAL_REPLAY_FILE_BYTES) small.set(m, block)
        }
        if (small.size && !needsFile(replayBytes(small))) {
          for (const m of small.keys()) overflow.delete(m)
        }
        if (overflow.size) {
          if (resultFile) throw Object.assign(new Error('Remaining tool results do not fit alongside the attachment.'), { status: 413 })
          return planUpload(overflow)
        }
        // A long optional question can crowd out even a two-byte result.
        // A file reference would cost more than keeping that result inline.
        renderOptions.stats = {}
        bodyText = keepResults(results, replayBytes(results))
      }
    }
    if (catalog.required && !containsUserParts(bodyText, userParts)) {
      // At the boundary, reclaim the transcript header and earlier history.
      // Keep current tool results if they accompanied the question.
      renderOptions.stats = {} // only report the version of the transcript we send
      droppedHistory.length = 0
      fitReminders = undefined
      const current = resultFile ? currentMessages.filter(m => !replay.has(m)) : currentMessages
      bodyText = current.every(m => canonRole(m.role) === 'user') ? currentQuestion : renderDelta(current, renderOptions)
      if (escapedBytes(bodyText) > maxBytes || !containsUserParts(bodyText, userParts)) throw tooLarge()
      noteOmittedHistory(resultFile ? replay : undefined)
    }
    finishPayload(tid, payload, turnPrompt, preamble, bodyText, stats, {
      prefix: fileNote + keptPrefix, suffix: imageNote, droppedHistory, fitReminders,
    })
    Object.assign(stats, renderOptions.stats)
    return { payload }
  }

  async function payloadFor(tid, continuation) {
    const imageRoom = UPSTREAM_TEXT_LIMIT - escapedBytes(reservedInstructions) - escapedBytes(promptFor(continuation)) - 1024 - catalog.minimumBytes
    const replay = continuation ? null : latestToolResults(convo, catalog.aliases)
    const history = continuation ? [] : convo.slice(0, lastAsst + 1)
    const resultBytes = replayBytes(replay)
    // A result that already needs a file consumes no inline image budget.
    const inlineReserve = replay && resultBytes <= imageRoom ? Math.min(imageRoom, resultBytes + questionBytes + HISTORY_HEAD_RESERVE) : 0
    const imageBudget = Math.max(0, imageRoom - Math.max(imageReserve, inlineReserve))
    const images = pickImages(currentMessages, imageBudget, { upload: true, history, checked: imageCheck })
    if (images.limit) throw imageLimitError(images.limit)
    if (catalog.required && images.toUpload.length) preparePayload(tid, continuation, images, { entries: [], failed: 0 }, replay)
    const uploaded = await uploadAll(tid, images)
    const { payload, upload } = preparePayload(tid, continuation, images, uploaded, replay)
    if (payload) return payload

    // A Quick thread belongs to one account. Deliver overflow to the target
    // thread's own workspace, including on the retry after an expired thread.
    const session = await accountSession(outpost, options)
    const outpostId = await Promise.resolve(outpost.outpostId?.()).catch(() => '')
    const attachment = await uploadToolResults({
      session, outpostId, threadId: tid, name: resultFileName, text: [...upload.values()].join('\n\n'),
      fetchImpl: options?.fetchImpl, signal,
    })
    const remaining = continuation && { ...continuation, delta: continuation.delta.filter(m => !upload.has(m)) }
    return preparePayload(tid, remaining, images, uploaded, upload, attachment).payload
  }

  let payload
  try {
    payload = await payloadFor(threadId, reuse)
  } catch (error) {
    // No turn was sent. The client can correct and retry on the original thread.
    restoreTaken()
    throw error
  }

  const state = { text: '', reasoning: '', usage: null, calls: [] }
  // Client-tool calls salvaged from Quick's native channel this turn
  // ({name, arguments} — arguments already JSON). Quick discards the stopped
  // step server-side, so the session entry carries these and the NEXT reused
  // turn re-states them before the tool results (see the reuse branch below).
  const salvageCalls = []
  let droppedCall = null
  let omittedParallelCalls = false
  function omitExtraCall() {
    if (body.parallel_tool_calls !== false || !state.calls.length) return false
    omittedParallelCalls = true
    return true
  }

  function emitParsed(r, sources, replay) {
    // r: {text, calls:[{name,arguments}]} — yields normalized items, mutates state.
    const out = []
    const text = r.text ? sources.push(r.text) : ''
    if (text) { state.text += text; out.push({ type: 'text', text }) }
    for (const c of r.calls) {
      if (omitExtraCall()) continue
      const matched = catalog.matchTextName(c.name)
      if (matched === null && !promptSuggestion) {
        throw new QuickWsError('Quick returned an ambiguous client tool name: ' + c.name, { kind: 'tool_choice' })
      }
      const name = matched ?? c.name
      const args = catalog.normalizeArguments(name, c.arguments)
      if (replay.skipCall(name, args)) continue
      if (catalog.named && name !== catalog.named) {
        throw new QuickWsError('Quick returned a different tool than the required ' + catalog.named, { kind: 'tool_choice' })
      }
      if (catalog.required && !matched) {
        throw new QuickWsError('Quick returned an undeclared tool for a required client call.', { kind: 'tool_choice' })
      }
      const id = newCallId()
      state.calls.push({ id, name, wireTail: c.wireTail })
      out.push({ type: 'tool_call', id, name, arguments: JSON.stringify(args) })
    }
    return out
  }

  async function* consume(tid, request) {
    const nativeStop = new AbortController()
    const attemptSignal = AbortSignal.any([turnCtl.signal, nativeStop.signal])
    const parser = tools.length ? createToolCallParser({ captureTail: Boolean(sessions), wrapPatch: catalog.wrapPatch }) : null
    let replay = createToolReplayFilter(returned)
    let messageTextStart = state.text.length
    const sources = createSourcesStripper()
    const parse = text => emitParsed(parser ? parser.push(text) : { text, calls: [] }, sources, replay)
    const parseText = text => parse(replay.push(text))
    // Hold only a possible quota sentence at the start of each assistant
    // message. A null buffer means ordinary deltas have already been emitted.
    let quotaPrefix = ''
    function finishMessage(completeText, terminal) {
      if (quotaPrefix === null) return []
      const text = typeof completeText === 'string' && completeText ? completeText : quotaPrefix
      if (terminal && isQuotaSentence(text)) throw usageLimitError()
      return text ? parseText(text) : []
    }
    // Salvage state for native client-tool calls (see canonClientTool above):
    // tool_ids that produced a call; salvageCalls (runTurn scope) holds them.
    const salvagedIds = new Set()
    let nativeCall = false
    // native client calls started but whose arguments haven't arrived yet —
    // a step can hold several (parallel Edits); stopping on the first
    // tool_result would cut the rest off
    const pendingNative = new Set()
    let hasActivity = false
    let sawReasoning = false
    let sawAnswerOrTool = false
    // End the Quick turn once salvaged calls exist and the model step ends —
    // stopTurn tells Quick to stop (its own stop_generation frame) and the
    // turn signal abort wakes the parked socket.turn waiter so closing the
    // generator can't hang on a silent Quick.
    const endSalvage = () => { stopTurn(tid); nativeStop.abort() }
    for await (const evt of socket.turn(tid, request, { signal: attemptSignal })) {
      if (progressEvent(evt)) bumpWatchdog()
      const t = evt.type
      // These events advance the server's history before any text or tool call
      // necessarily reaches the client. Never restore aliases for its old tail.
      if (TURN_HISTORY_EVENTS.has(t)) {
        hasActivity = true
        taken.length = 0
      }
      const p = evt.payload || {}
      // Count output before filtering text or hiding native tools. A partial
      // tool call can still be in the parser when Quick sends its error.
      if (TURN_TOOL_EVENTS.has(t)) sawAnswerOrTool = true
      if (t === 'message_complete' || t === 'text_complete') {
        sawAnswerOrTool ||= (typeof p.text === 'string' && /\S/.test(p.text)) || Boolean(p.tool_calls?.length)
      }
      if (t === 'text_delta' && typeof p.delta === 'string' && p.delta) {
        sawAnswerOrTool ||= /\S/.test(p.delta)
        let delta = p.delta
        if (quotaPrefix !== null) {
          quotaPrefix += delta
          if (quotaPrefix.length <= MAX_QUOTA_PREFIX) {
            const normalized = normalizeQuotaText(quotaPrefix)
            if (quotaSentences.some(sentence => sentence.startsWith(normalized))) continue
          }
          delta = quotaPrefix
          quotaPrefix = null
        }
        yield* parseText(delta)
      } else if (t === 'thinking_delta' && typeof p.delta === 'string') {
        // Unscoped frames are broadcast to every active thread on this socket.
        sawReasoning ||= (evt.thread_id || p.thread_id) === tid && /\S/.test(p.delta)
        state.reasoning += p.delta
        yield { type: 'reasoning', text: p.delta }
      } else if (t === 'tool_start' && showQuickTools && typeof p.tool_name === 'string' && p.tool_name && !canonClientTool(p.tool_name)) {
        // Quick runs its own tools server-side; surface each one as a
        // reasoning line so long agentic turns don't look dead. Client-tool
        // names are skipped — the salvaged call itself is the surface.
        const note = `\n[Quick: ${p.tool_name}]\n`
        state.reasoning += note
        yield { type: 'reasoning', text: note }
      } else if (t === 'tool_start' && p.tool_id && canonClientTool(p.tool_name)) {
        pendingNative.add(p.tool_id)
      } else if (t === 'tool_arguments') {
        if (p.tool_id) pendingNative.delete(p.tool_id)
        // Native client call: the full args object just arrived. Emit it like
        // a parsed <tool_call>; the step-end stop happens on the next
        // turn_usage (yielded first) or a tool_result for a salvaged id.
        const canon = canonClientTool(p.tool_name)
        const dup = p.tool_id && salvagedIds.has(p.tool_id)
        const input = typeof p.arguments === 'string' ? catalog.wrapPatch(canon, p.arguments) : p.arguments
        if (canon && !dup && input && typeof input === 'object' && !Array.isArray(input)) {
          if (p.tool_id) salvagedIds.add(p.tool_id)
          nativeCall = true
          const args = catalog.normalizeArguments(canon, input)
          if (replay.skipCall(canon, args) || omitExtraCall()) continue
          const id = newCallId()
          state.calls.push({ id, name: canon })
          const serialized = JSON.stringify(args)
          salvageCalls.push({ name: canon, arguments: serialized })
          yield { type: 'tool_call', id, name: canon, arguments: serialized }
        }
      } else if (t === 'tool_result' && salvagedIds.has(p.tool_id)) {
        // Quick finished (or failed) a salvaged call — stop before the
        // model's rewrite step burns another agent turn, unless sibling
        // calls of the same step are still streaming their arguments
        // (turn_usage ends the step either way).
        if (pendingNative.size && !omitExtraCall()) continue
        endSalvage()
        break
      } else if (t === 'turn_usage') {
        const u = usageFrom(p)
        if (u) {
          state.usage = addUsage(state.usage, u)
          options.diagnosticLog?.(usageLogLine(tid, reused, u, stats.truncated))
          yield { type: 'usage', usage: u }
        }
        if (nativeCall) { endSalvage(); break }
      } else if (t === 'message_complete') {
        // The complete frame is also the fallback for a message with no deltas.
        yield* finishMessage(p.text, p.continuation_expected !== true)
        quotaPrefix = ''
      } else if (t === 'message_start') {
        // Quick can emit several assistant messages in a single agent turn.
        yield* parse(replay.end())
        replay = createToolReplayFilter(returned)
        messageTextStart = state.text.length
      } else if (t === 'connected' || t === 'session_established' || t === 'keepalive') {
        // noise
      } else if (t === 'status') {
        const s = p.status || p.message
        // unknown_message_type {received_type:'session_init'}: a server-side
        // status about a frame we never send, seen on every connect with or
        // without an outpostId — noise, not something the user can act on.
        if (s && !/pong|ok|unknown_message_type/i.test(String(s))) yield turnNotice(`[quick] ${s}`)
      } else if (t === 'error') {
        // Error details may live in payload OR at the event's top level;
        // dump the whole event (truncated) when nothing readable is found.
        const detail = p.message || p.reason || p.error || evt.message || evt.reason || evt.error || evt.code
        // Lite accounts can report this generic text when Advanced is gated.
        // It only warrants re-reading this account's flag, never a downgrade by itself.
        if (mode === 'advanced' && !hasActivity && (evt.thread_id || p.thread_id) === tid &&
            detail === 'Something went wrong — please try again.' && !p.code && !evt.code) {
          throw new QuickWsError(detail, { kind: 'check_advanced_access' })
        }
        if (sawReasoning && !sawAnswerOrTool && !attemptSignal.aborted) {
          const summary = 'Quick stopped after reasoning, before returning an answer or calling a client tool.'
          options.diagnosticLog?.(`[aws-quick] thread=${tid.slice(0, 8)} status=502 ${summary}`)
          const cause = typeof detail === 'string' ? detail : detail?.message || detail?.reason || detail?.code || p.code || evt.code
          throw new QuickWsError(cause ? `${summary} ${cause}` : summary, { kind: 'stream' })
        }
        const extra = detail ? '' : ` ${JSON.stringify(evt).slice(0, 400)}`
        throw new QuickWsError(`${detail || `quick ${t}`}${extra}`, { kind: 'stream' })
      }
      // tool_progress, runs_updated, task_list_update, title_generated,
      // session_sync … are agent-internal; Quick executes its own tools, so
      // they don't map to OpenAI tool_calls (tool_start is surfaced above as
      // a reasoning note; tool_arguments/tool_result drive the client-tool
      // salvage above).
    }
    // Some turns end on stream_ended without a final message_complete.
    yield* finishMessage('', true)
    yield* parse(replay.end())
    if (parser) {
      // A locally stopped native tool step can also contain a textual copy of
      // the same call. Only salvage an unclosed text block on a clean finish.
      const tail = parser.end({ recoverUnclosed: !attemptSignal.aborted })
      yield* emitParsed(tail, sources, replay)
      if (tail.dropped && !omitExtraCall() && (!catalog.required || state.calls.length)) {
        droppedCall = { reason: tail.dropped, name: catalog.matchTextName(tail.droppedName) ?? tail.droppedName ?? '' }
        yield turnNotice(tail.dropped === 'unterminated'
          ? '[quick] 模型的工具调用没写完，客户端未执行。下一轮将请求补发完整调用。'
          : '[quick] 工具调用参数不是有效的 JSON，客户端未执行。下一轮将请求更正参数。')
        // A turn that ends with no tool call makes agent clients stop and
        // wait for the user. Hand them a placeholder call to a tool that
        // doesn't exist instead: nothing runs, the client answers with an
        // error result and keeps its loop going (verified with Claude Code),
        // and the next turn tells the model what to resend.
        if (!state.calls.length) {
          const id = newCallId()
          const args = JSON.stringify({ tool: droppedCall.name, reason: tail.dropped })
          state.calls.push({ id, name: INVALID_CALL_TOOL })
          yield { type: 'tool_call', id, name: INVALID_CALL_TOOL, arguments: args }
        }
      }
    }
    const rest = sources.end()
    if (rest) { state.text += rest; yield { type: 'text', text: rest } }
    if (replay.seen && !state.calls.length && !state.text.slice(messageTextStart).trim()) return true
    if (catalog.required && !state.calls.length) {
      throw new QuickWsError('Quick completed the turn without the required client tool call.', { kind: 'tool_choice' })
    }
    if (!promptSuggestion && !state.calls.length && !state.text.trim()) {
      taken.length = 0 // Quick accepted the turn; its previous tail is no longer reliable.
      throw new QuickWsError('Quick ended the turn without an answer or a client tool call.', { kind: 'empty_turn' })
    }
  }

  async function* runOnThread(tid, request) {
    if (!(yield* consume(tid, request))) return
    // The result is already in this Quick thread. A fresh message ID asks for
    // the next action without sending another tool invocation to the client.
    const next = {
      ...base, message_id: crypto.randomUUID(),
      text: 'The client already returned the result of the tool call you just repeated. Continue the original task from that result. Do not repeat the completed call or its arguments.',
    }
    if (searchOff) next.web_search_enabled = false
    setInstructions(next, reservedInstructions, customPrompt)
    const nextStats = {}
    const reminder = catalog.prepare({
      reminder: true, previous: stats.toolCoverage, stats: nextStats,
      maxBytes: UPSTREAM_TEXT_LIMIT - frameBytes(tid, next) - escapedBytes('\n\n'),
    })
    finishPayload(tid, next, customPrompt, reminder, next.text, nextStats)
    if (nextStats.instructionBytesOmitted > (stats.instructionBytesOmitted ?? 0)) {
      markClipped(stats, 'instructions')
      stats.instructionBytesOmitted = nextStats.instructionBytesOmitted
      yield clippingNotice(nextStats, '继续处理已返回的工具结果时，已截短')
    }
    const previousTextLength = state.text.length
    const repeatedAgain = yield* consume(tid, next)
    stats.toolCoverage = nextStats.toolCoverage
    stats.needsToolSpecs = nextStats.needsToolSpecs
    if (repeatedAgain || (!state.calls.length && !state.text.slice(previousTextLength).trim())) {
      throw new QuickWsError('Quick returned no new action or answer after a repeated client tool call.', { kind: 'stream' })
    }
  }

  // Idle watchdog: every Quick event is progress except transport noise
  // (keepalive/ping/pong and ok-status pings). The timer aborts an internal
  // controller linked to the request signal, so socket.turn wakes even when
  // Quick sends nothing at all; watchdogFired distinguishes it from a client
  // abort when translating the error below.
  const idleMs = msOpt(options?.idleTimeoutMs, 300_000)
  const turnCtl = new AbortController()
  const linkRequestAbort = () => turnCtl.abort()
  if (signal) {
    if (signal.aborted) turnCtl.abort()
    else signal.addEventListener('abort', linkRequestAbort, { once: true })
  }
  let watchdogFired = false
  let watchdogTimer = null
  const bumpWatchdog = () => {
    if (!idleMs) return
    if (watchdogTimer) clearTimeout(watchdogTimer)
    watchdogTimer = setTimeout(() => { watchdogFired = true; turnCtl.abort() }, idleMs)
    watchdogTimer.unref?.()
  }
  const progressEvent = (evt) => {
    const t = evt?.type
    if (t === 'keepalive' || t === 'ping' || t === 'pong') return false
    // UI bookkeeping, not generation: a stuck turn keeps emitting these.
    if (t === 'runs_updated' || t === 'task_list_update' || t === 'title_generated' || t === 'session_summary_updated' || t === 'session_sync') return false
    if (t === 'status') {
      const s = evt?.payload?.status || evt?.payload?.message || ''
      if (/pong|ok/i.test(String(s))) return false
    }
    return true
  }
  // Quick's own stop message (the frame the desktop sends on stop): socket.stop
  // sends it AND arms the per-thread settle window, so the next turn() on this
  // thread waits out Quick's stale terminal-event tail instead of losing its
  // user_message. Covers watchdog timeout, client abort and tool salvage.
  const stopTurn = (tid) => {
    try { socket.stop(tid) } catch {}
  }
  // Translate a watchdog/client abort into the error the caller should see;
  // returns null for ordinary turn errors (which may still hit the retry).
  const turnTermination = (e, tid) => {
    if (watchdogFired) {
      stopTurn(tid)
      return new QuickWsError(`Quick 已 ${idleMs / 1000}s 没有进展，已中止本轮 (idleTimeoutMs)`, { kind: 'timeout' })
    }
    if (signal?.aborted || e?.kind === 'abort') {
      stopTurn(tid)
      // A queued upstream failure can race the client's abort.
      return e?.kind === 'abort' ? e : new QuickWsError('aborted', { kind: 'abort' })
    }
    return null
  }
  function clippingNotice(details = stats, prefix = '为适应 Quick 的消息长度限制，已截短') {
    const instruction = details.instructionBytesOmitted ? '系统指令（省略 ' + details.instructionBytesOmitted + ' 字节）' : '系统指令'
    const parts = [details.instructions && instruction, details.history && '对话历史', details.reminders && '较早的系统提醒',
      details.input && '本轮用户消息', details.toolResults && '工具结果'].filter(Boolean)
    return turnNotice(prefix + parts.join('、') + '。')
  }
  let turnOk = false
  try {
    yield { type: 'meta', threadId, reused, mode }
    if (!promptSuggestion && stats.truncated) yield clippingNotice()
    bumpWatchdog()
    const turn = runOnThread(threadId, payload)
    if (promptSuggestion) {
      // Quick can decline after sending deltas. Claude's optional suggestion
      // accepts a single final text or silence and never executes client tools.
      for await (const item of turn) {
        if (item.type === 'usage') yield item
      }
      if (state.text && !state.calls.length) yield { type: 'text', text: state.text }
      return
    }
    yield* turn
    turnOk = true
  } catch (e) {
    const term = turnTermination(e, threadId)
    if (term) throw term
    if (promptSuggestion && e?.kind === 'guardrail') {
      options.diagnosticLog?.(`[aws-quick] prompt suggestion declined thread=${threadId.slice(0, 8)}`)
      return
    }
    if (!taken.length || e?.kind !== 'missing_thread') throw e
    // Quick rejected the continuation before generation because the thread is
    // gone. Replay the full transcript once on a fresh thread. Uploaded files live
    // in the dead thread's workspace, so they are delivered again for `fresh`.
    const fresh = crypto.randomUUID()
    taken.length = 0 // Quick discarded the old thread. Its aliases expire with it.
    clearTimeout(watchdogTimer)
    payload = await payloadFor(fresh)
    state.text = ''
    state.reasoning = ''
    state.usage = null
    state.calls = []
    salvageCalls.length = 0
    droppedCall = null
    omittedParallelCalls = false
    threadId = fresh
    reused = false
    yield { type: 'meta', threadId: fresh, reused: false, mode }
    if (stats.truncated) yield clippingNotice()
    bumpWatchdog()
    try {
      yield* runOnThread(fresh, payload)
      turnOk = true
    } catch (e2) {
      const term2 = turnTermination(e2, fresh)
      if (term2) throw term2
      throw e2
    }
  } finally {
    if (watchdogTimer) clearTimeout(watchdogTimer)
    signal?.removeEventListener?.('abort', linkRequestAbort)
    // errors, watchdog and client cancels (generator return) all land here
    if (!turnOk && sessions) restoreTaken()
  }

  // Report the catalog on the successful attempt. Both response formats use
  // these deltas, and the session hash must match the text the client echoes.
  let catalogNotice
  if (stats.toolNotice) {
    const format = body.response_format?.type
    if (format === 'json_object' || format === 'json_schema') {
      const text = (state.reasoning ? '\n\n' : '') + stats.toolNotice
      state.reasoning += text
      catalogNotice = { type: 'reasoning', text }
    } else {
      const text = (state.text ? '\n\n' : '') + '> ' + stats.toolNotice
      state.text += text
      catalogNotice = { type: 'text', text }
    }
  }

  // Remember where this conversation stands for the next request.
  if (sessions && (state.text || state.calls.length)) {
    const reply = replyMessage(state.text, state.calls)
    const key = extendHash(hashes[convo.length], reply)
    // salvageCalls ride the entry so the next reused turn can re-state the
    // interrupted call (memory only — the file store keeps hashes + threadIds,
    // never message content, so a reloaded entry simply lacks the prefix).
    const saved = { threadId, imageKey: imageHistoryKey(convo), schemaHashes: catalog.schemaHashes, toolCoverage: stats.toolCoverage }
    const wireTails = state.calls.filter(c => c.wireTail).map(c => [c.id, c.wireTail])
    if (wireTails.length) saved.wireTails = Object.fromEntries(wireTails)
    if (salvageCalls.length) saved.salvageCalls = salvageCalls
    if (droppedCall) saved.droppedCall = droppedCall
    if (omittedParallelCalls) saved.omittedParallelCalls = true
    if (stats.needsToolSpecs) saved.needsToolSpecs = true
    const replyKey = replyAnchor(scope, reply)
    sessions.set(key, {
      replyKey,
      tailKey: tailAnchor(scope, convo.slice(-3)),
      ...saved,
    })
    // Session-keyed entry self-perpetuates: rewritten every turn so the
    // fallback survives however much the client rewrites its history.
    if (sessionKey) sessions.set(`sess:${scope}:${sessionKey}`, { ...saved, replyKey, callIds: state.calls.map(c => c.id) })
  } else if (sessions) restoreTaken()
  if (catalogNotice) yield catalogNotice
  yield { type: 'done', threadId, text: state.text, reasoning: state.reasoning, usage: state.usage }
}

function makeId(threadId) {
  return `chatcmpl-quick-${threadId?.slice(0, 8) ?? 'x'}-${Date.now().toString(36)}`
}

/**
 * @param {object} p
 * @param {object} p.body       parsed Chat Completions request
 * @param {object} p.outpostMgr createOutpostManager() result
 * @param {object} [p.sessions] session store (lib/sessions.mjs)
 * @param {object} [p.options]  plugin options
 * @param {string} [p.effortHeader] X-Magpie-Effort style header value
 * @param {AbortSignal} [p.signal]
 */
export async function handleChatCompletions({ body, outpostMgr, sessions, options, effortHeader, signal }) {
  if (!body || typeof body !== 'object') return errorResponse(400, 'request body must be JSON', 'invalid_request_error')
  if (!Array.isArray(body.messages) || !body.messages.length) {
    return errorResponse(400, 'messages is required', 'invalid_request_error')
  }
  if (body.messages.some(m => !m || typeof m !== 'object')) {
    return errorResponse(400, 'each message must be an object', 'invalid_request_error')
  }
  let model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : 'smart'
  const messages = body.messages
  const systemText = messages.filter(m => m.role === 'system' || m.role === 'developer').map(m => textOf(m.content)).join('\n\n')
  const mode = modeFor(model)
  const effort = effortFor(effortHeader, body)
  const base = {
    message_id: crypto.randomUUID(), agent_mode: mode,
    user_timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    user_locale: (Intl.DateTimeFormat().resolvedOptions().locale || 'en-US').replace('_', '-'),
  }
  if (effort) base.thinking_effort = effort
  if (options?.chatAgentId) base.chat_agent_id = options.chatAgentId
  let review
  if (isPermissionReview(systemText, messages, body.tools)) {
    const threadId = crypto.randomUUID()
    try {
      review = { threadId, payload: prepareReview(messages, systemText, base, threadId) }
    } catch (err) {
      return errorResponse(err.status ?? 422, err.message, 'invalid_request_error')
    }
  }
  const imageCheck = options?.rejectOversizedImages === true && !review ? checkImageUploads(messages) : null
  if (imageCheck?.limit) return failureResponse(imageLimitError(imageCheck.limit))
  // Both entry points can outlive a desktop sign-in. Bypass the local
  // session cache once per turn, even when the previous token is still valid.
  // Direct backends already load their credentials in ensure().
  let ensured
  const getOutpost = () => ensured ??= outpostMgr.ensure()
  if (options?.accountPrefix) {
    try {
      const backend = await getOutpost()
      const session = await backend.session({ fresh: !backend.direct })
      const account = accountBinding(session)
      options = {
        ...options, boundAccount: account, actorArn: loginActor(session),
        identity: options.accountPrefix + '|' + account,
      }
    } catch (e) {
      return failureResponse(e)
    }
  }
  if (!review && options?.actorArn && isClaudeCaller(options.callerAgent)) {
    const id = options.claudeChatAgentIds?.[options.actorArn]
    if (typeof id === 'string' && id.trim()) base.chat_agent_id = id.trim()
  }
  const quotaIdentity = options?.identity || outpostMgr
  const quotaSession = async () => accountSession(await getOutpost(), options)
  const cooldown = await checkQuotaCooldown(quotaIdentity, quotaSession, options?.fetchImpl)
  if (cooldown) return quotaResponse(cooldown)
  let outpost
  try {
    outpost = await getOutpost()
  } catch (e) {
    return failureResponse(e)
  }
  options = {
    ...options,
    log: bestEffortLogger(options?.log),
    diagnosticLog: bestEffortLogger(options?.diagnosticLog ?? options?.log),
  }
  let socket
  try {
    // Direct handler callers supply their own identity. Also guard any
    // upload they opt into against a sign-in change during preparation.
    if (!options.accountPrefix && options.attachOversizedResultsOnReuse === true) {
      const session = await outpost.session()
      const account = quickAccount(session)
      if (account) options.identity = (options.identity || 'local') + '|' + account
      options.boundAccount = accountBinding(session)
    }
    socket = await socketFor(outpost, options)
  } catch (e) {
    return failureResponse(e)
  }

  // A host can discard a response body without aborting its original request.
  // Wake the active Quick turn in either case, including during a silent wait.
  const bodyAbort = body.stream ? new AbortController() : null
  if (bodyAbort) signal = signal ? AbortSignal.any([signal, bodyAbort.signal]) : bodyAbort.signal
  // A background suggestion can overlap the next real turn. Keep it out of
  // both the claim and the save paths so the foreground thread stays available.
  const promptSuggestion = !review && isClaudePromptSuggestion(options.callerAgent, messages)
  const turnArgs = {
    outpost, socket, body, systemText, base, review, imageCheck,
    sessions: promptSuggestion ? undefined : sessions, promptSuggestion, options, signal,
  }
  const pre = []
  let sentChunk = false
  // An anonymous local login must share settings only on its own socket,
  // even if a different outpost presents the same tenant and token.
  const account = options.accountPrefix && !options.actorArn && !outpost.direct ? socket : quotaIdentity
  let initialAccess
  async function* advancedTurn() {
    if (await (initialAccess ?? advancedModeEnabled(account, socket, signal)) !== false) {
      try {
        yield* runTurn(turnArgs)
        return
      } catch (err) {
        if (err.kind !== 'check_advanced_access' || sentChunk) throw err
        const enabled = await advancedModeEnabled(account, socket, signal, true)
        if (enabled !== false || sentChunk) throw err
        pre.length = 0 // discard any buffered notices from the rejected attempt
      }
    }
    // Rebuild under the Smart session scope, preserving original client history.
    model = 'smart'
    options.diagnosticLog?.('[aws-quick] requested=advanced effective=smart (account settings)')
    yield* runTurn({ ...turnArgs, base: { ...base, agent_mode: model },
      review: review && { ...review, payload: { ...review.payload, agent_mode: model } } })
  }
  const it = mode === 'advanced' ? advancedTurn() : runTurn(turnArgs)

  // Pull up to the first real output before answering so auth/session failures
  // surface as real HTTP statuses (magpie marks the account on 401, fails over
  // on 429/5xx) instead of a 200 stream that dies immediately. For streaming,
  // headerWaitMs caps that wait: agentic turns can sit silent while Quick runs
  // its own tools, and the gateway only waits so long for response headers.
  // pull() keeps at most one it.next() in flight — after the deadline the same
  // pending promise is what items awaits, never a second next() call.
  const headerWaitMs = msOpt(options?.headerWaitMs, 10_000)
  let done = false
  let meta
  let leadingWhitespace = 0
  let pendingNext = null
  const fail = error => {
    // Covers early HTTP errors and failures after SSE headers were sent.
    if (error?.kind === 'quota') markQuotaExhausted(quotaIdentity, quotaSession, options?.fetchImpl)
    throw error
  }
  const pull = () => {
    if (!pendingNext) pendingNext = it.next().catch(fail)
    return pendingNext
  }
  try {
    // Only mixed batches near a limit need the actual mode's inline budget.
    // Don't commit SSE headers while that selection is waiting on settings.
    if (body.stream && mode === 'advanced' && imageCheck?.needsBudget) {
      initialAccess = advancedModeEnabled(account, socket, signal)
      await initialAccess.catch(fail)
    }
    let giveUpAt
    for (;;) {
      let r
      if (body.stream && headerWaitMs > 0) {
        const now = Date.now()
        giveUpAt ??= now + headerWaitMs
        const remaining = giveUpAt - now
        if (remaining <= 0) break
        let timer
        const timedOut = new Promise((res) => { timer = setTimeout(() => res(HDR_WAIT), remaining) })
        try { r = await Promise.race([pull(), timedOut]) }
        finally { clearTimeout(timer) }
        if (r === HDR_WAIT) break
      } else {
        r = await pull()
      }
      // Consume this result now. A deadline break above leaves it for items,
      // even if it settles while the buffered notices are being emitted.
      pendingNext = null
      if (r.done) { done = true; break }
      if (r.value.type === 'meta') {
        pre.length = 0 // discard diagnostics from a superseded pre-output attempt
        leadingWhitespace = 0
        meta = r.value
        continue
      }
      pre.push(r.value)
      if (r.value.notice || r.value.type === 'usage') continue
      if (r.value.type === 'text' && !r.value.text.trim()) {
        leadingWhitespace += r.value.text.length
        if (leadingWhitespace <= MAX_QUOTA_PREFIX) continue
      }
      break
    }
  } catch (e) {
    return failureResponse(e)
  }
  const items = (async function* () {
    yield* pre
    if (done) return
    for (;;) {
      const r = await pull()
      pendingNext = null
      if (r.done) return
      yield r.value
    }
  })()

  const created = Math.floor(Date.now() / 1000)
  let id = makeId(meta?.threadId)

  if (!body.stream) {
    let text = ''
    let reasoning = ''
    const calls = []
    let usage
    try {
      for await (const o of items) {
        if (o.type === 'text') text += o.text
        else if (o.type === 'reasoning') reasoning += o.text
        else if (o.type === 'tool_call') calls.push({ id: o.id, type: 'function', function: { name: o.name, arguments: o.arguments } })
        else if (o.type === 'usage') usage = addUsage(usage, o.usage)
      }
    } catch (e) {
      return failureResponse(e)
    }
    const message = { role: 'assistant', content: text }
    if (reasoning) message.reasoning_content = reasoning
    if (calls.length) message.tool_calls = calls
    return new Response(
      JSON.stringify({
        id, object: 'chat.completion', created, model,
        choices: [{ index: 0, message, finish_reason: calls.length ? 'tool_calls' : 'stop' }],
        usage: usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }

  const enc = new TextEncoder()
  const includeUsage = !!body.stream_options?.include_usage
  const keepaliveMs = Math.min(msOpt(options?.sseKeepaliveMs, 15_000), 2_147_483_647)
  let keepaliveTimer
  const stream = new ReadableStream({
    async start(controller) {
      const write = data => {
        if (bodyAbort.signal.aborted) return
        controller.enqueue(enc.encode(data))
        keepaliveTimer?.refresh?.()
      }
      if (keepaliveMs > 0) {
        keepaliveTimer = setInterval(() => write(': keepalive\n\n'), keepaliveMs)
        keepaliveTimer.unref?.()
      }
      const send = (obj) => write(`data: ${JSON.stringify(obj)}\n\n`)
      const chunk = (delta, finish = null) => send({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish }] })
      const role = () => {
        if (!sentChunk) {
          sentChunk = true
          chunk({ role: 'assistant', content: '' })
        }
      }
      let toolIndex = 0
      let usage
      try {
        for await (const o of items) {
          if (o.type === 'meta' && !sentChunk) id = makeId(o.threadId)
          if (o.type === 'text') {
            role()
            chunk({ content: o.text })
          } else if (o.type === 'reasoning') {
            role()
            chunk({ reasoning_content: o.text })
          } else if (o.type === 'tool_call') {
            role()
            chunk({ tool_calls: [{ index: toolIndex++, id: o.id, type: 'function', function: { name: o.name, arguments: o.arguments } }] })
          } else if (o.type === 'usage') usage = addUsage(usage, o.usage)
        }
        role()
        chunk({}, toolIndex > 0 ? 'tool_calls' : 'stop')
        if (includeUsage) send({ id, object: 'chat.completion.chunk', created, model, choices: [], usage: usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })
      } catch (e) {
        send({ error: { message: e?.message ?? String(e), type: errorType(e), code: e?.clientCode ?? httpStatus(e) } })
      } finally {
        write('data: [DONE]\n\n')
        clearInterval(keepaliveTimer)
        if (!bodyAbort.signal.aborted) controller.close()
      }
    },
    cancel() {
      clearInterval(keepaliveTimer)
      bodyAbort.abort()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' },
  })
}

/** /v1/models in OpenAI shape. */
export function handleModels() {
  return new Response(JSON.stringify({ object: 'list', data: MODELS }), {
    headers: { 'content-type': 'application/json' },
  })
}

export { AGENT_MODES }
