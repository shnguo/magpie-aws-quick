import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { request as httpRequest } from 'node:http'
import { _internal } from '../index.mjs'
import { createProxyServer } from '../bin/serve.mjs'
import { startChatFixture } from './helpers/chat-fixture.mjs'

test('standalone HTTP preserves instructions and user text split inside UTF-8 characters', async t => {
  const { outpostMgr, sessions, fake } = await startChatFixture(t)
  const server = createProxyServer({ outpostMgr, sessions })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))

  const system = '请保留空格🌱'
  const user = '批次编号是果-42'
  const raw = Buffer.from(JSON.stringify({ messages: [
    { role: 'system', content: system }, { role: 'user', content: user },
  ] }))
  const first = raw.indexOf(Buffer.from('🌱')) + 2
  const second = raw.indexOf(Buffer.from('果')) + 1
  // Wait for each partial chunk to reach the server so TCP coalescing cannot
  // accidentally turn the test into a single, valid UTF-8 buffer.
  const received = []
  server.prependOnceListener('request', req => {
    let i = 0
    req.on('data', () => received[i++]?.())
  })
  const req = httpRequest({ host: '127.0.0.1', port: server.address().port,
    path: '/v1/chat/completions', method: 'POST', headers: { 'content-type': 'application/json' } })
  const response = once(req, 'response')
  const chunks = [raw.subarray(0, first), raw.subarray(first, second)]
  for (const chunk of chunks) {
    const arrived = new Promise(resolve => received.push(resolve))
    req.write(chunk)
    await arrived
  }
  req.end(raw.subarray(second))
  const [res] = await response
  for await (const chunk of res) { /* drain the HTTP response */ }
  assert.equal(res.statusCode, 200)
  const [{ payload }] = fake.state.userMessages
  assert.ok(payload.custom_prompt.includes(system))
  assert.equal(payload.text, user)
})

for (const sseKeepaliveMs of [20, 0]) {
  test('standalone SSE delivers quiet-stream headers and completes with keepalives set to ' + sseKeepaliveMs, { timeout: 5000 }, async t => {
    const release = Promise.withResolvers()
    const { outpostMgr, sessions } = await startChatFixture(t, { script: async () => {
      await release.promise
      return [{ type: 'text_delta', payload: { delta: 'Sample title.' } }, { type: 'message_complete', payload: {} }]
    } })
    const server = createProxyServer({ outpostMgr, sessions, options: { headerWaitMs: 15, sseKeepaliveMs } })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
    try {
      const res = await fetch('http://127.0.0.1:' + server.address().port + '/v1/chat/completions', {
        method: 'POST', body: JSON.stringify({ model: 'smart', stream: true, stream_options: { include_usage: true },
          messages: [{ role: 'user', content: 'What is the title?' }] }), signal: AbortSignal.timeout(3500),
      })
      assert.equal(res.status, 200)
      assert.match(res.headers.get('content-type'), /text\/event-stream/)
      const reader = res.body.getReader(), decoder = new TextDecoder()
      let raw = ''
      if (sseKeepaliveMs) {
        while (raw.split(': keepalive\n\n').length < 3) {
          const { done, value } = await reader.read()
          assert.equal(done, false)
          raw += decoder.decode(value, { stream: true })
        }
        assert.doesNotMatch(raw, /data:/)
      } else {
        await delay(60)
      }
      release.resolve()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        raw += decoder.decode(value, { stream: true })
      }
      if (!sseKeepaliveMs) assert.doesNotMatch(raw, /^:/m)
      const data = raw.split('\n\n').filter(event => event.startsWith('data: ')).map(event => event.slice(6))
      assert.equal(data.pop(), '[DONE]')
      const frames = data.map(line => JSON.parse(line))
      const choices = frames.flatMap(frame => frame.choices)
      assert.equal(choices.map(c => c.delta.content ?? '').join(''), 'Sample title.')
      assert.equal(choices.at(-1).finish_reason, 'stop')
      assert.ok(frames.at(-1).usage)
    } finally {
      release.resolve()
    }
  })
}

