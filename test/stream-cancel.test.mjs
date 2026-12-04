import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { startChatFixture } from './helpers/chat-fixture.mjs'

async function expectQuickStopped(fake) {
  const deadline = Date.now() + 1500
  while (!fake.state.stopGenerations.length && Date.now() < deadline) await delay(10)
  assert.deepEqual(fake.state.stopGenerations.map(p => p.thread_id), [fake.state.userMessages[0].threadId])
}

for (const afterReasoning of [false, true]) {
  const phase = afterReasoning ? 'after streamed reasoning' : 'while waiting for the first output'
  test('cancelling the response body stops Quick ' + phase, { timeout: 5000 }, async t => {
    const sent = Promise.withResolvers()
    const { fake, request } = await startChatFixture(t, {
      script: () => {
        sent.resolve()
        return afterReasoning ? [{ type: 'thinking_delta', payload: { delta: 'working' } }] : []
      },
    })
    const res = await request({ model: 'smart', stream: true, messages: [{ role: 'user', content: 'hello' }] },
      { headerWaitMs: afterReasoning ? 2000 : 50, idleTimeoutMs: 0, sseKeepaliveMs: 15 })
    const reader = res.body.getReader()
    await sent.promise
    if (afterReasoning) {
      const decoder = new TextDecoder()
      assert.match(decoder.decode((await reader.read()).value), /"role":"assistant"/)
      assert.match(decoder.decode((await reader.read()).value), /"reasoning_content":"working"/)
    } else {
      assert.equal(new TextDecoder().decode((await reader.read()).value), ': keepalive\n\n')
    }
    assert.equal(fake.state.userMessages.length, 1)
    await reader.cancel()
    await expectQuickStopped(fake)
  })
}

test('outbound SSE keepalives leave the upstream idle timeout active', { timeout: 5000 }, async t => {
  const { request, fake } = await startChatFixture(t, { script: () => [] })
  const res = await request({ model: 'smart', stream: true, messages: [{ role: 'user', content: 'Wait.' }] },
    { headerWaitMs: 10, idleTimeoutMs: 250, sseKeepaliveMs: 20 })
  const raw = await res.text()
  assert.match(raw, /^: keepalive$/m)
  assert.match(raw, /"code":503/)
  assert.match(raw, /data: \[DONE\]\n\n$/)
  assert.doesNotMatch(raw, /"finish_reason"/)
  await expectQuickStopped(fake)
})
