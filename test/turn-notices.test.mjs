import assert from 'node:assert/strict'
import { test } from 'node:test'
import { _internal } from '../index.mjs'
import { INVALID_CALL_TOOL } from '../lib/handler.mjs'
import { frameBytes, UPSTREAM_TEXT_LIMIT } from '../lib/translate.mjs'
import { startChatFixture } from './helpers/chat-fixture.mjs'

const status = text => ({ type: 'status', payload: { status: text } })
const text = value => ({ type: 'text_delta', payload: { delta: value } })
const complete = { type: 'message_complete', payload: {} }
const largeMessages = [
  { role: 'system', content: 'S'.repeat(40 * 1024) },
  { role: 'user', content: 'Q'.repeat(30 * 1024) },
]
const clippedPrefix = '为适应 Quick 的消息长度限制，已截短'

function instructionLabel(source, payload) {
  const prompt = payload.custom_prompt
  const retained = prompt.slice(prompt.indexOf('\n\n') + 2)
  const parts = retained.split('\n…[middle truncated]…\n')
  assert.equal(parts.length, 2)
  assert.ok(source.startsWith(parts[0]) && source.endsWith(parts[1]))
  const bytes = Buffer.byteLength(source) - parts.reduce((sum, part) => sum + Buffer.byteLength(part), 0)
  return '系统指令（省略 ' + bytes + ' 字节）'
}

