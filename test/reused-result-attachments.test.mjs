import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { startChatClient } from './helpers/chat-client.mjs'
import { frameBytes, UPSTREAM_TEXT_LIMIT } from '../lib/translate.mjs'
import { startChatFixture } from './helpers/chat-fixture.mjs'

const tools = [{ type: 'function', function: { name: 'read', parameters: {
  type: 'object', properties: { path: { type: 'string' } },
} } }]
const user = content => ({ role: 'user', content })
const output = 'HEAD' + 'x'.repeat(39_994) + 'MID!' + 'y'.repeat(39_996) + 'TAIL'
const call = path => '<tool_call>' + JSON.stringify({ name: 'read', arguments: { path } }) + '</tool_call>'

function uploadFixture() {
  const files = []
  const options = {
    attachOversizedResultsOnReuse: true,
    fetchImpl: async (input, init) => {
      const url = new URL(input)
      switch (url.pathname.split('/').at(-1)) {
        case 'upload-attachment':
          files.push({ bytes: init.body, name: url.searchParams.get('name') })
          return Response.json({ attachmentId: 'file-' + files.length })
        case 'attachment-dlp-status':
          return Response.json({ dlpJobStatus: 'COMPLETED', policyAction: 'ALLOW' })
        case 'qbs-event': {
          const delivery = JSON.parse(init.body).eventBody.invokeAgent
          const path = '/workspace/' + files.length + '/' + files.at(-1).name
          Object.assign(files.at(-1), { delivery, path })
          return Response.json({ eventResponse: { invokeAgentResponse: { status: 200, body: { path } } } })
        }
        default: throw new Error('Unexpected endpoint')
      }
    },
  }
  return { files, options }
}

async function start(t, { values = [output], expired = false } = {}) {
  let turn = 0
  const { request, fake, outpostMgr, sessions } = await startChatFixture(t, { script: () => {
    if (++turn === 2 && expired) return [{ type: 'error', payload: { message: 'thread expired' } }]
    const text = turn === 1 ? values.map((_, i) => call('report-' + i)).join('') : 'Received.'
    return [{ type: 'message_complete', payload: { text } }]
  } })
  const { files, options } = uploadFixture()
  const messages = [user('Read the reports.')]
  const first = await request({ model: 'smart', messages, tools }, options)
  const assistant = (await first.json()).choices[0].message
  const results = assistant.tool_calls.map((c, i) => ({ role: 'tool', tool_call_id: c.id, content: values[i] }))
  messages.push(assistant, ...results.reverse())
  const send = (extra = {}, config = {}) => request({ model: 'smart', tools, messages, ...extra }, { ...options, ...config })
  return { send, messages, files, frames: fake.state.userMessages, options, outpostMgr, sessions, fake }
}

function verifyFile({ threadId, payload }, file) {
  const [attachment] = payload.attachments
  assert.equal(attachment.type, 'file')
  assert.equal(attachment.name, file.name)
  assert.equal(attachment.size, file.bytes.length)
  assert.equal(attachment.contentSha256, createHash('sha256').update(file.bytes).digest('hex'))
  assert.equal(attachment.path, file.path)
  assert.equal(attachment.attachmentId, file.delivery.body.attachmentId)
  assert.equal(file.delivery.path, 'files/upload/' + threadId)
  assert.ok(payload.text.includes(file.path))
  assert.ok(!payload.text.includes('middle omitted'))
  assert.ok(frameBytes(threadId, payload) <= UPSTREAM_TEXT_LIMIT)
}

