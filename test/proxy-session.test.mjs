import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Outpost } from '../lib/outpost.mjs'
import { startChatClient, readChunks } from './helpers/chat-client.mjs'
import { startChatFixture } from './helpers/chat-fixture.mjs'
import { startFakeQuick } from './helpers/fake-quick.mjs'

const user = content => ({ role: 'user', content })
const assistant = content => ({ role: 'assistant', content })
const complete = text => [{ type: 'message_complete', payload: { text } }]
const headers = { 'X-Magpie-Session': 'chat-one' }
const compact = reply => [user('Shortened history'), reply, user('Continue.')]
const opening = [user('Read the opening report.')]
const tools = [{ name: 'Read', parameters: { type: 'object', properties: { path: { type: 'string' } } } }]
const call = '<tool_call>{"name":"Read","arguments":{"path":"report.txt"}}</tool_call>'

async function send(chat, messages, fields = {}, hdr = headers) {
  const res = await chat({ messages, ...fields }, hdr)
  assert.equal(res.status, 200)
  if (!fields.stream) return (await res.json()).choices[0].message
  const chunks = await readChunks(res)
  const choices = chunks.flatMap(c => c.choices ?? [])
  return { role: 'assistant', content: choices.map(c => c.delta.content ?? '').join(''),
    tool_calls: choices.flatMap(c => c.delta.tool_calls ?? []) }
}

for (const client of ['plugin', 'http']) for (const stream of [false, true]) {
  test(client + ' accepts session headers for a verified compacted reply, stream=' + stream, async t => {
    const { fake, chat } = await startChatClient(t, client, p => complete('Reply to ' + p.text))
    for (const name of ['X-Magpie-Session', 'session_id', 'x-session-id', 'x-session-affinity', 'x-client-request-id', 'x-thread-id', 'x-conversation-id']) {
      const header = { [name]: 'secret-key-' + name }
      const first = await send(chat, [user('Start ' + name)], { stream }, header)
      await send(chat, compact(first), { stream }, header)
      const [a, b] = fake.state.userMessages.slice(-2)
      assert.equal(a.threadId, b.threadId, name)
      assert.equal(b.payload.text, 'Continue.')
      assert.ok(!JSON.stringify([a, b]).includes('secret-key-'))
    }
  })

  test(client + ' accepts only a tool result owned by the selected thread, stream=' + stream, async t => {
    for (const own of [true, false]) {
      const { chat, fake } = await startChatClient(t, client, p => complete(p.text.includes('opening report') ? call : 'Read.'))
      const first = await send(chat, opening, { stream, tools })
      const id = first.tool_calls[0].id
      const result = { role: 'tool', tool_call_id: own ? id : 'foreign', content: 'Report content' }
      await send(chat, [user('Summary'), first, result], { stream, tools })
      const [a, b] = fake.state.userMessages
      assert.equal(a.threadId === b.threadId, own)
      assert.equal(b.payload.text.includes('Summary'), !own)
    }
  })
}

test('the proxy chooses the first nonblank session header and never retains it for other requests', async t => {
  const { fake, chat } = await startChatClient(t, 'http', p => complete('Seen ' + p.text))
  for (const [label, a, b, same] of [
    ['precedence', { ...headers, 'x-thread-id': 'other' }, headers, true],
    ['blank', { 'x-magpie-session': ' ', 'x-session-id': 'second' }, { 'session_id': 'second' }, true],
    ['another ID', headers, { 'x-magpie-session': 'chat-two' }, false],
    ['missing', headers, {}, false],
    ['blank alone', { 'x-session-id': ' ' }, { 'x-session-id': ' ' }, false],
    ['long IDs', { 'x-session-id': 'X'.repeat(128) + '1' }, { 'x-session-id': 'X'.repeat(128) + '2' }, false],
  ]) {
    const first = await send(chat, [user('Opening ' + label)], {}, a)
    await send(chat, compact(first), {}, b)
    const [start, end] = fake.state.userMessages.slice(-2)
    assert.equal(start.threadId === end.threadId, same, label)
  }
})

