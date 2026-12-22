import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startChatFixture } from './helpers/chat-fixture.mjs'

const args = { file_path: 'example.js', old_string: 'return;', new_string: 'log("receipts", rows);\n\treturn rows;' }
const edit = '<tool_call>' + JSON.stringify({ name: 'Edit', arguments: args }) + '</tool_call>'
const tail = edit.slice(edit.indexOf('receipts'))
const bash = '<tool_call>{"name":"Bash","arguments":{"command":"npm test"}}</tool_call>'
const tools = ['Edit', 'Bash'].map(name => ({ type: 'function', function: { name, parameters: { type: 'object' } } }))
const question = { role: 'user', content: 'Edit the example and run the tests.' }
const delta = text => ({ type: 'text_delta', payload: { delta: text } })
const complete = text => ({ type: 'message_complete', payload: { text } })
const result = (call, content) => ({ role: 'tool', tool_call_id: call.id, content })

async function readReply(response, stream) {
  assert.equal(response.status, 200)
  if (!stream) {
    const { choices: [choice], usage } = await response.json()
    return { message: choice.message, finish: choice.finish_reason, usage }
  }
  const frames = (await response.text()).trim().split('\n\n').map(line => line.slice('data: '.length))
  assert.equal(frames.pop(), '[DONE]')
  const events = frames.map(line => JSON.parse(line))
  const choices = events.flatMap(e => e.choices)
  return {
    message: { role: 'assistant', content: choices.map(c => c.delta.content ?? '').join(''),
      tool_calls: choices.flatMap(c => c.delta.tool_calls ?? []) },
    finish: choices.at(-1).finish_reason, usage: events.at(-1).usage,
  }
}

for (const stream of [false, true]) {
  test('a completed Edit executes once and the agent continues after its repeated tail, stream=' + stream, async t => {
    let turn = 0
    const usage = count => ({ type: 'turn_usage', payload: { input_tokens: 11, output_tokens: count } })
    const { fake, request } = await startChatFixture(t, { script: () => {
      switch (++turn) {
        case 1: return [complete(edit)]
        case 2: return stream ? [...Array.from(tail, delta), usage(3), complete(tail)] : [usage(3), complete(tail)]
        case 3: return [delta(edit + '\n' + tail + '\n' + bash), usage(5), complete('')]
        default: return [complete('Tests passed.')]
      }
    } })
    const messages = [question]
    const ask = () => request({ messages, tools, stream, stream_options: { include_usage: true } }).then(r => readReply(r, stream))
    const first = await ask()
    assert.deepEqual(first.message.tool_calls.map(c => c.function.name), ['Edit'])
    messages.push(first.message, result(first.message.tool_calls[0], 'The file has been updated successfully.'))
    const next = await ask()
    assert.equal(next.message.content.trim(), '')
    assert.equal(next.finish, 'tool_calls')
    assert.deepEqual(next.message.tool_calls.map(c => c.function.name), ['Bash'])
    assert.equal(next.usage.completion_tokens, 8)
    messages.push(next.message, result(next.message.tool_calls[0], 'pass'))
    assert.equal((await ask()).message.content, 'Tests passed.')
    assert.equal(fake.state.userMessages.length, 4)
    assert.equal(new Set(fake.state.userMessages.map(m => m.threadId)).size, 1)
    assert.equal(new Set(fake.state.userMessages.map(m => m.payload.message_id)).size, 4)
  })
}

const call = { id: 'edit-1', type: 'function', function: { name: 'Edit', arguments: JSON.stringify(args) } }
const history = [question, { role: 'assistant', content: '', tool_calls: [call] }, result(call, 'File updated.')]

