import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import { _internal } from '../index.mjs'
import { createProxyServer } from '../bin/serve.mjs'
import { startChatFixture } from './helpers/chat-fixture.mjs'

const body = {
  model: 'smart', reasoning_effort: 'high',
  messages: [{ role: 'user', content: 'Look up card R-18.' }],
  tools: [{ type: 'function', function: { name: 'lookup_card', parameters: {
    type: 'object', properties: { id: { type: 'string' } }, required: ['id'],
  } } }],
}
const cause = 'Something went wrong — please try again.'
const failure = { type: 'error', payload: { message: cause } }
const privateText = 'synthetic-private-reasoning'
const thinking = { type: 'thinking_delta', payload: { delta: privateText } }
const explanation = 'Quick stopped after reasoning, before returning an answer or calling a client tool.'

for (const client of ['plugin', 'standalone HTTP']) {
  test(client + ' explains a reasoning-only Quick error in JSON, SSE and diagnostics', async t => {
    const { fake, outpostMgr, sessions } = await startChatFixture(t, {
      script: () => [thinking, { type: 'text_delta', payload: { delta: ' \n' } }, failure],
    })
    const lines = []
    const log = line => lines.push(line)
    let send = _internal.makeFetch(outpostMgr, { diagnosticLog: log }, sessions)
    let url = 'http://quick.test/v1/chat/completions'
    if (client === 'standalone HTTP') {
      const server = createProxyServer({ outpostMgr, sessions, options: { log } })
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
      send = fetch
      url = 'http://127.0.0.1:' + server.address().port + '/v1/chat/completions'
    }
    for (const stream of [false, true]) {
      const response = await send(url, { method: 'POST', body: JSON.stringify({ ...body, stream }) })
      let error
      if (stream) {
        assert.equal(response.status, 200)
        const frames = (await response.text()).trim().split('\n\n').map(s => s.slice('data: '.length))
        assert.equal(frames.pop(), '[DONE]')
        const chunks = frames.map(s => JSON.parse(s))
        assert.ok(chunks.some(c => c.choices?.[0]?.delta.reasoning_content === privateText))
        error = chunks.at(-1).error
      } else {
        assert.equal(response.status, 502)
        error = (await response.json()).error
      }
      assert.deepEqual(error, { message: explanation + ' ' + cause, type: 'api_error', code: 502 })
    }
    assert.equal(fake.state.userMessages.length, 2)
    const diagnostics = lines.filter(line => line.includes(explanation))
    assert.deepEqual(diagnostics, fake.state.userMessages.map(({ threadId }) =>
      '[aws-quick] thread=' + threadId.slice(0, 8) + ' status=502 ' + explanation))
    assert.ok(lines.every(line => !line.includes(privateText) && !line.includes(body.messages[0].content)))
  })
}

test('only real reasoning with no answer or tool activity qualifies for the diagnostic', async t => {
  const cases = [
    ['no output', []],
    ['status only', [{ type: 'status', payload: { status: 'Preparing' } }]],
    ['empty reasoning', [{ type: 'thinking_delta', payload: { delta: ' \t' } }]],
    ['unscoped reasoning', [{ ...thinking, thread_id: '' }]],
    ['partial answer', [thinking, { type: 'text_delta', payload: { delta: 'Here' } }]],
    ['text still buffered by the tool parser', [{ type: 'text_delta', payload: { delta: '<tool_ca' } }, thinking]],
    ['complete text without deltas', [thinking, { type: 'text_complete', payload: { text: 'Here' } }]],
    ['a tool reported at message completion', [{ type: 'message_complete', payload: {
      continuation_expected: true, tool_calls: [{ id: 'tool-1' }],
    } }, thinking]],
    ['hidden server tool', [{ type: 'tool_start', payload: { tool_name: 'catalog' } }, thinking]],
    ['client tool arguments', [thinking, { type: 'tool_arguments', payload: {
      tool_id: 'tool-1', tool_name: 'lookup_card', arguments: { id: 'R-18' },
    } }]],
    ['guardrail after reasoning', [thinking], { type: 'guardrail_blocked', payload: { message: cause } }, 400, 'content_filter'],
  ]
  let events
  const lines = []
  const { request, fake } = await startChatFixture(t, { script: () => events })
  for (const [label, prefix, terminal = failure, code = 502, type = 'api_error'] of cases) {
    events = [...prefix, terminal]
    const response = await request(body, { showQuickTools: false, diagnosticLog: line => lines.push(line) })
    assert.equal(response.status, code, label)
    assert.deepEqual((await response.json()).error, { message: cause, type, code }, label)
  }
  assert.equal(fake.state.userMessages.length, cases.length)
  assert.ok(lines.every(line => !line.includes(explanation)))
})

test('a replayed lookup tail and its continuation have independent failure diagnostics on the same thread', async t => {
  const call = { type: 'message_complete', payload: { text: '<tool_call>{"name":"lookup_card","arguments":{"id":"R-18"}}</tool_call>' } }
  const tail = { type: 'message_complete', payload: { text: 'R-18"}}</tool_call>' } }
  const events = [[thinking, call], [tail], [thinking, failure]]
  const lines = []
  const { request, fake } = await startChatFixture(t, { script: () => events.shift() })
  const options = { diagnosticLog: line => lines.push(line) }
  const first = await request(body, options)
  assert.equal(first.status, 200)
  const reply = (await first.json()).choices[0].message
  assert.equal(reply.tool_calls[0].function.name, 'lookup_card')
  const result = { role: 'tool', tool_call_id: reply.tool_calls[0].id, content: '17 labels' }
  const next = await request({ ...body, messages: [...body.messages, reply, result] }, options)
  assert.equal(next.status, 502)
  assert.equal((await next.json()).error.message, explanation + ' ' + cause)
  assert.equal(fake.state.userMessages.length, 3)
  assert.equal(new Set(fake.state.userMessages.map(m => m.threadId)).size, 1)
  assert.equal(lines.filter(line => line.includes(explanation)).length, 1)
})

test('a reasoning-only error keeps the readable upstream cause and excludes unrelated event fields', async t => {
  let error
  const lines = []
  const { request } = await startChatFixture(t, { script: () => [thinking, { type: 'error', payload: error }] })
  for (const [fields, suffix] of [
    [{ error: { message: 'Provider interrupted the request.' } }, ' Provider interrupted the request.'],
    [{ code: 'ProviderError' }, ' ProviderError'],
    [{}, ''],
  ]) {
    error = { ...fields, debug: privateText }
    const response = await request(body, { diagnosticLog: line => lines.push(line) })
    assert.equal(response.status, 502)
    assert.equal((await response.json()).error.message, explanation + suffix)
  }
  assert.ok(lines.every(line => !line.includes(privateText) && !line.includes('Provider interrupted')))
})
