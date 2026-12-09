import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import { _internal } from '../index.mjs'
import { createProxyServer } from '../bin/serve.mjs'
import { escapedBytes, frameBytes, renderDelta, renderHistoryIndex, renderTranscript, UPSTREAM_TEXT_LIMIT } from '../lib/translate.mjs'
import { startChatFixture } from './helpers/chat-fixture.mjs'

const user = content => ({ role: 'user', content })
const assistant = content => ({ role: 'assistant', content })
const heading = '[First lines of omitted messages]\n'
const cue = 'Catalog report 03 recorded 17 red labels.'
const question = 'Look up catalog card R-18 using the recorded label count.'
const instructions = 'Preserve all dates in UTC.'
const tool = { type: 'function', function: { name: 'lookup_card', parameters: {
  type: 'object', properties: { id: { type: 'string', description: 'Use the printed card identifier.' } }, required: ['id'],
} } }

function reports(count) {
  return Array.from({ length: count }, (_, i) => {
    const line = i === 3 ? cue : 'Catalog report ' + String(i).padStart(2, '0') + ' processed labels.'
    return (i % 2 ? assistant : user)(line + '\n' + 'x'.repeat(3910))
  })
}

for (const client of ['plugin', 'standalone HTTP']) {
  test(client + ' sends only omitted first lines and consumes the subsequent lookup result on the same thread', async t => {
    const { fake, outpostMgr, sessions } = await startChatFixture(t, { script: payload => {
      const text = payload.text.includes('R-18 inventory = 17') ? 'Card R-18 confirmed.'
        : payload.text.includes(cue) ? '<tool_call>{"name":"lookup_card","arguments":{"id":"R-18"}}</tool_call>' : 'Missing earlier report.'
      return [{ type: 'message_complete', payload: { text } }]
    } })
    let send = _internal.makeFetch(outpostMgr, {}, sessions)
    let url = 'http://quick.test/v1/chat/completions'
    if (client === 'standalone HTTP') {
      const server = createProxyServer({ outpostMgr, sessions, options: { diagnosticLog: () => {} } })
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
      send = fetch
      url = 'http://127.0.0.1:' + server.address().port + '/v1/chat/completions'
    }
    async function turn(messages) {
      const response = await send(url, { method: 'POST', body: JSON.stringify({ model: 'smart', messages, tools: [tool] }) })
      assert.equal(response.status, 200)
      return (await response.json()).choices[0].message
    }
    const messages = [{ role: 'developer', content: instructions }, user('Start catalog review.'), ...reports(20), user(question)]
    const reply = await turn(messages)
    const [first] = fake.state.userMessages
    const { text, custom_prompt } = first.payload
    const [before, after] = text.split(heading)
    assert.ok(after, 'the transmitted frame includes the omitted-message index')
    const [index, ...transcript] = after.split('\n\n')
    const omitted = reports(6).map(m => '- ' + m.role + ': ' + m.content.split('\n')[0])
    assert.equal(index, omitted.join('\n'))
    assert.match(before, /Use the printed card identifier/)
    assert.ok(custom_prompt.endsWith(instructions))
    assert.ok(transcript.join('\n\n').startsWith('[conversation so far]\nuser: Start catalog review.'))
    assert.ok(transcript.includes('[6 earlier message(s) omitted]'))
    for (const m of messages.slice(8, -1)) assert.ok(transcript.includes(m.role + ': ' + m.content))
    assert.equal(transcript.at(-1), question)
    assert.ok(frameBytes(first.threadId, first.payload) <= UPSTREAM_TEXT_LIMIT)
    assert.equal(first.payload.attachments, undefined)
    assert.equal(reply.tool_calls?.[0].function.name, 'lookup_card')
    assert.deepEqual(JSON.parse(reply.tool_calls[0].function.arguments), { id: 'R-18' })
    const result = { role: 'tool', tool_call_id: reply.tool_calls[0].id, content: 'R-18 inventory = 17' }
    const confirmed = await turn([...messages, reply, result])
    assert.equal(confirmed.content, 'Card R-18 confirmed.')
    const second = fake.state.userMessages[1]
    assert.equal(second.threadId, first.threadId)
    assert.ok(second.payload.text.includes(result.content))
    assert.ok(!second.payload.text.includes(heading))
  })
}

test('whole messages, current inputs and partially shortened history never get previews', () => {
  const opening = user('Pinned opening\n' + 'o'.repeat(600))
  const result = { role: 'tool', name: 'lookup_card', content: 'Retained result.' }
  const past = [assistant('Earlier report\n' + 'x'.repeat(900)), user('Another report\n' + 'y'.repeat(800)), assistant('Done.')]
  const current = user('What is the result?')
  const droppedHistory = []
  const delivery = renderTranscript([opening, ...past, result, current], '', {
    maxBytes: 520, droppedHistory, replay: new Map([[result, result.content]]),
  })
  assert.deepEqual(droppedHistory, past)
  assert.ok(delivery.includes('Pinned opening') && delivery.includes('[middle truncated]'))
  assert.ok(delivery.endsWith(result.content + '\n\n' + current.content))
  const deltaHistory = []
  renderDelta([opening, ...past, current], { maxBytes: 520, droppedHistory: deltaHistory })
  assert.deepEqual(deltaHistory, past)
  for (const render of [renderDelta, (messages, options) => renderTranscript(messages, '', options)]) {
    const omitted = []
    render([user('x'.repeat(4000)), result, current], { maxBytes: 65, droppedHistory: omitted })
    assert.deepEqual(omitted, [])
  }
})

