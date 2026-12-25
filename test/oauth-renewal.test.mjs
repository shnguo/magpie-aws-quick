import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { AwsQuickAuthPlugin } from '../index.mjs'
import { createSessionStore } from '../lib/oauth.mjs'
import { startFakeQuick } from './helpers/fake-quick.mjs'

const now = () => Math.floor(Date.now() / 1000)
const renewed = () => Response.json({ accessToken: 'access-2', idToken: 'jwt-2', refreshToken: 'rotated', expiresIn: 3600 })
const rejected = () => Response.json({ error: 'invalid_grant', error_description: 'private provider detail' }, { status: 400 })
const auth = key => () => ({ type: 'api', key, metadata: { mode: 'oauth' } })

async function fixture(t, refresh) {
  const dir = mkdtempSync(path.join(tmpdir(), 'quick-renewal-'))
  const server = await startFakeQuick({ script: () => [{ type: 'message_complete', payload: { text: 'Done.' } }] })
  t.after(async () => { await server.close(); rmSync(dir, { recursive: true, force: true }) })
  const store = createSessionStore({ dir })
  for (const key of ['one', 'two']) {
    store.set(key, {
      jwt: key, usable_until: now() - 1, tokens: { refresh_token: 'refresh-' + key },
      client: { client_id: 'client-' + key, client_secret: 'fixture-secret' },
      ws_host: server.wsHost, tenant_url: 'https://tenant.invalid', actor_arn: 'actor-' + key,
      device_id: crypto.randomUUID(),
    })
  }
  const grants = []
  const tokensUsed = []
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body)
    if (url.endsWith('/token')) {
      assert.equal(body.grantType, 'refresh_token')
      grants.push(body.refreshToken)
      return refresh(grants.length, body)
    }
    if (url.endsWith('/user-info')) return Response.json({})
    if (body.eventType === 'getAvailableEntitlementUnits') {
      tokensUsed.push(init.headers.Authorization)
      return Response.json({ eventResponse: { getAvailableEntitlementUnitsResponse: { entitlements: [] } } })
    }
    assert.equal(body.eventBody.invokeAgent.path, 'profile/usage')
    return Response.json({ eventResponse: { invokeAgentResponse: { status: 200, body: {} } } })
  }
  const plugin = () => AwsQuickAuthPlugin({}, { sessionDir: dir, sessionReuse: false, fetchImpl })
  const instance = await plugin()
  const load = (p = instance, key = 'one') => p.auth.loader(auth(key))
  const client = await load()
  const chat = (stream = false, c = client) => c.fetch(c.baseURL + '/chat/completions', {
    method: 'POST', body: JSON.stringify({ model: 'smart', messages: [{ role: 'user', content: 'Check.' }], stream }),
  })
  const usage = (key = 'one') => instance.auth.usage(auth(key))
  return { chat, usage, load, plugin, grants, store, tokensUsed, server }
}

for (const first of ['chat', 'usage']) {
  test('one saved login shares a pending renewal across chats and usage, starting with ' + first, async t => {
    const started = Promise.withResolvers()
    const release = Promise.withResolvers()
    const f = await fixture(t, async n => {
      started.resolve()
      if (n > 1) return rejected()
      await release.promise
      return renewed()
    })
    const second = await f.load(await f.plugin())
    const original = f.store.get('one')
    const other = f.store.get('two')
    const requests = { chat: () => f.chat(), usage: () => f.usage() }
    const pending = requests[first]()
    await started.promise
    const concurrent = requests[first === 'chat' ? 'usage' : 'chat']()
    const streamed = f.chat(true, second)
    await nextTurn()
    release.resolve()
    const [a, b, stream] = await Promise.all([pending, concurrent, streamed])
    assert.deepEqual(f.grants, ['refresh-one'])
    assert.equal((first === 'chat' ? b : a).signIn, 'kept')
    assert.deepEqual(f.tokensUsed, ['Bearer jwt-2'])
    assert.match(await (first === 'chat' ? a : b).text(), /Done\./)
    assert.match(await stream.text(), /Done\./)
    assert.equal(f.store.get('one').tokens.refresh_token, 'rotated')
    assert.equal(f.store.get('one').device_id, original.device_id)
    assert.deepEqual(f.store.get('two'), other)
    assert.equal((await f.chat(false, await f.load(await f.plugin()))).status, 200)
    assert.equal(f.grants.length, 1)
  })
}

