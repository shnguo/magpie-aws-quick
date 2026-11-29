import assert from 'node:assert/strict'
import { test } from 'node:test'
import { _internal } from '../index.mjs'
import { INVALID_CALL_TOOL } from '../lib/handler.mjs'
import { startChatFixture } from './helpers/chat-fixture.mjs'

const status = text => ({ type: 'status', payload: { status: text } })
const text = value => ({ type: 'text_delta', payload: { delta: value } })
const complete = { type: 'message_complete', payload: {} }
const largeMessages = [
  { role: 'system', content: 'S'.repeat(40 * 1024) },
  { role: 'user', content: 'Q'.repeat(30 * 1024) },
]
const truncation = '为适应 Quick 的消息长度限制，已截短系统指令、本轮用户消息。'

async function readMessage(response, stream) {
  assert.equal(response.status, 200)
  if (!stream) return (await response.json()).choices[0].message
  const data = (await response.text()).trim().split('\n\n').map(line => line.slice('data: '.length))
  assert.equal(data.pop(), '[DONE]')
  const deltas = data.flatMap(line => JSON.parse(line).choices.map(choice => choice.delta))
  return {
    role: 'assistant',
    content: deltas.map(item => item.content || '').join(''),
    reasoning_content: deltas.map(item => item.reasoning_content || '').join(''),
    tool_calls: deltas.flatMap(item => item.tool_calls ?? []),
  }
}