for (const stream of [false, true]) {
  test('oversized results require explicit opt-in, streaming=' + stream, async t => {
    for (const value of [undefined, false, 'true']) {
      const { send, frames, files } = await start(t)
      const response = await send({ stream, attachOversizedResultsOnReuse: true }, { attachOversizedResultsOnReuse: value })
      assert.equal(response.status, 200)
      assert.match(await response.text(), /工具结果/)
      assert.equal(files.length, 0)
      assert.equal(frames[1].threadId, frames[0].threadId)
      assert.ok(frames[1].payload.text.includes('middle omitted'))
    }
  })

  test('an opted-in continuation attaches all 80,000 bytes exactly once, streaming=' + stream, async t => {
    const { send, frames, messages, files } = await start(t)
    const response = await send({ stream })
    assert.equal(response.status, 200)
    const raw = await response.text()
    assert.equal(files.length, 1)
    assert.match(raw, /Received\./)
    assert.doesNotMatch(raw, /工具结果/)
    assert.equal(frames.length, 2)
    assert.equal(frames[1].threadId, frames[0].threadId)
    verifyFile(frames[1], files[0])
    const text = files[0].bytes.toString()
    assert.ok(text.includes(messages[2].tool_call_id))
    assert.ok(text.endsWith('[called tool read({"path":"report-0"})] [call #1: read]\n' + output))
    assert.ok(!frames[1].payload.text.includes('HEAD'))
    messages.push({ role: 'assistant', content: 'Received.' }, user('Continue.'))
    assert.equal((await send()).status, 200)
    assert.equal(frames[2].threadId, frames[0].threadId)
    assert.equal(files.length, 1, 'never reattach historical results')
    assert.equal(frames[2].payload.attachments, undefined)
  })
}

test('attach only clipped results, preserving parallel call order, small results and the question', async t => {
  const big = '🌱"\\\n'.repeat(7900)
  const { send, frames, files, messages } = await start(t, { values: [big, 'local detail', output] })
  messages.push(user('Compare these reports.'))
  const response = await send()
  assert.equal(response.status, 200)
  assert.equal(files.length, 1)
  verifyFile(frames[1], files[0])
  const text = files[0].bytes.toString()
  assert.ok(text.includes('read({"path":"report-2"})] [call #3: read]\n' + output))
  assert.ok(text.endsWith('read({"path":"report-0"})] [call #1: read]\n' + big))
  assert.doesNotMatch(text, /local detail|report-1|Compare these reports/)
  assert.ok(frames[1].payload.text.endsWith('[call #2: read]\nlocal detail\n\nCompare these reports.'))
})

test('a fitting result stays inline even under opt-in', async t => {
  const value = '🌱"\\\n'.repeat(5300)
  const { send, files, frames } = await start(t, { values: [value] })
  assert.equal((await send()).status, 200)
  assert.equal(files.length, 0)
  assert.ok(frames[1].payload.text.endsWith(value))
})

test('one encoded byte over the real frame limit switches from inline to an attachment', async t => {
  const probe = await start(t, { values: ['X'] })
  await probe.send()
  const { threadId, payload } = probe.frames[1]
  const available = UPSTREAM_TEXT_LIMIT - frameBytes(threadId, payload) + 1
  for (const extra of [0, 1]) {
    const value = '"'.repeat(Math.floor(available / 2)) + 'x'.repeat(available % 2 + extra)
    const { send, frames, files } = await start(t, { values: [value] })
    assert.equal((await send()).status, 200)
    assert.equal(files.length, extra)
    if (extra) {
      verifyFile(frames[1], files[0])
      assert.ok(files[0].bytes.toString().endsWith(value))
    } else {
      assert.equal(frameBytes(frames[1].threadId, frames[1].payload), UPSTREAM_TEXT_LIMIT)
      assert.ok(frames[1].payload.text.endsWith(value))
    }
  }
})

test('a long optional question does not send a tiny result to cloud storage', async t => {
  const value = 'local detail'
  const { send, files, frames, messages } = await start(t, { values: [value] })
  messages.push(user('Start ' + 'q'.repeat(68_000) + ' end'))
  const res = await send()
  assert.equal(res.status, 200)
  assert.equal(files.length, 0)
  assert.ok(frames[1].payload.text.includes(value))
  assert.ok(frames[1].payload.text.endsWith(' end'))
  const raw = await res.text()
  assert.match(raw, /本轮用户消息/)
  assert.doesNotMatch(raw, /工具结果/)
})

test('a required question too large for the frame fails before any upload', async t => {
  const { send, frames, messages, files } = await start(t)
  messages.push(user('Q'.repeat(70_000)))
  assert.equal((await send({ tool_choice: 'required' })).status, 413)
  assert.equal(files.length, 0)
  assert.equal(frames.length, 1)
})

test('even a long optional follow-up leaves a tiny parallel result out of the file', async t => {
  const { send, frames, files, messages } = await start(t, { values: ['local detail', output] })
  messages.push(user('Start ' + 'q'.repeat(68_000) + ' end'))
  const response = await send()
  assert.equal(response.status, 200)
  assert.equal(files.length, 1)
  verifyFile(frames[1], files[0])
  assert.ok(files[0].bytes.toString().endsWith(output))
  assert.doesNotMatch(files[0].bytes.toString(), /local detail|report-0/)
  assert.ok(frames[1].payload.text.includes('local detail'))
  assert.ok(frames[1].payload.text.endsWith(' end'))
})

