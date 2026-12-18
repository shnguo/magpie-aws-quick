import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startChatClient, readChunks } from './helpers/chat-client.mjs'
import { startChatFixture } from './helpers/chat-fixture.mjs'

const warning = 'That content did not pass our automated check.'
const user = content => ({ role: 'user', content })
const complete = text => ({ type: 'message_complete', payload: { text } })
const delta = delta => ({ type: 'text_delta', payload: { delta } })
const blocked = { type: 'guardrail_blocked', payload: { reason: 'Content blocked' } }
const nested = { type: 'error', payload: { error: { message: warning }, debug: 'private detail' } }

for (const client of ['plugin', 'http']) {
  for (const stream of [false, true]) {
    test(client + ' reports explicit rejections once on the original thread, stream=' + stream, async t => {
      let events
      const { chat, fake } = await startChatClient(t, client, () => events)
      for (const [event, message] of [
        [blocked, 'Content blocked'],
        [nested, warning],
        [{ type: 'error', message: warning + ' Try asking again.' }, warning + ' Try asking again.'],
        [{ type: 'error', error: { message: warning } }, warning],
      ]) {
        const messages = [user('begin ' + fake.state.userMessages.length)]
        events = [complete('Ready.')]
        const initial = await chat({ messages })
        assert.equal(initial.status, 200)
        messages.push((await initial.json()).choices[0].message, user('next'))
        const before = fake.state.userMessages.length
        events = [{ type: 'turn_usage', payload: { input_tokens: 5, output_tokens: 1 } }, event]
        const response = await chat({ messages, stream })
        assert.equal(response.status, 400)
        assert.deepEqual((await response.json()).error, { message, code: 400, type: 'content_filter' })
        const frames = fake.state.userMessages
        assert.equal(frames.length, before + 1)
        assert.equal(frames.at(-1).threadId, frames.at(-2).threadId)
      }
    })

    test(client + ' leaves ordinary replies intact even when they quote the entire warning, stream=' + stream, async t => {
      let events
      const { chat } = await startChatClient(t, client, () => events)
      for (const text of [warning, warning + ' This is an example.']) {
        for (events of [[complete(text)], [delta(text.slice(0, 14)), delta(text.slice(14)), complete(text)]]) {
          const response = await chat({ stream, messages: [user('Repeat the example.')] })
          assert.equal(response.status, 200)
          const answer = stream
            ? (await readChunks(response)).map(c => c.choices[0].delta.content ?? '').join('')
            : (await response.json()).choices[0].message.content
          assert.equal(answer, text)
        }
      }
    })
  }

  test(client + ' returns a single content error after output without claiming success', async t => {
    const { chat, fake } = await startChatClient(t, client, () => [delta('partial'), nested])
    for (const stream of [false, true]) {
      const response = await chat({ stream, messages: [user('start')] })
      const expected = { code: 400, type: 'content_filter', message: warning }
      if (stream) {
        const chunks = await readChunks(response)
        assert.ok(chunks.some(c => c.choices?.[0]?.delta.content === 'partial'))
        assert.ok(!chunks.some(c => c.choices?.[0]?.finish_reason))
        assert.deepEqual(chunks.filter(c => c.error), [{ error: expected }])
      } else {
        assert.equal(response.status, 400)
        assert.deepEqual(await response.json(), { error: expected })
      }
    }
    assert.equal(fake.state.userMessages.length, 2)
  })
}

test('a delayed guardrail after the header deadline is still a content error', { timeout: 5000 }, async t => {
  const pending = Promise.withResolvers()
  t.after(() => pending.resolve([]))
  const { request } = await startChatFixture(t, { script: () => pending.promise })
  const response = await request({ messages: [user('start')], stream: true }, { headerWaitMs: 20 })
  pending.resolve([blocked])
  const events = await readChunks(response)
  assert.deepEqual(events.at(-1).error, { message: 'Content blocked', type: 'content_filter', code: 400 })
  assert.ok(!events.some(c => c.choices?.[0]?.finish_reason))
})

test('a nested usage limit takes priority over the guardrail and starts quota cooldown', async t => {
  const { fake, request } = await startChatFixture(t, { script: () => [
    { type: 'guardrail_blocked', payload: { error: { message: warning, code: 'usage_limit' } } },
  ] })
  for (const text of ['check', 'try again']) {
    const response = await request({ messages: [user(text)] }, { identity: t.name })
    assert.equal(response.status, 429)
    assert.equal((await response.json()).error.type, 'rate_limit_error')
  }
  assert.equal(fake.state.userMessages.length, 1)
})
