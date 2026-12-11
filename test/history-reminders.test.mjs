import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import { _internal } from '../index.mjs'
import { createProxyServer } from '../bin/serve.mjs'
import { escapedBytes, frameBytes, renderDelta, renderTranscript, UPSTREAM_TEXT_LIMIT } from '../lib/translate.mjs'
import { startChatFixture } from './helpers/chat-fixture.mjs'

const user = content => ({ role: 'user', content })
const assistant = content => ({ role: 'assistant', content })
const tag = content => '<system-reminder>' + content + '</system-reminder>'
const marker = '\n…[middle truncated]…\n'
const clipped = '为适应 Quick 的消息长度限制，已截短较早的系统提醒。'
const field = 'Use the printed catalogue identifier, including its leading zeros.'
const tools = ['Read', 'lookup_card'].map(name => ({ type: 'function', function: {
  name, parameters: { type: 'object', properties: { id: { type: 'string', description: field } }, required: ['id'] },
} }))
const middle = (name, size) => {
  const ends = ['begin-' + name + '/', '/middle-' + name + '/', '/end-' + name]
  const padding = size - ends.join('').length
  const half = Math.floor(padding / 2)
  return ends[0] + 'x'.repeat(half) + ends[1] + 'y'.repeat(padding - half) + ends[2]
}
const reminders = [6144, 3072, 2355, 2560].map((size, i) => tag(middle('file-' + i, size)))
const calls = ['A', 'B'].map(id => ({
  id: 'call-' + id, type: 'function', function: { name: 'Read', arguments: JSON.stringify({ id }) },
}))
const results = calls.map((c, i) => ({
  role: 'tool', tool_call_id: c.id, name: 'Read', content: middle('card-' + i, 10 * 1024),
}))
const question = user('Compare the cards and list both final flags.')
const history = [user('Compare the catalogue entries.\n' + reminders.join('\n')),
  { ...assistant(''), tool_calls: calls }, ...results, question]

async function readReply(response, stream) {
  assert.equal(response.status, 200)
  if (!stream) return (await response.json()).choices[0].message
  const data = (await response.text()).trim().split('\n\n').map(line => line.slice('data: '.length))
  assert.equal(data.pop(), '[DONE]')
  const deltas = data.flatMap(line => JSON.parse(line).choices.map(c => c.delta))
  return { role: 'assistant', content: deltas.map(d => d.content ?? '').join(''),
    reasoning_content: deltas.map(d => d.reasoning_content ?? '').join('') }
}

