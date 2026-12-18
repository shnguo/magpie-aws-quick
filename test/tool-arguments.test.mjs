import assert from 'node:assert/strict'
import { test } from 'node:test'
import { INVALID_CALL_TOOL } from '../lib/handler.mjs'
import { createToolCatalog } from '../lib/tools.mjs'
import { startChatFixture } from './helpers/chat-fixture.mjs'
import { startChatClient, readChunks } from './helpers/chat-client.mjs'

const user = content => ({ role: 'user', content })
const complete = text => ({ type: 'message_complete', payload: { text } })
const delta = delta => ({ type: 'text_delta', payload: { delta } })
const tag = (name, args) => '<tool_call>' + JSON.stringify({ name, arguments: args }) + '</tool_call>'
const native = (tool_name, args) => [
  { type: 'tool_arguments', payload: { tool_id: 'first', tool_name, arguments: args } },
  { type: 'turn_usage', payload: { output_tokens: 6 } },
]
const integer = { type: 'integer' }
const boolean = { type: 'boolean' }
const string = { type: 'string' }
const metrics = { name: 'read_metrics', parameters: { type: 'object', properties: {
  id: string, count: integer, include: boolean, rows: { type: 'array', items: { type: 'object', properties: {
    index: { anyOf: [integer, { type: 'null' }] }, active: { type: ['boolean', 'null'] },
  } } },
} } }
const input = { id: '003', count: '500', include: 'false', rows: [{ index: '0', active: 'true' }, { index: null }] }
const expected = { id: '003', count: 500, include: false, rows: [{ index: 0, active: true }, { index: null }] }
const patch = '*** Begin Patch\r\n*** Update File: x.txt\r\n@@\r\n-old\r\n+你好\r\n*** End Patch\r\n'
const patchTool = { name: 'apply_patch', parameters: { type: 'object', properties: { input: string }, required: ['input'] } }

async function callsOf(response, stream) {
  assert.equal(response.status, 200)
  if (!stream) return (await response.json()).choices[0].message.tool_calls
  const chunks = await readChunks(response)
  assert.equal(chunks.at(-1).choices[0].finish_reason, 'tool_calls')
  return chunks.flatMap(c => c.choices[0].delta.tool_calls ?? [])
}

for (const client of ['plugin', 'http']) for (const stream of [false, true]) {
  test(client + ' normalizes only declared numeric and boolean fields on every call path, stream=' + stream, async t => {
    const wire = tag('Read_Metrics', input)
    const scripts = [
      [delta(wire.slice(0, 38)), delta(wire.slice(38)), complete(wire)],
      [complete(wire.slice(0, -5))],
      [complete('<tool_call>' + JSON.stringify({ function: { name: 'read_metrics', arguments: JSON.stringify(input) } }) + '</tool_call>')],
      native('Read_Metrics', input),
    ]
    const { chat } = await startChatClient(t, client, () => scripts.shift())
    for (let i = 0; i < 4; i++) {
      const response = await chat({ messages: [user('Metrics ' + i)], tools: [{ type: 'function', function: metrics }], stream })
      const calls = await callsOf(response, stream)
      assert.equal(calls.length, 1)
      assert.equal(calls[0].function.name, metrics.name)
      assert.deepEqual(JSON.parse(calls[0].function.arguments), expected)
    }
  })

  test(client + ' preserves patch bytes for parallel, recovered and native calls, stream=' + stream, async t => {
    const block = tag('apply_patch', patch)
    const scripts = [
      [delta(block + tag('apply_patch', { input: patch })), complete('')],
      [complete(block.slice(0, -12))],
      native('apply_patch', patch),
    ]
    const { chat } = await startChatClient(t, client, () => scripts.shift())
    for (const n of [2, 1, 1]) {
      const calls = await callsOf(await chat({ messages: [user('patch')], tools: [patchTool], stream }), stream)
      assert.equal(calls.length, n)
      for (const c of calls) {
        assert.equal(c.function.name, 'apply_patch')
        assert.deepEqual(JSON.parse(c.function.arguments), { input: patch })
      }
    }
  })
}