test('a repeated-call reminder preserves long instructions and records the field notes it delivers', async t => {
  const replies = [edit, tail, 'Ready.', 'Done.']
  const { fake, request } = await startChatFixture(t, { script: () => [complete(replies.shift())] })
  const system = { role: 'system', content: 'x'.repeat(58000) }
  const messages = [system, question]
  async function send(annotated) {
    const properties = Object.fromEntries(Array.from({ length: 150 }, (_, i) => ['value_' + i, {
      type: 'number', ...(annotated && { description: 'Measurement ' + i + ' in nautical miles.' }),
    }]))
    const measure = { name: 'measure', parameters: { type: 'object', properties } }
    return (await readReply(await request({ messages, tools: [tools[0], measure] }), false)).message
  }
  const first = await send(false)
  messages.push(first, result(first.tool_calls[0], 'File updated.'))
  const second = await send(true)
  assert.equal(second.content, 'Ready.')
  messages.push(second, { role: 'user', content: 'Continue.' })
  assert.equal((await send(true)).content, 'Done.')

  const [opening, ...followups] = fake.state.userMessages
  assert.equal(followups.length, 3)
  assert.match(followups[1].payload.text, /already returned the result/)
  const seen = new Set()
  for (const { threadId, payload } of followups) {
    assert.equal(threadId, opening.threadId)
    assert.ok(payload.custom_prompt.endsWith(system.content))
    const notes = [...payload.text.matchAll(/Measurement (\d+) in nautical miles/g)]
    assert.ok(notes.length > 0)
    for (const [, field] of notes) {
      assert.ok(!seen.has(field), 'field already delivered: ' + field)
      seen.add(field)
    }
  }
})

test('a cold replay of a client search alias continues with the next tool', async t => {
  const search = { id: 'search-1', function: { name: 'WebSearch', arguments: '{"query":"sample"}' } }
  const wire = '<tool_call>{"name":"client_WebSearch","arguments":{"query":"sample"}}</tool_call>'
  const messages = [question, { role: 'assistant', tool_calls: [search] }, result(search, 'Search complete.')]
  let turn = 0
  const { request } = await startChatFixture(t, { script: () => [
    complete(++turn === 1 ? wire.slice(wire.indexOf('client_WebSearch')) : wire + bash),
  ] })
  const reply = await readReply(await request({ messages, tools: [...tools, { name: 'WebSearch' }] }), false)
  assert.equal(reply.message.content, '')
  assert.deepEqual(reply.message.tool_calls.map(c => c.function.name), ['Bash'])
  assert.equal(turn, 2)
})

test('the automatic continuation preserves disabled search when tool choice is none', async t => {
  let turn = 0
  const { fake, request } = await startChatFixture(t, { script: () => [complete(++turn === 1 ? tail : 'File updated.')] })
  const reply = await readReply(await request({ messages: history, tools, tool_choice: 'none' }), false)
  assert.equal(reply.message.content, 'File updated.')
  assert.deepEqual(fake.state.userMessages.map(m => m.payload.web_search_enabled), [false, false])
})

test('the automatic continuation keeps optional local tools on the same search policy', async t => {
  let turn = 0
  const { fake, request } = await startChatFixture(t, { script: () => [complete(++turn === 1 ? tail : 'File updated.')] })
  const reply = await readReply(await request({ messages: history, tools }, { webSearch: true }), false)
  assert.equal(reply.message.content, 'File updated.')
  assert.deepEqual(fake.state.userMessages.map(m => m.payload.web_search_enabled), [undefined, undefined])
})

test('a replay followed by useful output in the same Quick reply needs no additional turn', async t => {
  const { fake, request } = await startChatFixture(t, { script: () => [
    delta('  ' + tail.slice(0, 3)), delta(tail.slice(3) + '\n' + tail + '\nChecking the result.\n' + bash), complete(''),
  ] })
  const reply = await readReply(await request({ messages: history, tools, stream: true }), true)
  assert.equal(reply.message.content.trim(), 'Checking the result.')
  assert.deepEqual(reply.message.tool_calls.map(c => c.function.name), ['Bash'])
  assert.equal(fake.state.userMessages.length, 1)
})