for (const stream of [false, true]) {
  test('configured proxy keys and session headers use the same complete ID, stream=' + stream, async t => {
    const prefix = 'X'.repeat(128)
    const id = prefix + '-one'
    for (const [key, header, expected] of [
      [id, id, true],
      [id, prefix, false],
      [id, prefix + '-two', false],
      ['  ' + prefix + '  ', prefix, true],
      ['   ', undefined, false],
      ['fallback', undefined, true],
    ]) {
      const { chat, fake } = await startChatClient(t, 'http', () => complete('Original reply.'), { sessionKey: key })
      const first = await send(chat, opening, { stream }, {})
      await send(chat, compact(first), { stream }, header ? { 'x-magpie-session': header } : {})
      const [a, b] = fake.state.userMessages
      assert.equal(a.threadId === b.threadId, expected, 'header ' + header)
    }
  })

  test('direct handler keys keep distinct suffixes and ignore whitespace, stream=' + stream, async t => {
    const prefix = 'Z'.repeat(128)
    for (const [a, b, expected] of [
      [prefix + 'a', prefix + 'b', false],
      [prefix, prefix + 'a', false],
      ['  short ', 'short', true],
      ['  ', '  ', false],
    ]) {
      const { request, fake } = await startChatFixture(t, { script: () => complete('Original reply.') })
      const first = await send(request, opening, { stream }, { sessionKey: a })
      await send(request, compact(first), { stream }, { sessionKey: b })
      const [initial, next] = fake.state.userMessages
      assert.equal(initial.threadId === next.threadId, expected)
    }
  })
}

test('a configured plugin-wide key cannot join headerless conversations', async t => {
  const { chat, fake } = await startChatClient(t, 'plugin', () => complete('Original reply.'), { sessionKey: 'static' })
  const first = await send(chat, opening, {}, {})
  await send(chat, compact(first), {}, {})
  assert.notEqual(fake.state.userMessages[0].threadId, fake.state.userMessages[1].threadId)
})

test('proxy session IDs cannot override reply, image, mode, instruction or tool boundaries', async t => {
  const hint = { ...headers, 'x-magpie-scope': 'shared', 'x-quick-scope': 'shared' }
  for (const kind of ['reply', 'image', 'mode', 'system', 'developer', 'schema']) {
    const { fake, chat } = await startChatClient(t, 'http', () => complete('Initial answer.'), { scopeHint: 'ignore', scopeStripPatterns: ['.*'] })
    const prompt = { role: kind === 'developer' ? 'developer' : 'system', content: 'Primary role.' }
    const first = await send(chat, [prompt, ...opening], { tools }, hint)
    const history = compact(first)
    if (kind === 'reply') history[1] = assistant('Different answer.')
    if (kind === 'image') history[0] = user([{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }])
    const nextPrompt = ['system', 'developer'].includes(kind) ? { ...prompt, content: 'Reviewer role.' } : prompt
    await send(chat, [nextPrompt, ...history], {
      model: kind === 'mode' ? 'balanced' : 'smart',
      tools: kind === 'schema' ? [{ name: 'Read', parameters: { properties: { path: { type: 'number' } } } }] : tools,
    }, hint)
    const [a, b] = fake.state.userMessages
    assert.notEqual(a.threadId, b.threadId, kind)
  }
})

test('standalone session fallback isolates sign-ins without requiring tool result uploads', async t => {
  const { chat, fake, outpostMgr } = await startChatClient(t, 'http', () => complete('Account answer.'))
  const outpost = await outpostMgr.ensure()
  const old = outpost.session
  let actor = 'actor-1'
  outpost.session = async () => ({ ...await old(), actor_arn: actor, id_token: actor })
  const reply = await send(chat, opening)
  actor = 'actor-2'
  await send(chat, compact(reply))
  actor = 'actor-1'
  await send(chat, compact(reply))
  const [first, other, original] = fake.state.userMessages
  assert.notEqual(first.threadId, other.threadId)
  assert.equal(first.threadId, original.threadId)
  assert.deepEqual(fake.state.sessionConnects.map(s => s.actor_id), ['actor-1', 'actor-2', 'actor-1'])
})

