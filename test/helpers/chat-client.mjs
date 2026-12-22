import assert from 'node:assert/strict'
import { once } from 'node:events'
import { _internal } from '../../index.mjs'
import { createProxyServer } from '../../bin/serve.mjs'
import { startChatFixture } from './chat-fixture.mjs'

export async function startChatClient(t, client, script, options = {}) {
  const fixture = await startChatFixture(t, { script })
  const { outpostMgr, sessions } = fixture
  let send = _internal.makeFetch(outpostMgr, options, sessions)
  let url = 'http://quick.test/v1/chat/completions'
  if (client === 'http') {
    const server = createProxyServer({ outpostMgr, sessions, options: { log: () => {}, ...options } })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
    send = fetch
    url = 'http://127.0.0.1:' + server.address().port + '/v1/chat/completions'
  }
  const chat = (body, headers = {}) => send(url, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ model: 'smart', ...body }),
  })
  return { ...fixture, chat }
}

export async function readChunks(response) {
  assert.equal(response.status, 200)
  const data = (await response.text()).split('\n').filter(line => line.startsWith('data: ')).map(line => line.slice(6))
  assert.equal(data.pop(), '[DONE]')
  return data.map(line => JSON.parse(line))
}