test('a tail in the final Quick message continues a forced tool request after earlier narration', async t => {
  let turn = 0
  const { fake, request } = await startChatFixture(t, { script: () => ++turn === 1 ? [
    { type: 'message_start' }, delta('Checking now.'),
    { type: 'message_complete', payload: { continuation_expected: true } },
    { type: 'message_start' }, delta(tail), { type: 'stream_ended' },
  ] : [complete(bash)] })
  const messages = [...history, { role: 'user', content: '<system-reminder>Local test context</system-reminder>' }]
  const res = await request({ messages, tools, tool_choice: { type: 'function', function: { name: 'Bash' } } })
  const { message } = await readReply(res, false)
  assert.equal(message.content, 'Checking now.')
  assert.deepEqual(message.tool_calls.map(c => c.function.name), ['Bash'])
  assert.match(fake.state.userMessages[1].payload.text, /requires the client tool "Bash"/)
})

test('an in-memory call keeps its original wire spelling when the client reorders arguments', async t => {
  const formatted = '<tool_call>' + JSON.stringify({ name: 'Edit', arguments: args }, null, 2) + '\n</tool_call>'
  const fragment = formatted.slice(formatted.indexOf('receipts'))
  const reversed = Object.fromEntries(Object.entries(args).reverse())
  let turn = 0
  const { fake, request } = await startChatFixture(t, { script: () => {
    if (++turn === 1) return [complete(formatted)]
    if (turn === 2) return [delta(fragment),
      { type: 'tool_arguments', payload: { tool_name: 'Edit', tool_id: 'native', arguments: reversed } },
      { type: 'tool_result', payload: { tool_id: 'native' } }]
    return [delta('Finished checking.'), complete('')]
  } })
  const first = await readReply(await request({ messages: [question], tools }), false)
  const previous = first.message.tool_calls[0]
  previous.function.arguments = JSON.stringify(reversed)
  const followUp = await request({ messages: [question, first.message, result(previous, 'File updated.')], tools })
  const { message } = await readReply(followUp, false)
  assert.equal(message.content, 'Finished checking.')
  assert.equal(message.tool_calls, undefined)
  assert.equal(fake.state.userMessages.length, 3)
  assert.equal(fake.state.stopGenerations.length, 1)
})

test('a cold session recognizes the last Edit argument even when the gateway reordered the keys', async t => {
  const sorted = Object.fromEntries(Object.entries(args).sort(([a], [b]) => a.localeCompare(b)))
  const prior = { ...call, function: { ...call.function, arguments: JSON.stringify(sorted) } }
  const messages = [question, { role: 'assistant', tool_calls: [prior] }, result(prior, 'File updated.')]
  const { fake, request } = await startChatFixture(t, { script: () => [complete(tail + bash)] })
  const { message } = await readReply(await request({ messages, tools }), false)
  assert.equal(message.content, '')
  assert.deepEqual(message.tool_calls.map(c => c.function.name), ['Bash'])
  assert.equal(fake.state.userMessages.length, 1)
})

test('a second replay fails cleanly after one continuation without exposing or dispatching the Edit', async t => {
  const { fake, request } = await startChatFixture(t, { script: () => [complete(tail)] })
  const res = await request({ messages: history, tools })
  assert.equal(res.status, 502)
  const { error } = await res.json()
  assert.match(error.message, /repeated/i)
  assert.ok(!error.message.includes(tail))
  assert.equal(fake.state.userMessages.length, 2)
})

test('ordinary text and intentional tool calls after a tool result are preserved', async t => {
  const quoted = 'Here is the ending:\n\n' + tail
  const near = tail.replace('rows', 'items')
  const examples = [
    { messages: history, text: quoted },
    { messages: history, text: near },
    { messages: history, text: 'receipts' },
    { messages: history, text: '</tool_call>' },
    { messages: [question, history[1], result({ id: 'different' }, 'File updated.')], text: tail },
    { messages: [...history, { role: 'user', content: 'Quote the exact ending of that call.' }], text: tail },
    { messages: history, text: edit },
  ]
  let index = 0
  const { fake, request } = await startChatFixture(t, { script: () => [complete(examples[index].text)] })
  for (const { messages, text } of examples) {
    const { message } = await readReply(await request({ messages, tools }), false)
    if (text === edit) assert.deepEqual(message.tool_calls.map(c => c.function.name), ['Edit'])
    else {
      assert.equal(message.content, text)
      assert.equal(message.tool_calls, undefined)
    }
    index++
  }
  assert.equal(fake.state.userMessages.length, examples.length)
})
