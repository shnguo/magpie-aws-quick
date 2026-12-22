import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { readChunks, startChatClient } from './helpers/chat-client.mjs'
import { startChatFixture } from './helpers/chat-fixture.mjs'

const MiB = 1024 * 1024
const data = n => Buffer.alloc(n, 3).toString('base64')
const image = n => ({ type: 'image_url', image_url: { url: 'data:image/png;base64,' + data(n) } })
const user = (...parts) => ({ role: 'user', content: [{ type: 'text', text: 'Read these images.' }, ...parts] })
const complete = (text = 'received') => [{ type: 'message_complete', payload: { text } }]
const strict = { rejectOversizedImages: true }

function cloud(failure) {
  const uploads = [], delivered = []
  const fetchImpl = async (url, init) => {
    const endpoint = new URL(url).pathname.split('/').at(-1)
    if (endpoint === 'upload-attachment') {
      uploads.push(init.body.length)
      if (failure === 'network') throw new Error('offline')
      return Response.json({ attachmentId: 'file-' + uploads.length })
    }
    if (endpoint === 'attachment-dlp-status') {
      return Response.json({ dlpJobStatus: 'COMPLETED', policyAction: failure === 'policy' ? 'BLOCK' : 'ALLOW' })
    }
    assert.equal(endpoint, 'qbs-event')
    const ref = JSON.parse(init.body).eventBody.invokeAgent
    delivered.push(ref.path)
    const body = { path: '/workspace/' + ref.body.attachmentId }
    return Response.json({ eventResponse: { invokeAgentResponse: { status: 200, body } } })
  }
  return { fetchImpl, uploads, delivered }
}

async function expectLimit(response, limit) {
  const count = limit === 'count'
  assert.equal(response.status, count ? 400 : 413)
  assert.match(response.headers.get('content-type'), /application\/json/)
  const { error } = await response.json()
  assert.equal(error.type, 'invalid_request_error')
  assert.equal(error.code, count ? 'too_many_images' : 'image_too_large')
  assert.ok(error.message.includes(error.code))
  assert.match(error.message, count ? /4 image uploads.*split/i : new RegExp(limit + ' MiB.*resize', 'i'))
  assert.ok(error.message.length < 256)
}

for (const client of ['plugin', 'http']) for (const stream of [false, true]) {
  test(client + ' rejects the whole Advanced request before any upload or chat, stream=' + stream, async t => {
    const { uploads, fetchImpl } = cloud()
    const { fake, chat } = await startChatClient(t, client, () => complete(), { ...strict, fetchImpl, headerWaitMs: 1 })
    const send = (...parts) => chat({ model: 'advanced', stream, messages: [user(...parts)] })
    await expectLimit(await send(image(80000), image(10 * MiB + 1)), 10)
    await expectLimit(await send(image(10 * MiB), image(9 * MiB + 1), image(MiB)), 20)
    await expectLimit(await send(...Array.from({ length: 5 }, () => image(80000))), 'count')
    assert.deepEqual(uploads, [])
    assert.equal(fake.state.userMessages.length, 0)
    assert.equal(fake.state.settingsRequests.length, 0)
  })

  test(client + ' retries a resized tool image once on the original thread, stream=' + stream, async t => {
    const { fetchImpl, uploads, delivered } = cloud()
    const tools = [{ name: 'screenshot', parameters: { type: 'object' } }]
    const call = '<tool_call>{"name":"screenshot","arguments":{}}</tool_call>'
    const { fake, chat } = await startChatClient(t, client, () => complete(fake.state.userMessages.length === 1 ? call : 'received'),
      { ...strict, attachOversizedResultsOnReuse: true, fetchImpl })
    const messages = [{ role: 'user', content: 'Review the screenshot.' }]
    const first = await chat({ messages, tools })
    const reply = (await first.json()).choices[0].message
    const send = n => chat({ tools, stream, messages: [...messages, reply, {
      role: 'tool', tool_call_id: reply.tool_calls[0].id, content: [image(n)],
    }] })
    await expectLimit(await send(10 * MiB + 1), 10)
    assert.equal(fake.state.userMessages.length, 1)
    assert.deepEqual(uploads, [])
    const retrySize = Math.round(3.89 * MiB)
    const response = await send(retrySize)
    assert.equal(response.status, 200)
    if (stream) assert.equal((await readChunks(response)).at(-1).choices[0].finish_reason, 'stop')
    else assert.equal((await response.json()).choices[0].message.content, 'received')
    const [a, b] = fake.state.userMessages
    assert.equal(fake.state.userMessages.length, 2)
    assert.equal(a.threadId, b.threadId)
    assert.deepEqual(uploads, [retrySize])
    assert.deepEqual(delivered, ['files/upload/' + a.threadId])
    assert.deepEqual(b.payload.attachments.map(a => a.size), [retrySize])
  })
}