for (const [stage, status] of [['upload-attachment', 503], ['attachment-dlp-status', 422], ['qbs-event', 500]]) {
  test('failure during ' + stage + ' sends no partial turn and preserves the continuation for retry', async t => {
    const { send, frames, files, options } = await start(t)
    const response = await send({ stream: true }, { fetchImpl: (url, init) => {
      if (!url.includes(stage)) return options.fetchImpl(url, init)
      return status === 422 ? Response.json({ dlpJobStatus: 'COMPLETED', policyAction: 'BLOCK' }) : new Response(null, { status })
    } })
    assert.equal(response.status, status)
    assert.equal(frames.length, 1)
    assert.ok(!files.some(f => f.delivery))
    assert.equal((await send()).status, 200)
    assert.equal(frames[0].threadId, frames[1].threadId)
    verifyFile(frames[1], files.at(-1))
  })
}

test('a missing thread receives a new upload on its replacement', async t => {
  const { frames, send, files } = await start(t, { expired: true })
  assert.equal((await send()).status, 200)
  assert.equal(files.length, 2)
  assert.equal(frames.length, 3)
  assert.equal(frames[1].threadId, frames[0].threadId)
  assert.notEqual(frames[2].threadId, frames[1].threadId)
  for (const [i, file] of files.entries()) {
    verifyFile(frames[i + 1], file)
    assert.ok(file.bytes.toString().endsWith(output))
    assert.ok(!frames[i + 1].payload.text.includes(files[1 - i].path))
  }
})

test('a sign-in change during preparation stops the upload and leaves the original thread available', async t => {
  const { send, files, frames, outpostMgr } = await start(t)
  const outpost = await outpostMgr.ensure()
  const original = outpost.session
  let reads = 0
  outpost.session = async () => ({ ...await original(), actor_arn: ++reads === 1 ? '' : 'different-user' })
  const response = await send()
  assert.equal(response.status, 409)
  assert.equal(files.length, 0)
  assert.equal(frames.length, 1)
  outpost.session = original
  assert.equal((await send()).status, 200)
  assert.equal(frames[0].threadId, frames[1].threadId)
  verifyFile(frames[1], files[0])
})

test('the standalone proxy isolates attachments and sockets across sign-ins on one outpost', async t => {
  const { options, files } = uploadFixture()
  const auth = []
  let turn = 0
  const { chat, fake, outpostMgr } = await startChatClient(t, 'http', () => [
    { type: 'message_complete', payload: { text: ++turn === 1 ? call('report-0') : 'Received.' } },
  ], {
    ...options, identity: 'test-account',
    fetchImpl: (url, init) => {
      auth.push(init.headers.Authorization)
      return options.fetchImpl(url, init)
    },
  })
  const frames = fake.state.userMessages
  const outpost = await outpostMgr.ensure()
  const original = outpost.session
  let actor = ''
  outpost.session = async () => ({ ...await original(), actor_arn: actor, id_token: 'test-token' + actor })
  // Seed and resume via the same HTTP path so all turns use the proxy's account binding.
  const messages = [user('Read the reports.')]
  const first = await chat({ messages, tools })
  const assistant = (await first.json()).choices[0].message
  messages.push(assistant, { role: 'tool', tool_call_id: assistant.tool_calls[0].id, content: output })
  for (const next of ['other', '']) {
    actor = next
    const response = await chat({ messages, tools, stream: true })
    assert.equal(response.status, 200)
    assert.match(await response.text(), /Received\./)
    assert.deepEqual(auth.splice(0), Array(3).fill('Bearer test-token' + actor))
    verifyFile(frames.at(-1), files.at(-1))
  }
  assert.notEqual(frames[0].threadId, frames[1].threadId)
  assert.equal(frames[0].threadId, frames[2].threadId)
  assert.equal(files.length, 2)
  assert.ok(!frames[2].payload.text.includes(files[0].path))
  assert.deepEqual(fake.state.sessionConnects.map(c => c.actor_id), ['', 'other', ''])
})