for (const stream of [false, true]) {
  const transport = stream ? 'SSE' : 'JSON'
  test(transport + ' keeps early and late notices in reasoning and reuses the echoed JSON response', async t => {
    const answer = '{"answer":42}'
    const { fake, outpostMgr, sessions } = await startChatFixture(t, { script: () => [
      status('Preparing the request'), { type: 'turn_usage', payload: { input_tokens: 12 } },
      { type: 'thinking_delta', payload: { delta: 'Thinking.' } },
      text(answer), status('Finished the step'), complete,
    ] })
    const quick = _internal.makeFetch(outpostMgr, {}, sessions)
    const send = messages => quick('http://quick.test/v1/chat/completions', {
      method: 'POST', body: JSON.stringify({ messages, stream, response_format: { type: 'json_object' } }),
    })
    const message = await readMessage(await send(largeMessages), stream)
    assert.equal(message.content, answer)
    assert.deepEqual(message.reasoning_content.split('\n').filter(Boolean), [
      truncation, '[quick] Preparing the request', 'Thinking.', '[quick] Finished the step',
    ])
    await readMessage(await send([...largeMessages, message, { role: 'user', content: 'continue' }]), stream)
    assert.equal(fake.state.userMessages.length, 2)
    assert.equal(fake.state.userMessages[1].threadId, fake.state.userMessages[0].threadId)
    assert.equal(fake.state.userMessages[1].payload.text, 'continue')
  })

  test(transport + ' reports a malformed tool in reasoning and preserves the placeholder and its follow-up', async t => {
    const messages = [{ role: 'user', content: 'Read the record.' }]
    const tools = [{ name: 'Read', parameters: { type: 'object' } }]
    const retryCall = '<tool_call>{"name":"Read","arguments":{"id":"fixture"}}</tool_call>'
    const { request, fake } = await startChatFixture(t, { script: p => [
      text(p.text.includes('[Note: your previous tool call') ? retryCall : '<tool_call>{"name":"Read","arguments":'), complete,
    ] })
    const message = await readMessage(await request({ messages, tools, stream }), stream)
    assert.equal(message.content, '')
    assert.match(message.reasoning_content, /模型的工具调用没写完/)
    assert.doesNotMatch(message.reasoning_content, /<\/?tool_call>/)
    assert.equal(message.tool_calls.length, 1)
    const [call] = message.tool_calls
    assert.equal(call.function.name, INVALID_CALL_TOOL)
    assert.deepEqual(JSON.parse(call.function.arguments), { tool: 'Read', reason: 'unterminated' })
    const follow = [...messages, message, { role: 'tool', tool_call_id: call.id, content: 'Unknown tool.' }]
    const corrected = await readMessage(await request({ messages: follow, tools, stream }), stream)
    assert.equal(corrected.tool_calls.length, 1)
    assert.equal(corrected.tool_calls[0].function.name, 'Read')
    assert.deepEqual(JSON.parse(corrected.tool_calls[0].function.arguments), { id: 'fixture' })
    const [first, second] = fake.state.userMessages
    assert.equal(second.threadId, first.threadId)
    assert.match(second.payload.text, /was cut off before/)
    const retry = second.payload.text.match(/\[Note: [^\n]+/)[0]
    assert.doesNotMatch(retry, /<\/?tool_call>/)
    assert.doesNotMatch(second.payload.text, /模型的工具调用没写完/)
  })
}

for (const [code, failure] of [[429, { code: 'usage_limit' }], [502, { message: 'gateway error' }]]) {
  test('buffered notices preserve pre-header HTTP ' + code, async t => {
    const { request } = await startChatFixture(t, { script: () => [
      status('Preparing the request'), { type: 'turn_usage', payload: { input_tokens: 12 } }, { type: 'error', payload: failure },
    ] })
    const response = await request({ messages: largeMessages, stream: true }, { identity: t.name, headerWaitMs: 5000 })
    assert.equal(response.status, code)
    assert.equal((await response.json()).error.code, code)
  })
}

test('header deadline releases a buffered truncation notice and delivers the pending text once', { timeout: 5000 }, async t => {
  const gate = Promise.withResolvers()
  t.after(gate.resolve)
  const { request } = await startChatFixture(t, { script: async () => {
    await gate.promise
    return [text('First.'), text(' Second.'), complete]
  } })
  const response = await request({ messages: largeMessages, stream: true }, { headerWaitMs: 30 })
  // The notice is available to the client while the model is still silent.
  const reader = response.clone().body.getReader()
  let prefix = ''
  while (!prefix.includes(truncation)) {
    const { value, done } = await reader.read()
    assert.equal(done, false)
    prefix += new TextDecoder().decode(value)
  }
  const cancelled = reader.cancel()
  gate.resolve()
  const message = await readMessage(response, true)
  await cancelled
  assert.equal(message.reasoning_content.trim(), truncation)
  assert.equal(message.content, 'First. Second.')
})

for (const stream of [false, true]) {
  test((stream ? 'SSE' : 'JSON') + ' rejects ordinary empty completions before notices or a cached reply', async t => {
    const { fake, request, sessions } = await startChatFixture(t, { script: () => [complete] })
    const tools = [{ name: 'Read', description: 'Detail. '.repeat(12_000) }]
    const response = await request({ messages: largeMessages, tools, stream }, { headerWaitMs: 5000 })
    assert.equal(response.status, 502)
    assert.match((await response.json()).error.message, /without an answer or a client tool call/)
    assert.equal(fake.state.userMessages.length, 1)
    assert.equal(sessions.size, 0)
  })
}

test('a whitespace-only completion fails before streaming headers', async t => {
  const { request, sessions } = await startChatFixture(t, { script: () => [text('  \n'), complete] })
  const r = await request({ messages: [{ role: 'user', content: 'Hello.' }], stream: true })
  assert.equal(r.status, 502)
  assert.match((await r.json()).error.message, /without an answer or a client tool call/)
  assert.equal(sessions.size, 0)
})

test('reasoning and usage followed by an empty stream end produce an SSE error and no stop', async t => {
  const { fake, request, sessions } = await startChatFixture(t, { script: () => [
    { type: 'thinking_delta', payload: { delta: 'Thinking.' } },
    { type: 'turn_usage', payload: { input_tokens: 9 } }, { type: 'stream_ended', payload: {} },
  ] })
  const response = await request({ messages: largeMessages, stream: true })
  assert.equal(response.status, 200)
  const events = (await response.text()).trim().split('\n\n').slice(0, -1).map(line => JSON.parse(line.slice(6)))
  assert.equal(events.at(-1).error.code, 502)
  assert.ok(events.some(e => e.choices?.[0]?.delta?.reasoning_content === 'Thinking.'))
  assert.ok(!events.some(e => e.choices?.[0]?.finish_reason === 'stop'))
  assert.equal(sessions.size, 0)
  assert.equal(fake.state.userMessages.length, 1)
})

test('clipping notices identify the system, history and tool-result cases independently', async t => {
  const user = content => ({ role: 'user', content })
  const { request, fake } = await startChatFixture(t, { script: p => [
    { type: 'message_complete', payload: { text: p.text.includes('Run the scan.')
      ? '<tool_call>{"name":"scan","arguments":{}}</tool_call>' : 'Done.' } },
  ] })
  const check = async (body, what) => {
    const message = await readMessage(await request(body), false)
    assert.equal(message.reasoning_content.trim(), '为适应 Quick 的消息长度限制，已截短' + what + '。')
    assert.equal(message.content, 'Done.')
  }
  await check({ messages: [{ role: 'system', content: 'x'.repeat(73 * 1024) }, user('Now.')] }, '系统指令')
  await check({ messages: [user('x'.repeat(73 * 1024)), { role: 'assistant', content: 'OK.' }, user('Next.')] }, '对话历史')
  const messages = [user('Run the scan.')], tools = [{ name: 'scan' }]
  const first = await readMessage(await request({ messages, tools }), false)
  const result = { role: 'tool', tool_call_id: first.tool_calls[0].id, content: 'x'.repeat(73 * 1024) }
  await check({ messages: [...messages, first, result, user('Summarize.')], tools }, '工具结果')
  assert.equal(fake.state.userMessages.at(-1).threadId, fake.state.userMessages.at(-2).threadId)
})
