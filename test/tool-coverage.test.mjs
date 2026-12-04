import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createToolCallParser } from '../lib/tools.mjs'
import { startChatFixture } from './helpers/chat-fixture.mjs'

const lookup = {
  type: 'function',
  function: { name: 'lookup', description: 'Look up a key', parameters: {
    type: 'object', properties: { key: { type: 'string' } }, required: ['key'],
  } },
}
const summarize = { type: 'function', function: { name: 'summarize', parameters: { type: 'object' } } }
const forcedLookup = { type: 'function', function: { name: 'lookup' } }
const block = value => '<tool_call>' + JSON.stringify(value) + '</tool_call>'
const textEvent = delta => ({ type: 'text_delta', payload: { delta } })
const complete = { type: 'message_complete', payload: {} }

const cardTool = { type: 'function', function: { name: 'lookup_card', parameters: {
  type: 'object', properties: { card_id: { type: 'string' } }, required: ['card_id'],
} } }
const cardArgs = { card_id: 'R-18' }
const cardQuestion = { role: 'user', content: 'Look up card R-18 and tell me its title.' }
const cardCall = name => block({ name, arguments: cardArgs })

async function readSse(response) {
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /text\/event-stream/)
  const lines = (await response.text()).trimEnd().split('\n\n')
  assert.equal(lines.pop(), 'data: [DONE]')
  return lines.map(line => JSON.parse(line.slice('data: '.length)))
}