test('the same gateway ID cannot cross Quick agents, and effort still reaches the second request', async t => {
  const { chat, fake, outpostMgr } = await startChatClient(t, 'http', () => complete('Agent reply.'), {
    claudeChatAgentIds: { actor: 'claude-only' },
  })
  const outpost = await outpostMgr.ensure()
  const session = outpost.session
  outpost.session = async () => ({ ...await session(), actor_arn: 'actor' })
  const reply = await send(chat, opening, {}, { ...headers, 'x-magpie-caller-agent': 'claude-desktop' })
  await send(chat, compact(reply), {}, { ...headers, 'x-magpie-caller-agent': 'codex', 'x-magpie-effort': 'high' })
  const [a, b] = fake.state.userMessages
  assert.equal(a.payload.chat_agent_id, 'claude-only')
  assert.equal(b.payload.chat_agent_id, undefined)
  assert.notEqual(a.threadId, b.threadId)
  assert.equal(b.payload.thinking_effort, 'high')
})

for (const client of ['plugin', 'http']) test(client + ' preserves a known user’s session across token refreshes', async t => {
  const { chat, fake, outpostMgr } = await startChatClient(t, client, () => complete('Account answer.'))
  const outpost = await outpostMgr.ensure()
  const original = outpost.session
  let login = 'first'
  outpost.session = async () => ({ ...await original(), actor_arn: 'known-actor', id_token: login })
  const first = await send(chat, opening)
  login = 'refreshed'
  await send(chat, compact(first))
  const [a, b] = fake.state.userMessages
  assert.equal(a.threadId, b.threadId)
  assert.equal(fake.state.connections, 1)
})

for (const client of ['plugin', 'http']) test(client + ' keeps quota errors with the account across switches with the same session header', async t => {
  let account = 'A'
  const { chat, fake, outpostMgr } = await startChatClient(t, client, () => account === 'A'
    ? [{ type: 'error', payload: { code: 'usage_limit' } }]
    : complete('Other account.'), { identity: t.name, identityKey: t.name, fetchImpl: async () => Response.json({}) })
  const outpost = await outpostMgr.ensure()
  const original = outpost.session
  outpost.session = async () => ({ ...await original(), actor_arn: account })
  for (const [actor, status] of [['A', 429], ['B', 200], ['A', 429]]) {
    account = actor
    const res = await chat({ messages: opening }, headers)
    assert.equal(res.status, status)
    await res.text()
  }
  assert.equal(fake.state.userMessages.length, 2)
})

for (const client of ['plugin', 'http']) test(client + ' isolates logins with a missing or blank actor ID in one tenant', async t => {
  for (const actor of [undefined, ' ']) {
    const { chat, fake, outpostMgr } = await startChatClient(t, client, () => complete('Account answer.'))
    const outpost = await outpostMgr.ensure()
    const original = outpost.session
    let login = 'fixture-login-one'
    outpost.session = async () => ({ ...await original(), provider: 'social', aws_account_id: 'tenant', actor_arn: actor, id_token: login })
    const first = await send(chat, opening)
    login = 'fixture-login-two'
    await send(chat, compact(first))
    const [a, b] = fake.state.userMessages
    assert.notEqual(a.threadId, b.threadId)
    assert.equal(fake.state.connections, 2)
  }
})