test('exact per-image, total and upload-count limits permit extra inline images', async t => {
  const { fetchImpl, uploads } = cloud()
  const { fake, request } = await startChatFixture(t, { script: () => complete() })
  for (const sizes of [[10 * MiB, 10 * MiB], [5 * MiB, 5 * MiB, 5 * MiB, 5 * MiB]]) {
    const response = await request({ messages: [user(image(60), ...sizes.map(image))] }, { ...strict, fetchImpl })
    assert.equal(response.status, 200)
    assert.deepEqual(uploads.splice(0), sizes)
    const { payload } = fake.state.userMessages.at(-1)
    assert.deepEqual(payload.attachments.map(a => a.size), [60, ...sizes])
    assert.ok(payload.attachments[0].data)
    assert.doesNotMatch(payload.text, /not delivered/)
  }
})

test('the real frame budget decides which images count as uploads before delayed Advanced headers', async t => {
  const { fake, request } = await startChatFixture(t, {
    settings: async () => { await sleep(45); return { advanced_mode_enabled: true } },
    script: () => complete(),
  })
  const { uploads, fetchImpl } = cloud()
  const options = { ...strict, fetchImpl, identity: t.name, headerWaitMs: 5 }
  const system = { role: 'system', content: 'S'.repeat(32 * 1024) }
  const messages = [system, user(image(10 * MiB), image(10 * MiB), image(22000))]
  await expectLimit(await request({ model: 'advanced', stream: true, messages }, options), 20)
  assert.deepEqual(uploads, [])
  assert.equal(fake.state.userMessages.length, 0)
  assert.equal((await request({ model: 'advanced', messages: messages.slice(1) }, options)).status, 200)
  assert.deepEqual(uploads, [10 * MiB, 10 * MiB])
})

test('the exact budget can reject a fifth upload after claiming a thread and restore it for retry', async t => {
  const { fake, request } = await startChatFixture(t, { script: () => complete() })
  const { uploads, fetchImpl } = cloud()
  const options = { ...strict, fetchImpl, sessionKey: 'one-thread' }
  const messages = [{ role: 'system', content: 'S'.repeat(32 * 1024) }, user()]
  const reply = (await (await request({ messages }, options)).json()).choices[0].message
  messages.push(reply)
  const before = Array.from({ length: 4 }, () => image(80000))
  const send = n => request({ messages: [...messages, user(...before, image(n))] }, options)
  await expectLimit(await send(22000), 'count')
  assert.equal(fake.state.userMessages.length, 1)
  assert.deepEqual(uploads, [])
  assert.equal((await send(60)).status, 200)
  assert.equal(fake.state.userMessages.length, 2)
  assert.equal(fake.state.userMessages[0].threadId, fake.state.userMessages[1].threadId)
  assert.equal(uploads.length, 4)
})

