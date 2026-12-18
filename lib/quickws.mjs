// Amazon Quick chat bidi WebSocket client (social/AIDP transport).
//
// Wire protocol (reverse-engineered from the desktop renderer, v1.2.4660):
//   URL: wss://<ws_host>/streaming/quickwork-chat-bidirectional-stream
//        ?surfaceType=<surface>&token=<id_token>&outpostId=<id>
//        &workingSessionId=<uuid>&channel=<beta|prod>
//   out: binary frame = UTF8 JSON {"eventType":"rawInputEvent",
//        "payload":{"payload":base64(utf8({"type":…,"payload":{…}}))}}
//   in:  AWS event-stream frames; :event-type=rawOutputEvent,
//        body = JSON {"payload":base64(utf8({"type":…,"thread_id":…,"payload":{…}}))}
//
// Events observed: session_established, connected, status, message_start,
// text_delta, thinking_delta, turn_usage, text_complete, message_complete,
// task_list_update, runs_updated, title_generated, keepalive.
const te = new TextEncoder()
const td = new TextDecoder()

// ---- AWS event-stream framing (port of the app's esDrain) ----
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let j = 0; j < 8; j++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    t[i] = c >>> 0
  }
  return t
})()
function crc32(data) {
  let crc = 0xffffffff
  for (let i = 0; i < data.length; i++) crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}
const HV = { BOOL_TRUE: 0, BOOL_FALSE: 1, BYTE: 2, SHORT: 3, INT: 4, LONG: 5, BYTES: 6, STRING: 7, TIMESTAMP: 8, UUID: 9 }

function esDrain(buffer) {
  const messages = []
  const n = buffer.length
  let pos = 0
  while (pos + 16 <= n) {
    const view = new DataView(buffer.buffer, buffer.byteOffset + pos)
    const totalLen = view.getUint32(0, false)
    if (totalLen < 16 || totalLen > 16 * 1024 * 1024) { pos += 1; continue }
    if (pos + totalLen > n) break
    const headersLen = view.getUint32(4, false)
    const hstart = pos + 12
    const hend = hstart + headersLen
    const headers = {}
    let j = hstart
    try {
      while (j < hend) {
        const nl = buffer[j++]
        const name = td.decode(buffer.slice(j, j + nl)); j += nl
        const vt = buffer[j++]
        if (vt === HV.BOOL_TRUE) headers[name] = true
        else if (vt === HV.BOOL_FALSE) headers[name] = false
        else if (vt === HV.BYTE) { headers[name] = buffer[j]; j += 1 }
        else if (vt === HV.SHORT) { headers[name] = (buffer[j] << 8) | buffer[j + 1]; j += 2 }
        else if (vt === HV.INT) { headers[name] = new DataView(buffer.buffer, buffer.byteOffset + j).getUint32(0, false); j += 4 }
        else if (vt === HV.LONG || vt === HV.TIMESTAMP) {
          let v = 0; for (let k = 0; k < 8; k++) v = v * 256 + buffer[j + k]
          headers[name] = v; j += 8
        } else if (vt === HV.BYTES || vt === HV.STRING) {
          const l = (buffer[j] << 8) | buffer[j + 1]; j += 2
          const raw = buffer.slice(j, j + l); j += l
          headers[name] = vt === HV.STRING ? td.decode(raw) : raw
        } else if (vt === HV.UUID) { headers[name] = buffer.slice(j, j + 16); j += 16 }
        else break
      }
      const payload = buffer.slice(hend, pos + totalLen - 4)
      messages.push({ headers, payload })
    } catch { /* malformed — skip */ }
    pos += totalLen
  }
  return { messages, consumed: pos }
}

const b64e = (s) => Buffer.from(s, 'utf8').toString('base64')
const b64d = (s) => Buffer.from(s, 'base64').toString('utf8')

function wrapEvent(innerJson) {
  return te.encode(JSON.stringify({ eventType: 'rawInputEvent', payload: { payload: b64e(innerJson) } }))
}

