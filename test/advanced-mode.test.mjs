import assert from 'node:assert/strict'
import { test } from 'node:test'
import { _internal } from '../index.mjs'
import { handleChatCompletions } from '../lib/handler.mjs'
import { startChatFixture } from './helpers/chat-fixture.mjs'

const requestBody = { model: 'aws-quick/advanced', messages: [{ role: 'user', content: 'Hello.' }] }
const answer = { type: 'message_complete', payload: { text: 'Done.' } }
const refusal = { type: 'error', payload: { message: 'Something went wrong — please try again.' } }
const modes = fake => fake.state.userMessages.map(m => m.payload.agent_mode)
const setting = enabled => ({ advanced_mode_enabled: enabled, flag_identity: { ready: true } })

test('confirmed Lite access selects Smart, reports it in JSON and SSE, and reuses the Smart thread', async t => {
  const { request, fake } = await startChatFixture(t, { script: () => [answer], settings: () => setting(false) })
  const options = { identity: t.name }
  const first = await (await request(requestBody, options)).json()
  assert.equal(first.model, 'smart')
  const messages = [...requestBody.messages, first.choices[0].message, { role: 'user', content: 'Continue.' }]
  const stream = await (await request({ ...requestBody, messages, stream: true }, options)).text()
  const chunks = stream.trim().split('\n\n').slice(0, -1).map(line => JSON.parse(line.slice(6)))
  assert.ok(chunks.length >= 3)
  assert.ok(chunks.every(c => c.model === 'smart'))
  assert.equal(chunks.at(-1).choices[0].finish_reason, 'stop')
  assert.deepEqual(modes(fake), ['smart', 'smart'])
  assert.equal(fake.state.userMessages[1].threadId, fake.state.userMessages[0].threadId)
  assert.equal(fake.state.userMessages[1].payload.text, 'Continue.')
  assert.equal(fake.state.settingsRequests.length, 1)
})

test('simultaneous requests share the flag and a plan upgrade is recognized after expiry', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  let enabled = false
  const { request, fake } = await startChatFixture(t, { settings: () => setting(enabled), script: () => [answer] })
  const options = { identity: t.name }
  const responses = await Promise.all([request(requestBody, options), request(requestBody, options)])
  for (const r of responses) assert.equal((await r.json()).model, 'smart')
  assert.equal(fake.state.settingsRequests.length, 1)
  enabled = true
  t.mock.timers.tick(5 * 60_000 + 1)
  assert.equal((await (await request(requestBody, options)).json()).model, requestBody.model)
  assert.deepEqual(modes(fake), ['smart', 'smart', 'advanced'])
  assert.equal(fake.state.settingsRequests.length, 2)
})

test('unlabelled account managers and unready flags cannot inherit a Lite downgrade', async t => {
  for (const [reply, expected] of [[setting(false), 'smart'], [setting(true), 'advanced'],
    [{ advanced_mode_enabled: false, flag_identity: { ready: false } }, 'advanced'], [{}, 'advanced']]) {
    const { request, fake } = await startChatFixture(t, { script: () => [answer], settings: () => reply })
    assert.equal((await request(requestBody, { identity: undefined })).status, 200)
    assert.deepEqual(modes(fake), [expected])
  }
})

test('the provider fetch keeps anonymous and shared local login keys separate across account managers', async t => {
  for (const identityKey of [undefined, 'aws-quick-local']) {
    for (const enabled of [false, true]) {
      const { outpostMgr, fake, sessions } = await startChatFixture(t, { script: () => [answer], settings: () => setting(enabled) })
      const outpost = await outpostMgr.ensure()
      const session = await outpost.session()
      outpost.session = async () => ({ ...session, provider: 'social', aws_account_id: 'shared-tenant', actor_arn: identityKey ? ' ' : undefined })
      const quick = _internal.makeFetch(outpostMgr, { identityKey }, sessions)
      const r = await quick('http://quick.test/v1/chat/completions', { method: 'POST', body: JSON.stringify(requestBody) })
      assert.equal((await r.json()).model, enabled ? requestBody.model : 'smart')
      assert.deepEqual(modes(fake), [enabled ? 'advanced' : 'smart'])
      assert.equal(fake.state.settingsRequests.length, 1)
    }
  }
})

test('a new login without an actor on the same outpost gets its own Advanced settings', async t => {
  let login = 'lite'
  const { outpostMgr, fake, sessions } = await startChatFixture(t, {
    script: () => [answer], settings: () => setting(login === 'full'),
  })
  const outpost = await outpostMgr.ensure()
  const session = await outpost.session()
  outpost.session = async () => ({ ...session, aws_account_id: 'shared-tenant', id_token: login })
  const quick = _internal.makeFetch(outpostMgr, { identityKey: 'aws-quick-local' }, sessions)
  for (login of ['lite', 'full', 'full']) {
    const r = await quick('http://quick.test/v1/chat/completions', { method: 'POST', body: JSON.stringify(requestBody) })
    assert.equal(r.status, 200)
  }
  assert.deepEqual(modes(fake), ['smart', 'advanced', 'advanced'])
  assert.equal(fake.state.settingsRequests.length, 2)
})