test('Magpie plugin fetch can add parameter units to a cached schema and replaces changed units', async t => {
  const { outpostMgr, sessions, fake } = await startChatFixture(t, {
    script: () => [{ type: 'text_delta', payload: { delta: 'Ready.' } }, { type: 'message_complete', payload: {} }],
  })
  const quick = _internal.makeFetch(outpostMgr, {}, sessions)
  const history = []
  const send = async description => {
    history.push({ role: 'user', content: 'Continue ' + history.length })
    const distance = { type: 'number', minimum: 0 }
    if (description) distance.description = description
    const response = await quick('http://quick.test/v1/chat/completions', { method: 'POST', body: JSON.stringify({
      model: 'smart', tools: [{ name: 'lookup_route', parameters: { type: 'object', properties: { distance }, required: ['distance'] } }],
      messages: history,
    }) })
    assert.equal(response.status, 200)
    history.push((await response.json()).choices[0].message)
    return fake.state.userMessages.at(-1)
  }
  const legacy = await send()
  const withUnit = await send('Distance in nautical miles.')
  assert.equal(withUnit.threadId, legacy.threadId)
  assert.match(withUnit.payload.text, /Distance in nautical miles/)
  assert.doesNotMatch(withUnit.payload.text, /\n  parameters:/)
  const stable = await send('Distance in nautical miles.')
  assert.equal(stable.threadId, legacy.threadId)
  assert.doesNotMatch(stable.payload.text, /nautical miles/)
  const changed = await send('Distance in metres.')
  assert.notEqual(changed.threadId, legacy.threadId)
  assert.match(changed.payload.text, /Distance in metres/)
  assert.doesNotMatch(changed.payload.text, /nautical miles/)
})

test('standalone HTTP writes usage diagnostics to stderr by default', async t => {
  const { outpostMgr, sessions, fake } = await startChatFixture(t)
  const stderr = t.mock.method(console, 'error', () => {})
  const server = createProxyServer({ outpostMgr, sessions })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))

  const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
    method: 'POST',
    body: JSON.stringify({ messages: [{ role: 'user', content: 'standalone private text' }] }),
  })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).usage.prompt_tokens, 14)
  const thread = fake.state.userMessages[0].threadId.slice(0, 8)
  assert.deepEqual(stderr.mock.calls.map(call => call.arguments), [
    [`[aws-quick] usage thread=${thread} reused=false prompt=14 cached=3 out=7 model=fake-resolved`],
  ])
})

test('plugin fetch cancels a running Quick turn when the Request signal aborts', async t => {
  const ctrl = new AbortController()
  const { outpostMgr, sessions, fake } = await startChatFixture(t, {
    script() { ctrl.abort(); return [] },
  })
  const quick = _internal.makeFetch(outpostMgr, { idleTimeoutMs: 1500 }, sessions)
  const req = new Request('http://quick.test/v1/chat/completions', {
    method: 'POST', signal: ctrl.signal,
    body: JSON.stringify({ messages: [{ role: 'user', content: 'Wait for cancellation.' }] }),
  })
  const response = await quick(req)
  assert.equal(response.status, 499)
  assert.equal(fake.state.userMessages.length, 1)
})

test('plugin fetch selects a private Claude agent by signed-in actor and isolates its Quick thread', async t => {
  const { outpostMgr, sessions, fake } = await startChatFixture(t)
  const outpost = await outpostMgr.ensure()
  const session = outpost.session
  let actor = 'actor-one'
  outpost.session = async () => ({ ...await session(), actor_arn: actor })
  const options = { claudeChatAgentIds: { 'actor-one': 'agent-one', 'actor-two': 'agent-two' } }
  const quick = _internal.makeFetch(outpostMgr, options, sessions)
  const opening = { role: 'user', content: 'Which project is open?' }

  async function send(caller, messages = [opening]) {
    const headers = { 'x-magpie-session': 'same-project' }
    if (caller) headers['x-magpie-caller-agent'] = caller
    const response = await quick('http://quick.test/v1/chat/completions', {
      method: 'POST', headers, body: JSON.stringify({ messages }),
    })
    assert.equal(response.status, 200)
    const reply = (await response.json()).choices[0].message
    return { ...fake.state.userMessages.at(-1), reply }
  }

  const first = await send('claude-desktop')
  assert.equal(first.payload.chat_agent_id, 'agent-one')
  const followup = [opening, first.reply, { role: 'user', content: 'Continue.' }]
  assert.equal((await send('claude', followup)).threadId, first.threadId)
  options.claudeChatAgentIds[actor] = 'replacement'
  const changed = await send('claude-desktop', followup)
  assert.equal(changed.payload.chat_agent_id, 'replacement')
  assert.notEqual(changed.threadId, first.threadId)

  const otherCaller = await send('codex', followup)
  assert.equal(otherCaller.payload.chat_agent_id, undefined)
  assert.notEqual(otherCaller.threadId, changed.threadId)
  actor = 'actor-two'
  assert.equal((await send('claude')).payload.chat_agent_id, 'agent-two')
  options.chatAgentId = 'provider-default'
  assert.equal((await send()).payload.chat_agent_id, 'provider-default')
  actor = 'unconfigured-actor'
  assert.equal((await send('claude')).payload.chat_agent_id, 'provider-default')
  actor = undefined
  delete options.chatAgentId
  assert.equal((await send('claude-desktop')).payload.chat_agent_id, undefined)
})