for (const client of ['plugin', 'HTTP proxy']) {
  for (const stream of [false, true]) {
    test(client + (stream ? ' streaming' : ' buffered') + ' fits reminders in the actual Quick frame', async t => {
      const replyText = 'Cards compared.'
      const { fake, outpostMgr, sessions } = await startChatFixture(t, { script: () => [
        { type: 'message_complete', payload: { text: replyText } },
      ] })
      let send = _internal.makeFetch(outpostMgr, {}, sessions)
      let url = 'http://quick.test/v1/chat/completions'
      if (client === 'HTTP proxy') {
        const server = createProxyServer({ outpostMgr, sessions, options: { diagnosticLog: () => {} } })
        server.listen(0, '127.0.0.1')
        await once(server, 'listening')
        t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
        send = fetch
        url = 'http://127.0.0.1:' + server.address().port + '/v1/chat/completions'
      }
      async function turn(messages) {
        const before = fake.state.userMessages.length
        const response = await send(url, { method: 'POST', body: JSON.stringify({ model: 'smart', messages, tools, stream }) })
        const reply = await readReply(response, stream)
        assert.equal(reply.content, replyText)
        assert.equal(fake.state.userMessages.length, before + 1)
        const frame = fake.state.userMessages.at(-1)
        assert.ok(frameBytes(frame.threadId, frame.payload) <= UPSTREAM_TEXT_LIMIT)
        return { frame, reply }
      }
      const { frame, reply } = await turn(history)
      for (const r of [...reminders, ...results.map(m => m.content), question.content]) assert.ok(frame.payload.text.includes(r))
      assert.doesNotMatch(reply.reasoning_content ?? '', /已截短/)

      // On the next turn only the new input belongs on the existing Quick thread.
      const current = user(tag(middle('current', 4700)))
      const next = await turn([...history, reply, current])
      assert.equal(next.frame.threadId, frame.threadId)
      assert.ok(next.frame.payload.text.includes(current.content))
      assert.ok(!next.frame.payload.text.includes(reminders[0]))
      assert.doesNotMatch(next.reply.reasoning_content ?? '', /已截短/)

      // Increase only the first reminder, keeping everything else on the wire identical.
      const room = UPSTREAM_TEXT_LIMIT - frameBytes(frame.threadId, frame.payload)
      for (const over of [0, 1]) {
        const first = tag(middle('boundary', 6144 + room + over))
        const opening = user(history[0].content.replace(reminders[0], first))
        const edge = await turn([opening, ...history.slice(1)])
        assert.notEqual(edge.frame.threadId, frame.threadId)
        assert.equal(frameBytes(edge.frame.threadId, edge.frame.payload), UPSTREAM_TEXT_LIMIT)
        assert.equal(edge.frame.payload.text.includes(first), over === 0)
        for (const part of [...reminders.slice(1), ...results.map(m => m.content)]) assert.ok(edge.frame.payload.text.includes(part))
        assert.equal((edge.reply.reasoning_content ?? '').trim(), over ? clipped : '')
      }

      // Caller instructions exceed the 32 KiB initial reserve. Exercise the
      // final allocation with two current results, field notes and an attachment.
      const instructions = 'Catalogue rules\n' + 'I'.repeat(33 * 1024)
      const data = Buffer.from('small catalogue image').toString('base64')
      const withImage = user([{ type: 'text', text: question.content },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,' + data } }])
      const old = tag(middle('older-file', 30 * 1024))
      const recent = results.map((m, i) => ({ ...m, content: middle('recent-' + i, 6 * 1024) }))
      const tight = await turn([{ role: 'developer', content: instructions }, user(old), history[1], ...recent, withImage])
      const { payload } = tight.frame
      assert.notEqual(tight.frame.threadId, frame.threadId)
      assert.ok(payload.custom_prompt.endsWith(instructions))
      assert.ok(payload.text.includes(field))
      assert.equal(payload.attachments?.[0]?.data, data)
      for (const r of recent) assert.ok(payload.text.includes(r.content))
      assert.ok(payload.text.endsWith(question.content + '\n[image]'))
      assert.ok(payload.text.includes('<system-reminder>begin-older-file/') && payload.text.includes('/end-older-file</system-reminder>'))
      assert.ok(payload.text.includes(marker) && !payload.text.includes(old))
      assert.equal(tight.reply.reasoning_content.trim(), clipped)
      assert.equal(frameBytes(tight.frame.threadId, payload), UPSTREAM_TEXT_LIMIT)
    })
  }
}

test('exact encoded budgets preserve complete reminders and spend the minimum on the oldest first', () => {
  const unicode = tag('早🌱"\\\t'.repeat(450))
  const short = tag('small note')
  const oldest = tag(middle('oldest', 5000))
  const later = tag(middle('later', 4000))
  const messages = [user(short + oldest + unicode), assistant('First report'), user(later), assistant('Second report'), question]
  const complete = '[conversation so far]\nuser: ' + messages[0].content + '\n\nassistant: First report\n\nuser: ' +
    later + '\n\nassistant: Second report\n\n' + question.content
  const total = Buffer.byteLength(JSON.stringify(complete)) - 2
  for (const render of [renderDelta, (m, o) => renderTranscript(m, '', o)]) {
    for (const deficit of [0, 1, 1200, 4000]) {
      const stats = {}
      const text = render(messages, { maxBytes: total - deficit, stats })
      assert.ok(escapedBytes(text) <= total - deficit && escapedBytes(text) >= total - deficit - 6)
      assert.ok(text.isWellFormed() && text.includes(short) && text.includes(later) && text.endsWith(question.content))
      assert.deepEqual(stats, deficit ? { truncated: true, reminders: true } : {})
      if (!deficit) assert.equal(text, complete)
      else {
        assert.ok(!text.includes(oldest) && text.includes(marker))
        assert.equal(text.includes(unicode), deficit <= 5000 - 2048)
      }
    }
  }
})

test('a fully omitted reminder reports history loss and current messages, tool data and arguments retain literal tags', () => {
  const literal = tag(middle('literal', 2500))
  const toolCall = { ...calls[0], function: { name: 'Read', arguments: JSON.stringify({ id: literal }) } }
  const result = { ...results[0], content: literal }
  const open = user('Opening task')
  const older = user(tag(middle('dropped', 8000)))
  const latest = assistant('Use this ' + literal)
  latest.tool_calls = [toolCall]
  const stats = {}
  const droppedHistory = []
  const messages = [open, older, latest, result, user(literal)]
  const full = renderTranscript(messages, '', { maxBytes: 60_000 })
  assert.ok(full.includes(toolCall.function.arguments) && full.includes(latest.content))
  assert.ok(full.endsWith(result.content + '\n\n' + literal))
  const text = renderTranscript(messages, '', { maxBytes: 5200, stats, droppedHistory, replay: new Map([[result, literal]]) })
  assert.ok(droppedHistory.includes(older))
  assert.deepEqual(stats, { truncated: true, history: true })
  assert.ok(text.endsWith(result.content + '\n\n' + literal))
})

test('multipart history only shortens reminder text outside structured tool inputs and results', () => {
  const literal = tag(middle('tool-data', 4500))
  const actual = middle('real-note', 5000)
  const args = { id: literal }
  const messages = [assistant([{ type: 'tool_use', name: 'Read', input: args }]),
    user([{ type: 'tool_result', content: literal }, { type: 'text', text: '<system-reminder>' },
      { type: 'text', text: actual + '</system-reminder>' }]), assistant('Received.'), question]
  const full = renderTranscript(messages, '')
  const stats = {}
  const limited = renderTranscript(messages, '', { maxBytes: escapedBytes(full) - 500, stats })
  assert.ok(limited.includes(JSON.stringify(args)))
  assert.ok(limited.includes('user: ' + literal))
  assert.ok(limited.includes(marker) && !limited.includes(actual))
  assert.deepEqual(stats, { truncated: true, reminders: true })
})