export class QuickWsError extends Error {
  constructor(message, { code, kind } = {}) {
    super(message)
    this.name = 'QuickWsError'
    this.code = code
    this.kind = kind || 'ws'
  }
}

const failureFields = ['error_type', 'errorType', 'failure_type', 'failureType', 'code', 'reason', 'error', 'type']

function isUsageLimitEvent(evt) {
  return [evt, evt.payload, evt.error, evt.payload?.error].some(detail =>
    failureFields.some(key => detail?.[key] === 'usage_limit'))
}

// Only failure frames can establish a rejection. A normal reply may quote
// the entire warning, including when it arrives in several text deltas.
function rejectionMessage(evt) {
  const p = evt.payload ?? {}
  const messages = [p.message, evt.message, p.reason, evt.reason, p.error, evt.error, p.error?.message, evt.error?.message]
    .filter(s => typeof s === 'string' && s.trim())
  if (evt.type === 'guardrail_blocked') return messages[0] || 'Quick blocked this content.'
  return messages.find(s => /^That content did not pass our automated check\./i.test(s.trimStart()))
}

// Recognize an expired conversation only from a thread-specific error. An
// expired login session, an arbitrary 404, or a tool's error is not evidence.
function isMissingThreadError(evt, threadId) {
  const details = [evt, evt.payload, evt.error, evt.payload?.error].filter(Boolean)
  const codeFields = ['code', 'errorCode', 'error_code', 'errorType', 'error_type', 'failureType', 'failure_type', 'type']
  const codes = details.flatMap(d => codeFields.map(field => d[field])).filter(v => typeof v === 'string')
    .map(v => v.replace(/[-_]/g, '').toLowerCase())
  const missing = /^(?:thread(?:notfound|expired)|(?:unknown|nosuch)thread)(?:error|exception)?$/
  const generic = /^(?:error|apierror|(?:resource)?notfound(?:exception)?|404)$/
  if (codes.some(c => !missing.test(c) && !generic.test(c))) return false
  if (codes.some(c => missing.test(c))) return true
  // Only strip the identifier of the thread we actually requested.
  return details.some(d => [d.message, d.reason, d.error].some(value => {
    if (typeof value !== 'string') return false
    const message = value.replaceAll(threadId, '').trim().replace(/\s+/g, ' ')
    return /^(?:(?:the |this )?thread (?:not found|was not found|does not exist|(?:has |is )?expired)|(?:unknown|no such) thread)[:.!]?$/i.test(message)
  }))
}

export function usageLimitError() {
  return new QuickWsError('Amazon Quick usage limit reached for this account.', { kind: 'quota', code: 'usage_limit' })
}

const PING_MS = 25_000
const CONNECT_TIMEOUT_MS = 30_000
// After stop_generation Quick keeps flushing the stopped turn's terminal
// events for a few hundred ms (verified live); a user_message sent inside
// that window is lost server-side. turn() waits for the first terminal
// event for the thread — or this cap — before sending the next message.
const STOP_SETTLE_MS = 3_000
// The settle ends on the FIRST stale terminal; the rest of the tail can
// trail it by a few hundred ms. A turn starting this soon after a settle
// still filters terminal events until it shows real generation.
const STALE_TAIL_MS = 1_500
const TERMINAL_EVENTS = new Set(['text_complete', 'message_complete', 'turn_aborted', 'stream_ended', 'error'])
// Events that can only come from NEW generation on the thread — used to
// re-arm terminal filtering after a stop-settle (a stopped turn's tail can
// only be terminal events, never these).
const TURN_ACTIVITY = new Set(['message_start', 'text_delta', 'thinking_delta', 'tool_start', 'tool_arguments'])

/**
 * One bidi socket, multiplexed across threads by thread_id.
 * Events are dispatched to per-thread waiters registered via turn().
 */