test('different accounts and different session directories can renew independently', async t => {
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const a = await fixture(t, async (_, body) => {
    if (body.refreshToken === 'refresh-one') { started.resolve(); await release.promise }
    return renewed()
  })
  const b = await fixture(t, renewed)
  const held = a.usage()
  await started.promise
  const peers = Promise.all([a.usage('two'), b.usage()])
  await nextTurn()
  release.resolve()
  assert.deepEqual(a.grants, ['refresh-one', 'refresh-two'])
  assert.deepEqual(b.grants, ['refresh-one'])
  for (const r of [await held, ...await peers]) assert.equal(r.signIn, 'kept')
})

for (const [label, reply] of [['success', renewed], ['rejection', rejected]]) {
  test('a late ' + label + ' respects a newer sign-in during renewal', async t => {
    const started = Promise.withResolvers()
    const release = Promise.withResolvers()
    const f = await fixture(t, async () => { started.resolve(); await release.promise; return reply() })
    const pending = f.usage()
    await started.promise
    const updated = {
      ...f.store.get('one'), jwt: 'newer', usable_until: now() + 3600,
      client: { client_id: 'replacement' }, tokens: { refresh_token: 'newer-refresh' },
    }
    f.store.set('one', updated)
    release.resolve()
    assert.equal((await pending).signIn, 'kept')
    assert.deepEqual(f.store.get('one'), updated)
    assert.deepEqual(f.tokensUsed, ['Bearer newer'])
    assert.equal(f.grants.length, 1)
  })
}

test('a pending refresh cannot restore a removed login or send its chat', async t => {
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const f = await fixture(t, async () => { started.resolve(); await release.promise; return renewed() })
  const pending = f.chat()
  await started.promise
  f.store.remove('one')
  release.resolve()
  assert.equal((await pending).status, 401)
  assert.equal(f.store.get('one'), undefined)
  assert.equal(f.server.state.userMessages.length, 0)
})

test('a chat cannot follow a replacement login to another Quick user', async t => {
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const f = await fixture(t, async () => { started.resolve(); await release.promise; return renewed() })
  const pending = f.chat()
  await started.promise
  const other = { ...f.store.get('two'), usable_until: now() + 3600 }
  f.store.set('one', other)
  release.resolve()
  assert.equal((await pending).status, 409)
  assert.deepEqual(f.store.get('one'), other)
  assert.equal(f.server.state.userMessages.length, 0)
})

test('a replacement grant can renew while the previous grant is still pending', async t => {
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const f = await fixture(t, async (_, body) => {
    if (body.refreshToken === 'replacement') return renewed()
    started.resolve()
    await release.promise
    return rejected()
  })
  const earlier = f.usage()
  await started.promise
  const device = crypto.randomUUID()
  f.store.set('one', { ...f.store.get('one'), device_id: device, tokens: { refresh_token: 'replacement' } })
  const active = f.usage()
  await nextTurn()
  release.resolve()
  assert.deepEqual(f.grants, ['refresh-one', 'replacement'])
  for (const reading of await Promise.all([earlier, active])) assert.equal(reading.signIn, 'kept')
  assert.equal(f.store.get('one').device_id, device)
  assert.equal(f.store.get('one').tokens.refresh_token, 'rotated')
})

test('independent module instances coordinate on disk and keep a concurrently assigned device ID', async t => {
  // A second module has its own in-memory map, as in a separate plugin host.
  const { createSessionStore: independentStore } = await import('../lib/oauth.mjs?separate-host')
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const f = await fixture(t, async () => { started.resolve(); await release.promise; return renewed() })
  const dir = path.dirname(f.store.file)
  const other = independentStore({ dir })
  const pending = f.usage()
  await started.promise
  const entry = other.get('one')
  const device = crypto.randomUUID()
  other.set('one', { ...entry, device_id: device })
  let attempts = 0
  const queued = other.renew('one', entry, async () => { attempts++; return rejected() })
  release.resolve()
  const [a, b] = await Promise.all([pending, queued])
  assert.equal(a.signIn, 'kept')
  assert.equal(b.jwt, 'jwt-2')
  assert.equal(b.device_id, device)
  assert.equal(attempts, 0)
  assert.deepEqual(readdirSync(dir), ['oauth-sessions.json'])
})