function largeNotice(frame) {
  return clippedPrefix + instructionLabel(largeMessages[0].content, frame.payload) + '、本轮用户消息。'
}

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
  test(transport + ' adds field meanings only after retaining the caller instructions and question', async t => {
    const { fake, request } = await startChatFixture(t, { script: () => [text('{"ok":true}'), complete] })
    const tools = withNotes => Array.from({ length: 20 }, (_, i) => {
      const properties = Object.fromEntries(Array.from({ length: 10 }, (_, j) => ['value_' + j, {
        type: 'number', ...(withNotes && { description: 'Distance in nautical miles for route ' + i + ', checkpoint ' + j + '.' }),
      }]))
      properties.kind = { type: 'string', description: 'Must use the archived label.' }
      return { name: 'lookup_route_' + i, parameters: { type: 'object', properties, required: ['kind', 'value_9'] } }
    })
    for (const [size, reuse] of [[24000, false], [40000, false], [58000, true], [68000, true]]) {
      const rule = 'Show the catalog date in UTC.\n"归档🌱"'
      const offset = Math.floor(size * 0.57)
      const source = 'x'.repeat(offset) + rule + 'y'.repeat(size - offset - Buffer.byteLength(rule))
      const frames = []
      for (const withNotes of [false, true]) {
        const messages = [{ role: 'developer', content: source }, { role: 'user', content: 'Look up the route title.' }]
        const options = { identity: [transport, size, withNotes].join('-') }
        const send = annotated => request({ messages, tools: tools(annotated), stream, response_format: { type: 'json_object' } }, options)
          .then(r => readMessage(r, stream))
        let firstId
        if (reuse) {
          const reply = await send(false)
          firstId = fake.state.userMessages.at(-1).threadId
          messages.push(reply, { role: 'user', content: 'Continue the route lookup.' })
        }
        const reply = await send(withNotes)
        const { threadId, payload } = fake.state.userMessages.at(-1)
        assert.equal(reply.content, '{"ok":true}')
        if (reuse) assert.equal(threadId, firstId)
        else assert.match(payload.text, /Must use the archived label/)
        assert.ok(payload.text.endsWith(messages.at(-1).content))
        assert.ok(frameBytes(threadId, payload) <= UPSTREAM_TEXT_LIMIT)
        frames.push({
          prompt: payload.custom_prompt, notice: reply.reasoning_content || '',
          notes: (payload.text.match(/Distance in nautical miles/g) || []).length,
        })
      }
      const [baseline, annotated] = frames
      assert.equal(annotated.prompt, baseline.prompt)
      assert.equal(annotated.notice, baseline.notice)
      assert.equal(baseline.notes, 0)
      if (size === 68000) assert.match(baseline.notice, /省略 \d+ 字节/)
      else assert.ok(annotated.prompt.endsWith(source))
      if (size === 24000) assert.equal(annotated.notes, 200)
      if (size === 40000 || size === 58000) assert.ok(annotated.notes > 0 && annotated.notes < 200)
    }
  })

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
      largeNotice(fake.state.userMessages[0]), '[quick] Preparing the request', 'Thinking.', '[quick] Finished the step',
    ])
    await readMessage(await send([...largeMessages, message, { role: 'user', content: 'continue' }]), stream)
    assert.equal(fake.state.userMessages.length, 2)
    assert.equal(fake.state.userMessages[1].threadId, fake.state.userMessages[0].threadId)
    assert.equal(fake.state.userMessages[1].payload.text, 'continue')
  })

  test(transport + ' reports only the successful stale-thread retry’s omitted UTF-8 instruction bytes', async t => {
    let attempts = 0
    const answer = '{"ok":true}'
    const { request, fake } = await startChatFixture(t, { script: () => ++attempts === 2
      ? [{ type: 'error', payload: { message: 'thread expired' } }]
      : [text(answer), complete] })
    const system = { role: 'system', content: 'BEGIN\n' + '\t"例"\\🌱\n'.repeat(6500) + 'END' }
    const messages = [system, { role: 'user', content: 'Opening. ' + 'A'.repeat(6000) }]
    const send = () => request({ messages, stream, response_format: { type: 'json_object' } }).then(r => readMessage(r, stream))
    const first = await send()
    messages.push(first, { role: 'user', content: 'Continue.' })
    const next = await send()
    const [original, rejected, retry] = fake.state.userMessages
    assert.equal(original.threadId, rejected.threadId)
    assert.notEqual(rejected.threadId, retry.threadId)
    const label = frame => instructionLabel(system.content, frame.payload)
    assert.notEqual(label(rejected), label(retry))
    assert.equal(first.reasoning_content.trim(), clippedPrefix + label(original) + '。')
    assert.equal(next.reasoning_content.trim(), clippedPrefix + label(retry) + '。')
    assert.equal(next.content, answer)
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
  const { request, fake } = await startChatFixture(t, { script: async () => {
    await gate.promise
    return [text('First.'), text(' Second.'), complete]
  } })
  const response = await request({ messages: largeMessages, stream: true }, { headerWaitMs: 30 })
  // The notice is available to the client while the model is still silent.
  const reader = response.clone().body.getReader()
  let prefix = ''
  while (!prefix.includes(clippedPrefix)) {
    const { value, done } = await reader.read()
    assert.equal(done, false)
    prefix += new TextDecoder().decode(value)
  }
  const cancelled = reader.cancel()
  gate.resolve()
  const message = await readMessage(response, true)
  await cancelled
  assert.equal(message.reasoning_content.trim(), largeNotice(fake.state.userMessages[0]))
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

test('extra instruction loss on an internal tool-result continuation is reported for that frame', async t => {
  const block = '<tool_call>{"name":"lookup_card","arguments":{"card_id":"R-18"}}</tool_call>'
  const outputs = [block, block.slice(block.indexOf('R-18')), '{"ok":true}']
  const { request, fake } = await startChatFixture(t, { script: () => [text(outputs.shift()), complete] })
  const system = 'Ω中🌱'.repeat(10000)
  const messages = [{ role: 'system', content: system }, { role: 'user', content: 'Look up card R-18.' }]
  const send = () => request({ messages, tools: [{ name: 'lookup_card' }], stream: true }).then(r => readMessage(r, true))
  const first = await send()
  messages.push(first, { role: 'tool', tool_call_id: first.tool_calls[0].id, content: 'OK' })
  const next = await send()
  const [, result, continuation] = fake.state.userMessages
  assert.equal(result.threadId, continuation.threadId)
  assert.ok(continuation.payload.text.length > result.payload.text.length)
  assert.deepEqual(next.reasoning_content.trim().split(/\n+/), [
    clippedPrefix + instructionLabel(system, result.payload) + '。',
    '继续处理已返回的工具结果时，已截短' + instructionLabel(system, continuation.payload) + '。',
  ])
  assert.equal(next.content, '{"ok":true}')
  assert.deepEqual(next.tool_calls, [])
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
    const label = what === '系统指令' ? instructionLabel(body.messages[0].content, fake.state.userMessages.at(-1).payload) : what
    assert.equal(message.reasoning_content.trim(), clippedPrefix + label + '。')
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