export class QuickSocket {
  /**
   * @param {object} opts
   * @param {Function} opts.getSession async () => sncs-session object (fresh token)
   * @param {string} opts.outpostId device/outpost id
   * @param {object} [opts.extra] surfaceType/appVersion/channel overrides
   * @param {Function} [opts.log]
   * @param {Function} [opts.diagnosticLog] failure-isolated metadata logger
   */
  constructor({ getSession, outpostId, extra = {}, log = () => {}, diagnosticLog }) {
    this.getSession = getSession
    this.outpostId = outpostId
    this.extra = extra
    this.log = log
    this.diagnosticLog = diagnosticLog
    this.ws = null
    this.buf = new Uint8Array(0)
    this.settingsRequests = new Map()
    this.nextSettingsId = 0
    this.waiters = new Map() // threadId -> {resolve events queue}
    this.settling = new Map() // threadId -> {promise, resolve, timer} after stop()
    this.settledAt = new Map() // threadId -> when its last settle ended
    this.connecting = null
    this.closed = false
    this.lastActivity = 0
  }

  async connect() {
    if (this.closed) throw new QuickWsError('closed')
    if (this.connecting) return this.connecting
    if (this.ws?.readyState === 1) return
    if (this.ws) this._disconnect(new QuickWsError('socket closing'))

    // One promise spans token lookup, WebSocket open and the Quick session
    // acknowledgement. A disconnect can interrupt any of these phases.
    const attempt = Promise.withResolvers()
    this.connecting = attempt.promise
    this._connectFail = attempt.reject
    this._connect(attempt).catch(attempt.reject)
    try {
      await attempt.promise
      if (this.connecting !== attempt.promise) throw new QuickWsError('socket replaced')
      this._startPing()
      this.log('[ws] open')
    } catch (err) {
      if (this.connecting === attempt.promise) this._disconnect(err)
      throw err
    } finally {
      clearTimeout(attempt.timer)
      if (this.connecting === attempt.promise) {
        this.connecting = this._connectFail = this._sessionAck = null
      }
    }
  }

  async _connect(attempt) {
    const sess = await this.getSession()
    if (this.connecting !== attempt.promise) return
    if (!sess?.ws_host || !sess?.id_token) throw new QuickWsError('sncs-session 缺少 ws_host/id_token', { kind: 'auth' })
    // ws_host is normally a bare hostname (→ wss); tests/local gateways may hand
    // us a full ws:// or wss:// base already.
    const base = /^wss?:\/\//.test(sess.ws_host) ? sess.ws_host.replace(/\/+$/, '') : `wss://${sess.ws_host}`
    const surface = this.extra.surfaceType || 'QUICK_WORK_DESKTOP_WINDOWS'
    // The desktop client always stamps its channel; prod is the safe default.
    const channel = this.extra.channel ?? 'prod'
    const url =
      `${base}/streaming/quickwork-chat-bidirectional-stream` +
      `?surfaceType=${encodeURIComponent(surface)}` +
      `&token=${encodeURIComponent(sess.id_token)}` +
      // outpostId is omitted for OAuth-provisioned sessions (no local outpost)
      (this.outpostId ? `&outpostId=${encodeURIComponent(this.outpostId)}` : '') +
      `&workingSessionId=${encodeURIComponent(crypto.randomUUID())}` +
      (channel ? `&channel=${encodeURIComponent(channel)}` : '') +
      (this.extra.agentRuntimeArnOverride ? `&agentRuntimeArnOverride=${encodeURIComponent(this.extra.agentRuntimeArnOverride)}` : '')
    this.log(`[ws] connecting wss://${sess.ws_host}/…`)
    const ws = new WebSocket(url)
    ws.binaryType = 'arraybuffer'
    this.ws = ws
    this.buf = new Uint8Array(0)

    const timeout = () => attempt.reject(new QuickWsError('WebSocket 连接超时', { kind: 'timeout' }))
    attempt.timer = setTimeout(timeout, CONNECT_TIMEOUT_MS)
    ws.onopen = () => {
      if (this.ws !== ws) return
      clearTimeout(attempt.timer)
      // A transport that is open but never acknowledges session_connect
      // can drop user_message. Leave the next turn a clean socket to try.
      attempt.timer = setTimeout(timeout, 8000)
      this._sessionAck = attempt.resolve
      try {
        this._sendRaw({ type: 'session_connect', payload: { actor_id: sess.actor_arn || '', surfaceType: surface, outpostId: this.outpostId, appVersion: this.extra.appVersion || '1.2.4660' } })
      } catch (err) { attempt.reject(err) }
    }
    ws.onerror = () => {
      if (this.ws === ws) this._disconnect(new QuickWsError('WebSocket 连接失败'))
    }
    ws.onclose = e => {
      if (this.ws === ws) this._disconnect(new QuickWsError('socket closed ' + e.code, { code: e.code }))
    }
    ws.onmessage = ev => { if (this.ws === ws) this._onFrame(ev) }
  }