test('plugin fetch sends high, xhigh, max and ultra to Quick as thinking_effort', async t => {
  const { outpostMgr, sessions, fake } = await startChatFixture(t)
  const quick = _internal.makeFetch(outpostMgr, { idleTimeoutMs: 1500 }, sessions)
  async function send(messages, { header, ...fields } = {}) {
    const headers = { 'content-type': 'application/json' }
    if (header !== undefined) headers['x-magpie-effort'] = header
    const response = await quick('http://quick.test/v1/chat/completions', {
      method: 'POST', headers, body: JSON.stringify({ messages, ...fields }),
    })
    assert.equal(response.status, 200)
    const { content } = (await response.json()).choices[0].message
    return { content, sent: fake.state.userMessages.at(-1) }
  }
  // what the user_message frame carried: the level, or 'absent' without the key
  async function effortSent(text, request) {
    const { payload } = (await send([{ role: 'user', content: text }], request)).sent
    return Object.hasOwn(payload, 'thinking_effort') ? payload.thinking_effort : 'absent'
  }

  for (const [level, wire] of [['high', 'high'], ['xhigh', 'max'], ['max', 'max'], ['ultra', 'max']]) {
    assert.equal(await effortSent(`${level} header`, { header: level }), wire, `${level} via X-Magpie-Effort`)
    assert.equal(await effortSent(`${level} reasoning`, { reasoning_effort: level }), wire, `${level} via reasoning_effort`)
    assert.equal(await effortSent(`${level} thinking`, { thinking_effort: level }), wire, `${level} via thinking_effort`)
  }
  // An unrecognized header falls back to the body instead of hiding it.
  assert.equal(await effortSent('fallback', { header: 'turbo', reasoning_effort: 'high' }), 'high')
  // With nothing recognizable the key stays off the frame, so Quick uses its default.
  assert.equal(await effortSent('no effort'), 'absent')
  assert.equal(await effortSent('unrecognized', { header: 'turbo', reasoning_effort: 'bogus' }), 'absent')

  // A continuation turn sends its own level on the same Quick thread.
  const u1 = { role: 'user', content: 'reuse 1' }
  const first = await send([u1], { reasoning_effort: 'high' })
  const second = await send([u1, { role: 'assistant', content: first.content }, { role: 'user', content: 'reuse 2' }], { header: 'ultra' })
  assert.equal(second.sent.threadId, first.sent.threadId)
  assert.equal(first.sent.payload.thinking_effort, 'high')
  assert.equal(second.sent.payload.thinking_effort, 'max')
})

test('standalone HTTP sends X-Magpie-Effort to Quick ahead of the body fields', async t => {
  const { outpostMgr, sessions, fake } = await startChatFixture(t)
  const server = createProxyServer({ outpostMgr, sessions })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const url = `http://127.0.0.1:${server.address().port}/v1/chat/completions`
  // what the user_message frame carried: the level, or 'absent' without the key
  async function effortSent(text, { header, ...fields }) {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-magpie-effort': header },
      body: JSON.stringify({ messages: [{ role: 'user', content: text }], ...fields }),
    })
    assert.equal(response.status, 200)
    await response.json()
    const { payload } = fake.state.userMessages.at(-1)
    return Object.hasOwn(payload, 'thinking_effort') ? payload.thinking_effort : 'absent'
  }

  const cases = [
    ['high header', { header: 'high' }, 'high'],
    ['xhigh header', { header: 'xhigh' }, 'max'],
    ['max header', { header: 'max' }, 'max'],
    ['ultra header', { header: 'ultra' }, 'max'],
    // The header wins over a conflicting body value...
    ['ultra header, low reasoning_effort', { header: 'ultra', reasoning_effort: 'low' }, 'max'],
    ['ultra header, low thinking_effort', { header: 'ultra', thinking_effort: 'low' }, 'max'],
    // ...and an unrecognized header still falls back to the body.
    ['turbo header, high reasoning_effort', { header: 'turbo', reasoning_effort: 'high' }, 'high'],
  ]
  const sent = {}
  for (const [name, request] of cases) sent[name] = await effortSent(name, request)
  assert.deepEqual(sent, Object.fromEntries(cases.map(([name, , wire]) => [name, wire])))
})
