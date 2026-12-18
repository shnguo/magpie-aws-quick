import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as nextTick } from 'node:timers/promises'
import { QuickSocket } from '../lib/quickws.mjs'
import { startChatClient } from './helpers/chat-client.mjs'
import { startFakeQuick, defaultScript, esEncode } from './helpers/fake-quick.mjs'

const body = text => ({ model: 'fast', messages: [{ role: 'user', content: text }] })

for (const client of ['plugin', 'http']) {
  test(client + ' shares one device lookup and one handshake across cold and warm requests', async t => {
    const { fake, chat, outpostMgr } = await startChatClient(t, client, defaultScript, { attachOversizedResultsOnReuse: true })
    const outpost = await outpostMgr.ensure()
    let lookups = 0
    outpost.outpostId = async () => { lookups++; await nextTick(); return 'device' }
    for (const batch of ['cold', 'warm']) {
      const texts = Array.from({ length: 8 }, (_, i) => batch + i)
      await Promise.all(texts.map(async text => {
        const response = await chat(body(text))
        assert.equal(response.status, 200)
        assert.equal((await response.json()).choices[0].message.content, 'echo:' + text)
      }))
      assert.equal(lookups, 1)
      assert.equal(fake.state.connections, 1)
      assert.equal(fake.state.sessionConnects.length, 1)
    }
    assert.equal(fake.state.userMessages.length, 16)
  })

  test(client + ' ignores a stale device lookup after switching accounts', { timeout: 5000 }, async t => {
    const { fake, chat, outpostMgr } = await startChatClient(t, client, defaultScript, { attachOversizedResultsOnReuse: true })
    const outpost = await outpostMgr.ensure()
    const session = outpost.session
    const entered = Promise.withResolvers()
    const old = Promise.withResolvers()
    t.after(() => old.resolve('device A'))
    let actor = 'A'
    outpost.session = async () => ({ ...await session(), actor_arn: actor })
    outpost.outpostId = async () => {
      if (actor === 'B') return 'device B'
      entered.resolve()
      return old.promise
    }
    const first = chat(body('old'))
    await entered.promise
    actor = 'B'
    assert.equal((await chat(body('new'))).status, 200)
    old.resolve('device A')
    assert.equal((await first).status, 409)
    assert.equal((await chat(body('again'))).status, 200)
    assert.equal(fake.state.connections, 1)
    assert.deepEqual(fake.state.sessionConnects.map(p => p.actor_id), ['B'])
    assert.deepEqual(fake.state.userMessages.map(m => m.payload.text), ['new', 'again'])
  })
}

test('a failed shared device lookup can be retried', async t => {
  const { chat, outpostMgr } = await startChatClient(t, 'plugin', defaultScript)
  const outpost = await outpostMgr.ensure()
  let attempts = 0
  outpost.outpostId = async () => {
    if (++attempts === 1) throw new Error('offline')
    return 'online'
  }
  const first = await Promise.all([chat(body('a')), chat(body('b'))])
  assert.deepEqual(first.map(r => r.status), [502, 502])
  assert.equal((await chat(body('again'))).status, 200)
  assert.equal(attempts, 2)
})

test('reconnect releases a silent turn and accepts the same thread on its replacement', { timeout: 5000 }, async t => {
  const started = Promise.withResolvers()
  const fake = await startFakeQuick({ script: p => {
    if (p.text !== 'wait') return defaultScript(p)
    started.resolve()
    return []
  } })
  const socket = new QuickSocket({ getSession: async () => ({ ws_host: fake.wsHost, id_token: 't' }) })
  t.after(async () => { await socket.close(); await fake.close() })
  const parked = assert.rejects(async () => {
    for await (const event of socket.turn('same', { text: 'wait' })) {
      assert.notEqual(event.type, 'message_complete')
    }
  }, { kind: 'ws' })
  await started.promise
  await socket.reconnect()
  await parked
  const events = []
  for await (const evt of socket.turn('same', { text: 'again' })) events.push(evt.type)
  assert.ok(events.includes('message_complete'))
  assert.equal(fake.state.connections, 2)
})

// Control the order of open, acknowledgement, timeout and close independently.
function controlledSocket(t) {
  const original = globalThis.WebSocket
  const transports = []
  globalThis.WebSocket = class {
    constructor() { transports.push(this) }
    send() {}
    open() { this.readyState = 1; this.onopen() }
    frame(event) { this.onmessage({ data: esEncode(JSON.stringify(event)) }) }
    close() { this.readyState = 3 }
  }
  const socket = new QuickSocket({ getSession: async () => ({ ws_host: 'quick.test', id_token: 'fixture' }) })
  t.after(async () => { globalThis.WebSocket = original; await socket.close() })
  return { socket, transports }
}

for (const open of [false, true]) {
  test('timeout closes the transport and rejects all pending callers, open=' + open, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { socket, transports } = controlledSocket(t)
    const first = socket.connect()
    await nextTick()
    const [ws] = transports
    if (open) ws.open()
    const second = socket.connect()
    const rejected = Promise.all([first, second].map(p => assert.rejects(p, { kind: 'timeout' })))
    t.mock.timers.tick(open ? 8000 : 30000)
    await rejected
    assert.equal(ws.readyState, 3)
    assert.equal(socket.ws, null)
    assert.equal(transports.length, 1)
  })
}

test('a closed handshake rejects immediately and its late frames cannot reach a replacement', async t => {
  const { socket, transports } = controlledSocket(t)
  const failed = assert.rejects(socket.connect(), { kind: 'ws' })
  await nextTick()
  const [old] = transports
  old.open()
  old.onclose({ code: 1006 })
  await failed
  const ready = socket.connect()
  await nextTick()
  const current = transports[1]
  current.open()
  old.frame({ type: 'error', message: 'old connection' })
  old.onclose({ code: 1006 })
  current.frame({ type: 'session_established' })
  await ready
  assert.equal(socket.ws, current)
  assert.ok(socket._pingTimer)
  const turn = socket.turn('thread', { text: 'test' })
  const reply = turn.next()
  await nextTick()
  old.frame({ type: 'text_delta', thread_id: 'thread', payload: { delta: 'stale' } })
  current.frame({ type: 'message_complete', thread_id: 'thread', payload: { text: 'fresh' } })
  assert.equal((await reply).value.payload.text, 'fresh')
  await turn.return()
  current.onclose({ code: 1006 })
  assert.equal(socket._pingTimer, null)
})

test('close during token lookup cannot revive a retired account socket', async t => {
  const { socket, transports } = controlledSocket(t)
  const token = Promise.withResolvers()
  socket.getSession = () => token.promise
  const failed = assert.rejects(socket.connect(), { kind: 'ws' })
  await socket.close()
  await failed
  token.resolve({ ws_host: 'quick.test', id_token: 'fixture' })
  await nextTick()
  assert.equal(transports.length, 0)
  await assert.rejects(socket.connect(), { kind: 'ws' })
})