for (const stream of [false, true]) {
  test((stream ? 'SSE' : 'JSON') + ' dispatches mixed-case lookup_card and consumes its result on the same Smart thread', async t => {
    const { request, fake } = await startChatFixture(t, { script: p => p.text.endsWith('Sample.')
      ? [textEvent('Card title: Sample.'), complete]
      : [textEvent(cardCall('Lookup_Card').slice(0, 21)), textEvent(cardCall('Lookup_Card').slice(21)), complete] })
    for (const tool_choice of ['auto', 'required', { type: 'function', function: { name: 'lookup_card' } }]) {
      const response = await request({ model: 'smart', messages: [cardQuestion], tools: [cardTool], tool_choice, stream })
      assert.equal(response.status, 200)
      const choices = stream ? (await readSse(response)).flatMap(e => e.choices) : (await response.json()).choices
      assert.equal(choices.at(-1).finish_reason, 'tool_calls')
      const calls = choices.flatMap(c => (c.delta ?? c.message).tool_calls ?? [])
      assert.deepEqual(calls.map(c => c.function.name), ['lookup_card'])
      assert.deepEqual(JSON.parse(calls[0].function.arguments), cardArgs)
      const follow = await request({ model: 'smart', tools: [cardTool], messages: [
        cardQuestion, { role: 'assistant', content: '', tool_calls: calls },
        { role: 'tool', tool_call_id: calls[0].id, content: 'Sample.' },
      ] })
      assert.equal((await follow.json()).choices[0].message.content, 'Card title: Sample.')
      const [first, second] = fake.state.userMessages.slice(-2)
      assert.equal(second.threadId, first.threadId)
      assert.match(second.payload.text, /\[call #1: lookup_card\]\nSample\./)
    }
    assert.equal(new Set(fake.state.userMessages.map(m => m.threadId)).size, 3)
  })
}

test('case collisions keep exact tool names and never dispatch an ambiguous reply in either declaration order', async t => {
  let name
  const { request } = await startChatFixture(t, { script: () => [textEvent(cardCall(name)), complete] })
  for (const names of [['lookup_card', 'LOOKUP_CARD'], ['LOOKUP_CARD', 'lookup_card']]) {
    const send = tool_choice => request({ messages: [cardQuestion], tools: names.map(name => ({ name })), tool_choice })
    for (name of names) {
      const reply = await (await send('required')).json()
      assert.deepEqual(reply.choices[0].message.tool_calls.map(c => c.function.name), [name])
    }
    name = 'Lookup_Card'
    for (const choice of ['auto', 'required']) {
      const response = await send(choice)
      assert.equal(response.status, 502)
      assert.match((await response.json()).error.message, /ambiguous.*Lookup_Card/i)
    }
    const forced = await (await send({ type: 'tool', name: 'lookup_card' })).json()
    assert.deepEqual(forced.choices[0].message.tool_calls.map(c => c.function.name), ['lookup_card'])
  }
})

test('native events use eligible wire names and leave ambiguous or built-in search events with Quick', async t => {
  let eventName
  const { request } = await startChatFixture(t, { script: () => [
    { type: 'tool_arguments', payload: { tool_id: 'one', tool_name: eventName, arguments: cardArgs } },
    { type: 'tool_result', payload: { tool_id: 'one' } }, textEvent('Quick completed.'), complete,
  ] })
  for (const [names, incoming, expected] of [
    [['lookup_card', 'LOOKUP_CARD'], 'Lookup_Card', null],
    [['LOOKUP_CARD', 'lookup_card'], 'Lookup_Card', null],
    [['lookup_card', 'LOOKUP_CARD'], 'LOOKUP_CARD', 'LOOKUP_CARD'],
    [['lookup_card'], 'Lookup_Card', 'lookup_card'],
    [['web_search'], 'WEB_SEARCH', null],
    [['web_search'], 'CLIENT_WEB_SEARCH', 'web_search'],
  ]) {
    eventName = incoming
    const response = await request({ messages: [cardQuestion], tools: names.map(name => ({ name })) })
    const message = (await response.json()).choices[0].message
    if (expected) assert.deepEqual(message.tool_calls.map(c => c.function.name), [expected])
    else {
      assert.equal(message.tool_calls, undefined)
      assert.equal(message.content, 'Quick completed.')
    }
  }
})

test('text calls recognize both the client search name and its wire alias', async t => {
  let name
  const { request } = await startChatFixture(t, { script: () => [textEvent(cardCall(name)), complete] })
  for (name of ['WebSearch', 'webSearch', 'CLIENT_WEBSEARCH']) {
    const response = await request({ messages: [cardQuestion], tools: [{ name: 'WebSearch' }], tool_choice: 'required' })
    assert.equal(response.status, 200)
    assert.deepEqual((await response.json()).choices[0].message.tool_calls.map(c => c.function.name), ['WebSearch'])
  }
})

test('a confirmed replay from an older mixed-case tool response does not dispatch the completed lookup again', async t => {
  const original = cardCall('Lookup_Card')
  const acknowledged = { id: 'card1', function: { name: 'Lookup_Card', arguments: JSON.stringify(cardArgs) } }
  const messages = [cardQuestion, { role: 'assistant', tool_calls: [acknowledged] },
    { role: 'tool', tool_call_id: acknowledged.id, content: 'Sample.' }]
  const { request } = await startChatFixture(t, { script: () => [
    textEvent(original.slice(original.indexOf('R-18'))), textEvent(cardCall('LOOKUP_CARD')), textEvent('Sample.'), complete,
  ] })
  const response = await request({ messages, tools: [cardTool] })
  const message = (await response.json()).choices[0].message
  assert.equal(message.content, 'Sample.')
  assert.equal(message.tool_calls, undefined)
})

for (const stream of [false, true]) {
  for (const sources of ['text/text', 'native/native', 'text/native', 'native/text']) {
    test('parallel_tool_calls false returns only the first R-18 call from ' + sources + (stream ? ' over SSE' : ' as JSON'), async t => {
      const secondArgs = { key: 'undispatched-city' }
      const native = (tool_id, tool_name, args) => ({ type: 'tool_arguments', payload: { tool_id, tool_name, arguments: args } })
      const [first, second] = sources.split('/')
      const { request, fake } = await startChatFixture(t, { script: p => p.text.includes('R18_RESULT')
        ? [textEvent('Card title: Sample.'), complete]
        : [
          first === 'text' ? textEvent(cardCall('Lookup_Card')) : native('a', 'Lookup_Card', cardArgs),
          second === 'text' ? textEvent(block({ name: 'lookup_city', arguments: secondArgs })) : native('b', 'lookup_city', secondArgs),
          complete,
        ] })
      const tools = [cardTool, { name: 'lookup_city' }]
      const response = await request({ model: 'smart', messages: [cardQuestion], tools, parallel_tool_calls: false, stream })
      assert.equal(response.status, 200)
      const choices = stream ? (await readSse(response)).flatMap(e => e.choices) : (await response.json()).choices
      assert.equal(choices.at(-1).finish_reason, 'tool_calls')
      const calls = choices.flatMap(c => (c.delta ?? c.message).tool_calls ?? [])
      assert.deepEqual(calls.map(c => [c.function.name, JSON.parse(c.function.arguments)]), [['lookup_card', cardArgs]])
      assert.ok(calls[0].id)
      if (stream) assert.equal(calls[0].index, 0)
      const messages = [cardQuestion, { role: 'assistant', content: '', tool_calls: calls },
        { role: 'tool', tool_call_id: calls[0].id, content: 'R18_RESULT' }]
      const follow = await request({ model: 'smart', tools, messages, parallel_tool_calls: false })
      assert.equal((await follow.json()).choices[0].message.content, 'Card title: Sample.')
      const [opening, resumed] = fake.state.userMessages
      assert.equal(resumed.threadId, opening.threadId)
      for (const frame of [opening, resumed]) {
        assert.match(frame.payload.text, /at most one client tool call this turn/)
        assert.doesNotMatch(frame.payload.text, /several blocks are allowed/)
      }
      assert.match(resumed.payload.custom_prompt, /received only the first tool call/)
      assert.match(resumed.payload.text, /\[call #1: lookup_card\]\nR18_RESULT/)
      assert.doesNotMatch(resumed.payload.text, /undispatched-city|\[call #2/)
    })
  }
}

test('single-call native salvage finishes when a sibling has not supplied its arguments', { timeout: 5000 }, async t => {
  const { request, fake } = await startChatFixture(t, { script: () => [
    { type: 'tool_start', payload: { tool_id: 'first', tool_name: 'lookup_card' } },
    { type: 'tool_start', payload: { tool_id: 'second', tool_name: 'lookup_city' } },
    { type: 'tool_arguments', payload: { tool_id: 'first', tool_name: 'lookup_card', arguments: cardArgs } },
    { type: 'tool_result', payload: { tool_id: 'first' } },
  ] })
  const response = await request({ model: 'smart', messages: [cardQuestion], tools: [cardTool, { name: 'lookup_city' }],
    parallel_tool_calls: false }, { idleTimeoutMs: 1500 })
  assert.equal(response.status, 200)
  const calls = (await response.json()).choices[0].message.tool_calls
  assert.deepEqual(calls.map(c => c.function.name), ['lookup_card'])
  assert.equal(fake.state.userMessages.length, 1)
})

test('a named single call retains its choice check and discards an extra incomplete call', async t => {
  let reply = block({ name: 'lookup_city', arguments: {} })
  const { request } = await startChatFixture(t, { script: () => [textEvent(reply), complete] })
  const body = { model: 'smart', messages: [cardQuestion], tools: [cardTool, { name: 'lookup_city' }],
    parallel_tool_calls: false, tool_choice: { type: 'function', function: { name: 'lookup_card' } } }
  assert.equal((await request(body)).status, 502)
  reply = cardCall('lookup_card') + '<tool_call>{"name":"lookup_city","arguments":{"city":'
  const choices = (await (await request(body)).json()).choices
  assert.deepEqual(choices[0].message.tool_calls.map(c => c.function.name), ['lookup_card'])
  assert.equal(choices[0].message.reasoning_content, undefined)
})

test('a single-call restriction lasts one turn and a parallel follow-up may dispatch both calls', async t => {
  const { request, fake } = await startChatFixture(t, { script: p => [
    textEvent(block({ name: 'lookup_card', arguments: { card_id: p.text.includes('Earlier lookup complete.') ? 'R-19' : 'R-18' } })),
    textEvent(block({ name: 'lookup_city', arguments: { key: 'a' } })), complete,
  ] })
  const tools = [cardTool, { name: 'lookup_city' }]
  const first = await request({ messages: [cardQuestion], tools, tool_choice: 'required', parallel_tool_calls: false })
  const message = (await first.json()).choices[0].message
  assert.equal(message.tool_calls.length, 1)
  const next = await request({ messages: [cardQuestion, message, { role: 'tool', tool_call_id: message.tool_calls[0].id, content: 'Earlier lookup complete.' }],
    tools, parallel_tool_calls: true })
  const calls = (await next.json()).choices[0].message.tool_calls
  assert.deepEqual(calls.map(c => c.function.name), ['lookup_card', 'lookup_city'])
  assert.deepEqual(JSON.parse(calls[0].function.arguments), { card_id: 'R-19' })
  assert.equal(fake.state.userMessages[0].threadId, fake.state.userMessages[1].threadId)
})

test('parallel streamed calls keep their arguments and associate reversed results on reuse and replay', async t => {
  const firstArgs = { key: 'north "A" </tool_call>' }, secondArgs = { key: '南🌱' }
  const callText = block({ function: { name: 'lookup', arguments: JSON.stringify(firstArgs) } }) +
    block({ name: 'lookup', arguments: secondArgs })
  let turn = 0
  const script = () => {
    if (turn++ === 0) {
      const chunks = Array.from(callText.matchAll(/[\s\S]{1,5}/gu), m => textEvent(m[0]))
      return [textEvent('Checking. '), ...chunks, { type: 'message_complete', payload: { text: 'Checking. ' + callText } }]
    }
    return [textEvent('Results received.'), complete]
  }
  const { request, fake } = await startChatFixture(t, { script })
  const frames = fake.state.userMessages
  const messages = [{ role: 'user', content: 'Compare the two lookups.' }]
  const events = await readSse(await request({ messages, tools: [lookup], tool_choice: forcedLookup, stream: true }))
  const choices = events.map(event => event.choices[0])
  assert.equal(choices.at(-1).finish_reason, 'tool_calls')
  const content = choices.map(c => c.delta.content ?? '').join('')
  assert.equal(content, 'Checking. ')
  const calls = choices.flatMap(c => c.delta.tool_calls ?? [])
  assert.deepEqual(calls.map(c => c.index), [0, 1])
  assert.deepEqual(calls.map(c => c.function.name), ['lookup', 'lookup'])
  assert.deepEqual(calls.map(c => JSON.parse(c.function.arguments)), [firstArgs, secondArgs])
  assert.ok(calls.every(c => typeof c.id === 'string' && c.id.length > 0))
  assert.notEqual(calls[0].id, calls[1].id)
  messages.push(
    { role: 'assistant', content, tool_calls: calls.map(({ index, ...call }) => call) },
    { role: 'tool', tool_call_id: calls[1].id, content: 'RESULT_B' },
    { role: 'tool', tool_call_id: calls[0].id, content: 'RESULT_A' },
  )
  const continuation = await request({ messages, tools: [lookup, summarize] })
  assert.equal(continuation.status, 200)
  messages.push((await continuation.json()).choices[0].message)
  const resumed = frames[1]
  assert.equal(resumed.threadId, frames[0].threadId)
  assert.match(resumed.payload.text, /- summarize\n  parameters:/)
  assert.doesNotMatch(resumed.payload.text, /Compare the two lookups\./)

  // Removing the additional tool invalidates the catalog. The replay must still
  // identify each historical result against its call, in the client's order.
  messages.push({ role: 'user', content: 'Revisit those results.' })
  const replay = await request({ messages, tools: [lookup] })
  assert.equal(replay.status, 200)
  await replay.json()
  assert.notEqual(frames[2].threadId, resumed.threadId)
  assert.match(frames[2].payload.text, /Compare the two lookups\./)
  for (const { payload } of [resumed, frames[2]]) {
    assert.match(payload.text, /\[call #2: lookup\][^\n]*\nRESULT_B/)
    assert.match(payload.text, /\[call #1: lookup\][^\n]*\nRESULT_A/)
    assert.ok(payload.text.indexOf('RESULT_B') < payload.text.indexOf('RESULT_A'))
  }
})

test('invalid arguments never turn into an empty object or an array-valued client call', () => {
  for (const args of [null, true, 7, [], '{unfinished', '"scalar"', 'null', '[]']) {
    const parser = createToolCallParser()
    const malformed = block({ name: 'lookup', arguments: args })
    const valid = block({ name: 'lookup', arguments: { key: 'next' } })
    for (const char of malformed + valid) parser.push(char)
    const tail = parser.end()
    assert.deepEqual(parser.calls, [{ name: 'lookup', arguments: { key: 'next' } }], JSON.stringify(args))
    assert.equal(tail.dropped, 'invalid')
    assert.equal(tail.droppedName, 'lookup')
  }
})

test('an unavailable tool choice is rejected before the first Quick turn', async t => {
  const { request, fake } = await startChatFixture(t)
  const messages = [{ role: 'user', content: 'Look it up.' }]
  for (const body of [{ tools: [summarize], tool_choice: forcedLookup }, { tools: [], tool_choice: 'required' }]) {
    const response = await request({ messages, ...body })
    assert.equal(response.status, 400)
    assert.match((await response.json()).error.message, /unavailable|at least one declared tool/)
  }
  assert.equal(fake.state.userMessages.length, 0)
})

test('a native call with array arguments cannot satisfy a forced choice', async t => {
  const { request } = await startChatFixture(t, { script: () => [
    { type: 'tool_arguments', payload: { tool_id: 'id1', tool_name: 'lookup', arguments: ['invalid'] } },
    complete,
  ] })
  const messages = [{ role: 'user', content: 'Look it up.' }]
  const response = await request({ messages, tools: [lookup], tool_choice: forcedLookup })
  assert.equal(response.status, 502)
  assert.match((await response.json()).error.message, /without the required client tool call/)
})

test('a forced choice violation after a visible delta ends the stream with an error', async t => {
  const { request, fake } = await startChatFixture(t, { script: () => [
    textEvent('Checking.'), textEvent(block({ name: 'summarize', arguments: {} })), complete,
  ] })
  const events = await readSse(await request({
    messages: [{ role: 'user', content: 'Look it up.' }], tools: [lookup, summarize], tool_choice: forcedLookup, stream: true,
  }))
  assert.equal(fake.state.userMessages.length, 1)
  assert.equal(events.at(-1).error.code, 502)
  assert.match(events.at(-1).error.message, /different tool than the required lookup/)
  assert.equal(events.flatMap(e => e.choices ?? []).some(c => c.delta.tool_calls || c.finish_reason), false)
})

test('an intermediate Quick message with deltas does not mask a final complete-only tool call', async t => {
  const first = 'Checking the index. '
  const args = { key: 'south' }
  const { request } = await startChatFixture(t, { script: () => [
    { type: 'message_start', payload: { message_id: 'first' } },
    textEvent(first),
    { type: 'message_complete', payload: { message_id: 'first', text: first, continuation_expected: true } },
    { type: 'message_start', payload: { message_id: 'last' } },
    textEvent(''),
    { type: 'message_complete', payload: { message_id: 'last', text: block({ name: 'lookup', arguments: args }) } },
  ] })
  const response = await request({
    messages: [{ role: 'user', content: 'Look it up.' }], tools: [lookup], tool_choice: forcedLookup,
  })
  assert.equal(response.status, 200)
  const { choices: [choice] } = await response.json()
  assert.equal(choice.finish_reason, 'tool_calls')
  assert.equal(choice.message.content, first)
  assert.deepEqual(choice.message.tool_calls.map(c => JSON.parse(c.function.arguments)), [args])
})