test('Responses, nested Anthropic tool results and unpadded base64 use decoded bytes', async t => {
  const { fake, request } = await startChatFixture(t, { script: () => complete() })
  const { uploads, fetchImpl } = cloud()
  const large = data(10 * MiB + 1)
  for (const part of [
    { type: 'input_image', image_url: 'data:image/png;base64,' + large.replace(/=+$/, '') },
    { type: 'image', data: large, mimeType: 'image/png' },
    { type: 'tool_result', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: large } }] },
  ]) {
    await expectLimit(await request({ messages: [user(part)] }, { ...strict, fetchImpl }), 10)
  }
  assert.equal(fake.state.userMessages.length, 0)
  assert.deepEqual(uploads, [])
})

test('wrapped base64 at exactly 10 MiB uploads unchanged without rewriting the caller message', async t => {
  const { request } = await startChatFixture(t, { script: () => complete() })
  const { uploads, fetchImpl } = cloud()
  const encoded = data(10 * MiB)
  const wrapped = encoded.slice(0, 76) + '\r\n' + encoded.slice(76) + '\n'
  const part = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: wrapped } }
  const response = await request({ messages: [user(part)] }, { ...strict, fetchImpl })
  assert.equal(response.status, 200)
  assert.deepEqual(uploads, [10 * MiB])
  assert.equal(part.source.data, wrapped)
})

test('a slow allowed upload still gets streaming headers before delivery completes', { timeout: 5000 }, async t => {
  const { request, fake } = await startChatFixture(t, { script: () => complete() })
  const { fetchImpl, uploads } = cloud()
  const gate = Promise.withResolvers()
  t.after(gate.resolve)
  const response = await request({ stream: true, messages: [user(image(80000))] }, {
    ...strict, headerWaitMs: 15,
    fetchImpl: async (...args) => { await gate.promise; return fetchImpl(...args) },
  })
  assert.equal(response.status, 200)
  assert.equal(fake.state.userMessages.length, 0)
  gate.resolve()
  assert.equal((await readChunks(response)).at(-1).choices[0].finish_reason, 'stop')
  assert.deepEqual(uploads, [80000])
})

test('old images and remote URLs keep their omission note without displacing the current image', async t => {
  const { fake, request } = await startChatFixture(t, { script: () => complete() })
  const { uploads, fetchImpl } = cloud()
  const remote = { type: 'image_url', image_url: { url: 'https://example.invalid/example.png' } }
  const messages = [
    user(image(10 * MiB + 1), image(2 * MiB)), { role: 'ai', content: 'ok' },
    user(remote, image(10 * MiB), image(9 * MiB)),
  ]
  const response = await request({ messages }, { ...strict, fetchImpl })
  assert.equal(response.status, 200)
  assert.deepEqual(uploads, [10 * MiB, 9 * MiB])
  assert.match(fake.state.userMessages[0].payload.text, /3 image\(s\) not delivered/)
})

test('policy blocks and network failures never ask the client to resize', async t => {
  const { fake, request } = await startChatFixture(t, { script: () => complete() })
  for (const failure of ['policy', 'network']) {
    const { uploads, delivered, fetchImpl } = cloud(failure)
    const response = await request({ messages: [user(image(80000))] }, { ...strict, fetchImpl })
    assert.equal(response.status, 200)
    assert.deepEqual(uploads, [80000])
    assert.deepEqual(delivered, [])
    assert.match(fake.state.userMessages.at(-1).payload.text, /1 image\(s\) not delivered/)
  }
})

test('only the boolean plugin option enables rejection, never the request body', async t => {
  const { fake, request } = await startChatFixture(t, { script: () => complete() })
  const messages = [user(image(10 * MiB + 1))]
  for (const value of [undefined, false, 'true', 1]) {
    const response = await request({ messages, rejectOversizedImages: true }, { rejectOversizedImages: value })
    assert.equal(response.status, 200)
    assert.match(fake.state.userMessages.at(-1).payload.text, /1 image\(s\) not delivered/)
  }
})