test('preserve noncanonical, ambiguous, undeclared and unsupported values without mutating input', () => {
  const special = ['01', ' 1', '1 ', '+1', '-1', '1.2', '1e3', '', '9007199254740992', '9007199254740993']
  const values = {
    ids: special, labels: ['True', 'FALSE', '1', 'yes'], unknown: '1', union: '2', ambiguous: '3',
    tuple: ['4'], literal: 'false', combined: '4', n: '9007199254740991', nullable: 'true',
  }
  const parameters = { properties: {
    ids: { type: 'array', items: integer }, labels: { type: 'array', items: boolean },
    union: { type: ['integer', 'string'] }, ambiguous: { oneOf: [string, integer] },
    tuple: { type: 'array', items: integer, prefixItems: [string] }, literal: string,
    combined: { type: 'integer', allOf: [string] }, n: { type: 'number' }, nullable: { oneOf: [boolean, { type: 'null' }] },
  } }
  const tool = { name: 'test', parameters }
  const original = structuredClone(values)
  const { normalizeArguments } = createToolCatalog([tool])
  assert.deepEqual(normalizeArguments('test', values), { ...original, n: Number.MAX_SAFE_INTEGER, nullable: true })
  assert.deepEqual(values, original)
  assert.deepEqual(normalizeArguments('other', values), original)
  assert.deepEqual(createToolCatalog([tool, tool]).normalizeArguments('test', values), original)
})

test('only a complete patch for a declared string input can become an object', async t => {
  let text
  const { request } = await startChatFixture(t, { script: () => [complete(text)] })
  for (const [tools, name, raw] of [
    [[metrics], 'apply_patch', patch],
    [[metrics, patchTool], 'read_metrics', patch],
    [[{ name: 'apply_patch', parameters: { properties: { diff: string } } }], 'apply_patch', patch],
    [[{ name: 'apply_patch', parameters: { properties: { input: integer } } }], 'apply_patch', patch],
    [[{ name: 'apply_patch', parameters: { ...patchTool.parameters, required: ['input', 'path'] } }], 'apply_patch', patch],
    ...[patch.slice(0, -10), patch + 'more', '*** Begin Patch\n*** End Patch', patch + patch, 'plain text']
      .map(value => [[patchTool], 'apply_patch', value]),
  ]) {
    text = tag(name, raw)
    const calls = await callsOf(await request({ tools, messages: [user('edit')] }), false)
    assert.deepEqual(calls.map(c => c.function.name), [INVALID_CALL_TOOL])
  }
})

test('a normalized native search call uses the client name and typed arguments in the follow-up', async t => {
  const tools = [{ name: 'WebSearch', input_schema: { properties: { count: integer } } }]
  const events = [native('client_WebSearch', { count: '2' }), [delta('done'), complete('done')]]
  const { request, fake } = await startChatFixture(t, { script: () => events.shift() })
  const messages = [user('Search')]
  const first = (await (await request({ messages, tools })).json()).choices[0].message
  const [call] = first.tool_calls
  assert.deepEqual(call.function, { name: 'WebSearch', arguments: '{"count":2}' })
  messages.push(first, { role: 'tool', tool_call_id: call.id, content: 'ok' })
  assert.equal((await request({ messages, tools })).status, 200)
  const [a, b] = fake.state.userMessages
  assert.equal(a.threadId, b.threadId)
  assert.ok(b.payload.text.includes('[called tool client_WebSearch({"count":2})]'))
})

test('an echoed raw suffix and quoted repeat do not reissue a completed typed call', async t => {
  const raw = tag('read_metrics', input)
  const events = [[complete(raw)], [complete(raw.slice(-33))], [complete(raw + 'Done.')]]
  const { request, fake } = await startChatFixture(t, { script: () => events.shift() })
  const messages = [user('read')]
  const ask = () => request({ messages, tools: [metrics] })
  const first = (await (await ask()).json()).choices[0].message
  assert.deepEqual(JSON.parse(first.tool_calls[0].function.arguments), expected)
  messages.push(first, { role: 'tool', tool_call_id: first.tool_calls[0].id, content: 'ok' })
  const last = (await (await ask()).json()).choices[0].message
  assert.equal(last.content, 'Done.')
  assert.ok(!last.tool_calls?.length)
  assert.equal(fake.state.userMessages.length, 3)
  assert.equal(new Set(fake.state.userMessages.map(m => m.threadId)).size, 1)
})