test('a stale lock left by an interrupted store writer is reclaimed', async t => {
  const f = await fixture(t, renewed)
  const lock = f.store.file + '.write.lock'
  const owner = path.join(lock, crypto.randomUUID())
  mkdirSync(owner, { recursive: true })
  utimesSync(owner, new Date(0), new Date(0))
  assert.equal((await f.usage()).signIn, 'kept')
  assert.equal(f.store.get('one').tokens.refresh_token, 'rotated')
  assert.deepEqual(readdirSync(path.dirname(lock)), ['oauth-sessions.json'])
})

test('an unreadable store remains intact and does not cause a sign-in failure', async t => {
  const f = await fixture(t, renewed)
  writeFileSync(f.store.file, 'incomplete data')
  assert.throws(() => f.store.set('three', {}), { status: 503 })
  assert.equal(readFileSync(f.store.file, 'utf8'), 'incomplete data')
  assert.equal((await f.chat()).status, 503)
  assert.equal((await f.usage()).signIn, undefined)
  assert.equal(f.grants.length, 0)
})

for (const stream of [false, true]) {
  test('a rejected current grant asks only that account to sign in again, stream=' + stream, async t => {
    const f = await fixture(t, rejected)
    const entry = f.store.get('one')
    const other = { ...f.store.get('two'), usable_until: now() + 3600 }
    f.store.set('two', other)
    const res = await f.chat(stream)
    assert.equal(res.status, 401)
    assert.equal(res.headers.get('x-magpie-sign-in'), 'expired')
    const { error } = await res.json()
    assert.equal(error.type, 'authentication_error')
    assert.match(error.message, /sign in again/i)
    assert.doesNotMatch(error.message, /private provider detail|fixture-secret|refresh-one/)
    const usage = await f.usage()
    assert.equal(usage.signIn, 'expired')
    assert.doesNotMatch(usage.error, /private provider detail|fixture-secret|refresh-one/)
    assert.equal((await f.usage('two')).signIn, 'kept')
    assert.equal(f.server.state.userMessages.length, 0)
    assert.deepEqual(f.store.get('one'), entry)
    assert.deepEqual(f.store.get('two'), other)
    // Replacing the failed login must recover without reloading the plugin.
    f.store.set('one', { ...entry, jwt: 'signed-in-again', usable_until: now() + 3600 })
    assert.match(await (await f.chat(stream)).text(), /Done\./)
    assert.equal(f.server.state.userMessages.length, 1)
    assert.equal(f.grants.length, 2)
  })
}

for (const [label, response, status] of [
  ['other request error', () => Response.json({ error: 'invalid_request', error_description: 'private invalid_grant' }, { status: 400 }), 400],
  ['non-JSON error', () => new Response('private invalid_grant', { status: 400 }), 400],
  ['temporary failure', () => Response.json({ error: 'invalid_grant', error_description: 'private' }, { status: 503 }), 503],
  ['malformed success', () => Response.json({ detail: 'private' }), 502],
]) {
  test('refresh ' + label + ' preserves the login and permits a later retry', async t => {
    const f = await fixture(t, n => n <= 2 ? response() : renewed())
    const saved = f.store.get('one')
    const res = await f.chat()
    assert.equal(res.status, status)
    assert.equal(res.headers.get('x-magpie-sign-in'), null)
    const { error } = await res.json()
    assert.notEqual(error.type, 'authentication_error')
    const usage = await f.usage()
    assert.equal(usage.signIn, undefined)
    assert.doesNotMatch(error.message + usage.error, /private|sign in again|refresh-one/i)
    assert.deepEqual(f.store.get('one'), saved)
    assert.equal(f.server.state.userMessages.length, 0)
    assert.equal((await f.chat()).status, 200)
    assert.equal(f.grants.length, 3)
  })
}