for (const quota of [false, true]) {
  test('an early plan refusal followed by a confirmed flag change returns Smart’s ' + (quota ? 'quota error' : 'answer'), async t => {
    let reads = 0
    const { request, fake } = await startChatFixture(t, {
      settings: () => setting(++reads === 1),
      script: p => p.agent_mode === 'advanced' ? [refusal] : quota
        ? [{ type: 'error', payload: { code: 'usage_limit' } }] : [answer],
    })
    const options = { identity: t.name }
    const r = await request(requestBody, options)
    if (quota) {
      assert.equal(r.status, 429)
      assert.equal((await r.json()).error.type, 'rate_limit_error')
      assert.equal((await request(requestBody, options)).status, 429)
    } else {
      assert.equal((await r.json()).model, 'smart')
    }
    assert.deepEqual(modes(fake), ['advanced', 'smart'])
    assert.equal(reads, 2)
  })
}

for (const [label, events, reads, status = 502] of [
  ['unconfirmed entitlement', [refusal], 2],
  ['a guardrail with the same message', [{ ...refusal, type: 'guardrail_blocked' }], 1, 400],
  ['partial answer', [{ type: 'text_delta', payload: { delta: 'Part' } }, refusal], 1],
  ['a native tool start', [{ type: 'tool_start', payload: { tool_name: 'Read' } }, refusal], 1],
  ['usage', [{ type: 'turn_usage', payload: { input_tokens: 7 } }, refusal], 1],
]) {
  test('Advanced preserves the original error after ' + label, async t => {
    const { request, fake } = await startChatFixture(t, { settings: () => ({}), script: () => events })
    const response = await request(requestBody, { identity: t.name, showQuickTools: false })
    assert.equal(response.status, status)
    assert.equal((await response.json()).error.message, refusal.payload.message)
    assert.deepEqual(modes(fake), ['advanced'])
    assert.equal(fake.state.settingsRequests.length, reads)
  })
}

test('an unrelated settings reply leaves access unknown and preserves Advanced', { timeout: 5000 }, async t => {
  const { request, fake } = await startChatFixture(t, {
    settings: ({ settingsRequestId }) => ({ ...setting(false), settingsRequestId: settingsRequestId + 1 }),
    script: () => [answer],
  })
  assert.equal((await (await request(requestBody, { identity: t.name })).json()).model, requestBody.model)
  assert.deepEqual(modes(fake), ['advanced'])
})

test('a notice already sent to the client prevents changing modes during a settings refresh', { timeout: 5000 }, async t => {
  const refresh = Promise.withResolvers()
  t.after(refresh.resolve)
  let reads = 0
  const { request, fake } = await startChatFixture(t, {
    settings: async () => {
      if (++reads === 1) return setting(true)
      await refresh.promise
      return setting(false)
    },
    script: () => [refusal],
  })
  const messages = [{ role: 'system', content: 'S'.repeat(73 * 1024) }, ...requestBody.messages]
  const response = await request({ ...requestBody, messages, stream: true }, { identity: t.name, headerWaitMs: 80 })
  assert.equal(response.status, 200)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let stream = ''
  while (!stream.includes('系统指令')) {
    const { value, done } = await reader.read()
    assert.equal(done, false)
    stream += decoder.decode(value, { stream: true })
  }
  refresh.resolve()
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    stream += decoder.decode(value, { stream: true })
  }
  const events = stream.trim().split('\n\n').slice(0, -1).map(line => JSON.parse(line.slice(6)))
  assert.ok(events.some(e => e.choices?.[0].delta.reasoning_content))
  assert.ok(events.filter(e => e.choices).every(e => e.model === requestBody.model))
  assert.equal(events.at(-1).error.message, refusal.payload.message)
  assert.deepEqual(modes(fake), ['advanced'])
})

test('a cancelled caller leaves a shared settings lookup available for a concurrent request', { timeout: 5000 }, async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(release.resolve)
  const { outpostMgr, fake } = await startChatFixture(t, {
    settings: async () => { started.resolve(); await release.promise; return setting(false) }, script: () => [answer],
  })
  const send = signal => handleChatCompletions({ body: requestBody, outpostMgr, options: { identity: t.name }, signal })
  const ctl = new AbortController()
  const first = send(ctl.signal)
  await started.promise
  const second = send()
  ctl.abort()
  assert.equal((await first).status, 499)
  release.resolve()
  assert.equal((await (await second).json()).model, 'smart')
  assert.equal(fake.state.settingsRequests.length, 1)
  assert.deepEqual(modes(fake), ['smart'])
})