for (const stream of [false, true]) for (const known of [true, false]) {
  test('plugin routes a tool result to the active login, actor=' + known + ', stream=' + stream, async t => {
    for (const attach of [undefined, false, true]) {
      const options = { identityKey: 'aws-quick-local', attachOversizedResultsOnReuse: attach }
      const lookup = '<tool_call>{"name":"lookup_card","arguments":{"card_id":"R-18"}}</tool_call>'
      const { chat, fake: a, outpostMgr } = await startChatClient(t, 'plugin', () => complete(lookup), options)
      const b = await startFakeQuick({ script: () => complete('Received.') })
      t.after(() => b.close())
      const outpost = await outpostMgr.ensure()
      let login = 'A'
      outpost.session = async () => ({
        ws_host: login === 'A' ? a.wsHost : b.wsHost, id_token: 'fixture-' + login,
        provider: 'social', aws_account_id: 'tenant', actor_arn: known ? login : '',
      })
      const fields = { stream, tools: [{ name: 'lookup_card', parameters: {
        type: 'object', properties: { card_id: { type: 'string' } },
      } }] }
      const hdr = { ...headers, 'x-magpie-caller-agent': 'codex' }
      const question = user('Look up card R-18.')
      const first = await send(chat, [question], fields, hdr)
      const result = { role: 'tool', tool_call_id: first.tool_calls[0].id, content: 'Synthetic card result' }
      login = 'B'
      await send(chat, [question, first, result], fields, hdr)
      assert.equal(a.state.userMessages.length, 1)
      assert.equal(b.state.userMessages.length, 1)
      assert.match(b.state.userMessages[0].payload.text, /Synthetic card result/)
      assert.notEqual(a.state.userMessages[0].threadId, b.state.userMessages[0].threadId)
      login = 'A'
      await send(chat, [question, first, result], fields, hdr)
      assert.equal(a.state.userMessages[1].threadId, a.state.userMessages[0].threadId)
    }
  })
}

for (const client of ['plugin', 'http']) {
  test(client + ' checks the desktop login even with an unexpired outpost session', async t => {
    const { chat, fake, outpostMgr } = await startChatClient(t, client, () => complete('Account answer.'))
    const outpost = new Outpost()
    outpostMgr.ensure = outpost.ensure = async () => outpost
    outpost.outpostId = async () => 'device'
    let login = 'A'
    outpost._fetch = async path => {
      assert.equal(path, '/auth/sncs-session')
      if (!login) return { ok: false, status: 401 }
      return { ok: true, data: {
        ws_host: fake.wsHost, actor_arn: login, id_token: 'token-' + login,
        usable_until: Math.floor(Date.now() / 1000) + 3600,
      } }
    }
    const reply = await send(chat, opening)
    login = 'B'
    await send(chat, compact(reply))
    const [a, b] = fake.state.userMessages
    assert.notEqual(a.threadId, b.threadId)
    assert.deepEqual(fake.state.sessionConnects.map(s => s.actor_id), ['A', 'B'])
    login = ''
    assert.equal((await chat({ messages: opening }, headers)).status, 401)
    assert.equal(fake.state.userMessages.length, 2)
  })
}

test('plugin never falls back to a warm socket when login verification fails', async t => {
  const { chat, fake, outpostMgr } = await startChatClient(t, 'plugin', () => complete('Account answer.'))
  const outpost = await outpostMgr.ensure()
  const original = outpost.session
  const reply = await send(chat, opening)
  outpost.session = async () => { throw Object.assign(new Error('offline'), { status: 503 }) }
  assert.equal((await chat({ messages: compact(reply) }, headers)).status, 503)
  for (const missing of [{ id_token: '' }, { ws_host: '' }]) {
    outpost.session = async () => ({ ...await original(), ...missing })
    assert.equal((await chat({ messages: compact(reply) }, headers)).status, 401)
  }
  assert.equal(fake.state.userMessages.length, 1)
  outpost.session = original
  await send(chat, compact(reply))
  const [a, b] = fake.state.userMessages
  assert.equal(a.threadId, b.threadId)
})