test('a full transcript and a frame filled by caller instructions get no index', async t => {
  const { request, fake } = await startChatFixture(t)
  const send = async (count, system) => {
    const messages = [{ role: 'developer', content: system }, user('Start catalog review.'), ...reports(count), user(question)]
    const response = await request({ model: 'smart', messages, tools: [tool] })
    assert.equal(response.status, 200)
    await response.json()
    return fake.state.userMessages.at(-1)
  }
  const short = await send(14, instructions)
  assert.ok(!short.payload.text.includes(heading))
  for (const m of reports(14)) assert.ok(short.payload.text.includes(m.content))
  assert.ok(short.payload.text.includes('Use the printed card identifier.'))

  const full = await send(20, 'BEGIN instructions\n' + 'I'.repeat(90_000) + '\nEND instructions')
  assert.equal(frameBytes(full.threadId, full.payload), UPSTREAM_TEXT_LIMIT)
  assert.ok(full.payload.text.includes('earlier message(s) omitted'))
  assert.ok(!full.payload.text.includes(heading))
  assert.ok(full.payload.text.endsWith(question))
  assert.match(full.payload.custom_prompt, /BEGIN instructions[\s\S]*middle truncated[\s\S]*END instructions$/)
})

test('optional tool field descriptions keep their space ahead of the history index', async t => {
  const { request, fake } = await startChatFixture(t)
  const description = 'Use the printed card identifier, including its leading zeros.'
  const tools = [{ name: 'lookup_card', parameters: { type: 'object', properties: { id: { type: 'string', description } } } }]
  async function send(system) {
    const messages = [{ role: 'developer', content: system }, user('Start catalog review.'), ...reports(20), user(question)]
    assert.equal((await request({ messages, tools })).status, 200)
    return fake.state.userMessages.at(-1)
  }
  // Above the instruction reserve, adding more caller text consumes the
  // final frame slack without changing which messages the transcript fits.
  const system = 'I'.repeat(33 * 1024)
  const first = await send(system)
  const start = first.payload.text.indexOf(heading)
  assert.ok(start > 0 && first.payload.text.slice(0, start).includes(description))
  const end = first.payload.text.indexOf('\n\n', start) + 2
  const text = first.payload.text.slice(0, start) + first.payload.text.slice(end)
  const room = UPSTREAM_TEXT_LIMIT - frameBytes(first.threadId, { ...first.payload, text })
  const longer = system + 'X'.repeat(room - 16)
  const tight = await send(longer)
  assert.ok(tight.payload.custom_prompt.endsWith(longer))
  assert.equal(tight.payload.text, text)
  assert.equal(frameBytes(tight.threadId, tight.payload), UPSTREAM_TEXT_LIMIT - 16)
})

test('preview limits include labels, JSON escaping and separators and favor recent messages', () => {
  const special = '🌱"\\\t'.repeat(80)
  const results = Array.from({ length: 80 }, (_, i) => ({
    role: 'tool', name: 'read_card', content: '\n  Sample ' + i + ' ' + special + '\r\nPRIVATE SECOND LINE',
  }))
  const calls = assistant(null)
  calls.tool_calls = [{ function: { name: 'read_card', arguments: '{"token":"private argument"}' } }]
  const messages = [...results, calls, assistant('   ')]
  const index = renderHistoryIndex(messages, Infinity)
  assert.ok(index.startsWith(heading))
  assert.ok(escapedBytes(index) <= 2200)
  assert.ok(index.includes('tool read_card: Sample 79 ') && !index.includes('Sample 0 '))
  assert.ok(index.endsWith('- assistant: called tool read_card\n\n'))
  assert.doesNotMatch(index, /PRIVATE SECOND LINE|private argument/)
  assert.ok(index.isWellFormed())
  const one = renderHistoryIndex([calls], Infinity)
  const size = escapedBytes(one)
  assert.equal(renderHistoryIndex(messages, size), one)
  assert.equal(renderHistoryIndex(messages, size - 1), '')
  assert.equal(renderHistoryIndex([], Infinity), '')
  const parts = [{ type: 'tool_result', content: [{ type: 'text', text: '  ' }, { type: 'text', text: 'R-18\r\nother data' }] }]
  assert.equal(renderHistoryIndex([{ role: 'tool', content: parts }], Infinity), heading + '- tool: R-18\n\n')
})