  _startPing() {
    this._pingTimer = setInterval(() => {
      try { this._sendRaw({ type: 'ping', payload: { timestamp: Date.now() } }) } catch {}
    }, PING_MS)
    this._pingTimer.unref?.()
  }

  _stopPing() {
    if (this._pingTimer) { clearInterval(this._pingTimer); this._pingTimer = null }
  }

  _sendRaw(obj) {
    if (!this.ws || this.ws.readyState !== 1) throw new QuickWsError('socket not open', { kind: 'ws' })
    this.ws.send(wrapEvent(JSON.stringify(obj)))
  }

  send(obj) { this._sendRaw(obj) }

  // The desktop asks for settings before selecting Advanced. Match the reply
  // to this request; a missing flag or an unready identity is unknown.
  async readAdvancedMode() {
    await this.connect()
    const id = ++this.nextSettingsId
    const result = Promise.withResolvers()
    this.settingsRequests.set(id, result.resolve)
    const timer = setTimeout(() => result.resolve(undefined), 1500)
    try {
      this.send({ type: 'get_settings', payload: { settingsRequestId: id } })
      return await result.promise
    } finally {
      clearTimeout(timer)
      this.settingsRequests.delete(id)
    }
  }

  _onFrame(ev) {
    try {
      const data = typeof ev.data === 'string'
        ? te.encode(ev.data)
        : ev.data instanceof ArrayBuffer
          ? new Uint8Array(ev.data)
          : ArrayBuffer.isView(ev.data)
            ? new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength)
            : new Uint8Array(ev.data?.buffer ?? ev.data)
      const merged = new Uint8Array(this.buf.length + data.length)
      merged.set(this.buf); merged.set(data, this.buf.length)
      const { messages, consumed } = esDrain(merged)
      this.buf = merged.slice(consumed)
      for (const m of messages) this._onEsMessage(m)
    } catch (e) {
      this.log(`[ws] frame decode error: ${e.message}`)
    }
  }

  _onEsMessage(m) {
    const mt = m.headers[':message-type']
    if (mt === 'error' || mt === 'exception') {
      const code = m.headers[':error-code'] || m.headers[':exception-type'] || 'error'
      const msg = m.headers[':error-message'] || td.decode(m.payload).slice(0, 300)
      this.log(`[ws] error frame ${code}: ${msg}`)
      this._dispatch({ type: 'error', code: String(code), message: String(msg).slice(0, 500) })
      return
    }
    if (m.headers[':event-type'] !== 'rawOutputEvent' || m.payload.length === 0) return
    let outer
    try { outer = JSON.parse(td.decode(m.payload)) } catch { return }
    const inner = outer?.payload ? b64d(outer.payload) : null
    if (!inner) return
    let evt
    try { evt = JSON.parse(inner) } catch { return }
    this._dispatch(evt)
  }

  _dispatch(evt) {
    if (evt.type === 'settings') {
      const p = evt.payload
      const enabled = p?.advanced_mode_enabled
      this.settingsRequests.get(p?.settingsRequestId)?.(typeof enabled === 'boolean' && p.flag_identity?.ready !== false ? enabled : undefined)
      return
    }
    if ((evt.type === 'session_established' || evt.type === 'connected') && this._sessionAck) {
      this._sessionAck()
    }
    // Handshake-phase errors have no thread waiters yet — fail connect() instead
    // of broadcasting into the void.
    if (evt.type === 'error' && this._connectFail) {
      const error = isUsageLimitEvent(evt)
        ? usageLimitError()
        : new QuickWsError(evt.message || `connect ${evt.code || 'error'}`, { kind: 'stream', code: evt.code })
      this._connectFail(error)
      return
    }
    // Route by thread_id — top-level, or inside the payload for status events
    // like runs_updated / task_list_update (PROTOCOL §4.3). Only events with
    // neither go to all waiters (session-level).
    const tid = evt.thread_id || evt.payload?.thread_id || ''
    // Recap updates also arrive while idle and can refer to a background
    // session. Record the wire identity once before dispatching to waiters.
    if (evt.type === 'session_summary_updated' && this.diagnosticLog) {
      const id = [evt.payload?.session_id, evt.thread_id, evt.payload?.thread_id]
        .find(value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value))
      this.diagnosticLog('[aws-quick] session summary updated thread=' + (id?.slice(0, 8) ?? 'unknown'))
    }
    if (tid) {
      // A terminal event for a settling thread ends the wait — it is also
      // dropped below when no waiter is registered (the stopped turn's tail).
      if (TERMINAL_EVENTS.has(evt.type) && this.settling.has(tid)) this._settleDone(tid)
      const w = this.waiters.get(tid)
      if (w) w.push(evt)
      return
    }
    for (const w of this.waiters.values()) w.push(evt)
  }

  _failAll(err) {
    for (const resolve of this.settingsRequests.values()) resolve(undefined)
    this.settingsRequests.clear()
    for (const w of this.waiters.values()) w.fail(err)
    this.waiters.clear()
    // The socket is gone — no terminal event can arrive, so don't make the
    // next turn() sit out the whole settle window.
    for (const tid of [...this.settling.keys()]) this._settleDone(tid)
  }

  /**
   * Send Quick's own stop_generation frame for threadId (best effort) and
   * arm the settle window described at STOP_SETTLE_MS: resolves on the
   * first terminal event for that thread, or after the timeout.
   * @returns {Promise<void>} the settle promise
   */
  stop(threadId) {
    try { this.send({ type: 'stop_generation', payload: { thread_id: threadId } }) } catch {}
    if (!threadId || this.settling.has(threadId)) return this.settling.get(threadId)?.promise
    let resolve
    const promise = new Promise((r) => { resolve = r })
    const timer = setTimeout(() => this._settleDone(threadId), STOP_SETTLE_MS)
    timer.unref?.()
    this.settling.set(threadId, { promise, resolve, timer })
    return promise
  }

  _settleDone(threadId) {
    const s = this.settling.get(threadId)
    if (!s) return
    clearTimeout(s.timer)
    this.settling.delete(threadId)
    this.settledAt.set(threadId, Date.now())
    s.resolve()
  }

  /**
   * Run one chat turn on threadId; sends {type:'user_message'} then yields every
   * decoded event routed to that thread until a terminal event
   * (message_complete / text_complete / error) or failure.
   * @param {string} threadId
   * @param {object} payload user_message payload fields (text, agent_mode, …)
   * @param {object} [opts] {signal, onEvent}
   */
  async *turn(threadId, payload, { signal, onEvent } = {}) {
    await this.connect()
    // A stop() on this thread may still be flushing the stopped turn's tail;
    // wait for its terminal event (or the timeout) before queueing a new
    // user_message — sending inside that window loses the message.
    const settle = this.settling.get(threadId)
    if (settle) await settle.promise
    // cancelled while connecting or settling: don't send a message nobody
    // will read — its reply tail would land on the thread's next turn
    if (signal?.aborted) throw new QuickWsError('aborted', { kind: 'abort' })
    if (this.waiters.has(threadId)) throw new QuickWsError(`thread ${threadId} already has an active turn`, { kind: 'busy' })
    const q = []
    let failed = null
    let notify = null
    // Stray terminals from the stopped turn can still land after the settle
    // resolved (Quick flushes them over a few hundred ms). Until this turn
    // shows real generation activity, drop terminal events so they can't end
    // the new turn early; non-terminal noise passes through untouched.
    const since = Date.now() - (this.settledAt.get(threadId) ?? -Infinity)
    this.settledAt.delete(threadId)
    let guardTerminals = !!settle || since < STALE_TAIL_MS
    const waiter = {
      push: (evt) => { q.push(evt); const n = notify; notify = null; n?.() },
      fail: (err) => { failed = err; const n = notify; notify = null; n?.() },
    }
    this.waiters.set(threadId, waiter)
    // Wake the parked waiter on abort: signal.aborted is otherwise only
    // re-checked after the next event arrives, so an abort during silence
    // would never take effect.
    const onAbort = () => { const n = notify; notify = null; n?.() }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      this.send({ type: 'user_message', payload: { thread_id: threadId, ...payload } })
      for (;;) {
        while (q.length) {
          const evt = q.shift()
          if (guardTerminals) {
            // real errors still surface; only a completion tail is stale
            if (TERMINAL_EVENTS.has(evt.type) && evt.type !== 'error') continue
            if (TURN_ACTIVITY.has(evt.type)) guardTerminals = false
          }
          onEvent?.(evt)
          const t = evt.type
          const p = evt.payload || {}
          const failure = t === 'error' || t === 'guardrail_blocked' || t === 'stream_truncated'
          // Classify before handing the frame to chat or the permission reviewer,
          // which each handle ordinary guardrail failures differently.
          if (failure && isUsageLimitEvent(evt)) throw usageLimitError()
          if (t === 'guardrail_blocked' || t === 'error') {
            const message = rejectionMessage(evt)
            if (message) throw new QuickWsError(message, { kind: 'guardrail' })
          }
          // Unscoped errors are broadcast to every waiter on the socket.
          if (t === 'error' && (evt.thread_id || p.thread_id) === threadId && isMissingThreadError(evt, threadId)) {
            throw new QuickWsError(p.message || evt.message || 'Quick thread not found or expired.', { kind: 'missing_thread' })
          }
          yield evt
          // Turn terminators on this transport (verified against live traffic):
          //  - message_complete WITHOUT payload.continuation_expected===true is
          //    the last assistant message of the turn (the desktop renderer
          //    finalizes on exactly this condition); agentic turns emit one
          //    message_start…message_complete cycle per step and set the flag
          //    on all but the last.
          //  - stream_ended closes the stream. An unsolicited abort is a failure,
          //    as are error / guardrail_blocked / stream_truncated.
          if (t === 'message_complete' && p.continuation_expected !== true) return
          if (t === 'stream_ended') return
          if (t === 'turn_aborted' && signal?.aborted) throw new QuickWsError('aborted', { kind: 'abort' })
          if (failure || t === 'turn_aborted') {
            throw new QuickWsError(p.message || p.error || p.reason || `stream ${t}`, { kind: 'stream' })
          }
        }
        if (signal?.aborted) throw new QuickWsError('aborted', { kind: 'abort' })
        if (failed) throw failed
        await new Promise((r) => { notify = r })
      }
    } finally {
      signal?.removeEventListener('abort', onAbort)
      if (this.waiters.get(threadId) === waiter) this.waiters.delete(threadId)
    }
  }

  _disconnect(err, code = 4000) {
    const ws = this.ws
    this.ws = null
    this._stopPing()
    this._connectFail?.(err)
    this.connecting = this._connectFail = this._sessionAck = null
    this._failAll(err)
    try { ws?.close(code) } catch {}
  }

  /** Force a reconnect (e.g. after token refresh). */
  async reconnect() {
    this._disconnect(new QuickWsError('socket reconnecting'), 4001)
    await this.connect()
  }

  async close() {
    this.closed = true
    this._disconnect(new QuickWsError('closed'), 1000)
  }
}
