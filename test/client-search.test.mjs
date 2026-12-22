import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { handleChatCompletions, INVALID_CALL_TOOL } from '../lib/handler.mjs'
import { createSessionStore } from '../lib/sessions.mjs'
import { createToolCatalog } from '../lib/tools.mjs'
import { latestToolResults } from '../lib/translate.mjs'
import { startChatFixture } from './helpers/chat-fixture.mjs'
import { startChatClient, readChunks } from './helpers/chat-client.mjs'

const fn = (name, field = 'query') => ({ type: 'function', function: { name, parameters: {
  type: 'object', properties: { [field]: { type: 'string' } }, required: [field],
} } })
const user = content => ({ role: 'user', content })
const complete = text => ({ type: 'message_complete', payload: { text } })
const toolTag = (name, args) => '<tool_call>' + JSON.stringify({ name, arguments: args }) + '</tool_call>'

for (const client of ['plugin', 'http']) for (const stream of [false, true]) {
  test(client + ' leaves optional local turns to Quick and keeps search calls client-owned, stream=' + stream, async t => {
    let answer = 'Done.'
    const { fake, chat } = await startChatClient(t, client, () => [complete(answer)], { webSearch: true })
    const tools = [fn('Read', 'path')]
    const messages = [user('Look up a public document.')]
    const send = () => chat({ model: 'balanced', messages, tools, stream })
    const first = await send()
    assert.equal(first.status, 200)
    if (stream) await readChunks(first)
    else await first.json()
    const one = fake.state.userMessages[0]
    assert.equal(one.payload.agent_mode, 'balanced')
    assert.equal(Object.hasOwn(one.payload, 'web_search_enabled'), false)
    assert.match(one.payload.text, /Read/)
    messages.push({ role: 'assistant', content: answer }, user('Use client search.'))
    tools.push(fn('WebSearch'))
    answer = toolTag('client_WebSearch', { query: 'sample' })
    const second = await send()
    const calls = stream
      ? (await readChunks(second)).flatMap(c => c.choices[0].delta.tool_calls ?? [])
      : (await second.json()).choices[0].message.tool_calls
    assert.deepEqual(calls.map(c => c.function.name), ['WebSearch'])
    const two = fake.state.userMessages[1]
    assert.equal(two.threadId, one.threadId)
    assert.equal(two.payload.web_search_enabled, false)
    assert.match(two.payload.custom_prompt, /WebSearch is listed as client_WebSearch/)
  })
}

test('only explicit host settings change built-in search defaults', async t => {
  const { fake, request } = await startChatFixture(t, { script: () => [complete('Done.')] })
  for (const webSearch of [undefined, 'true', 1, false, true]) {
    for (const tools of [[], [fn('Read')]]) {
      const response = await request({ messages: [user('Test')], tools, webSearch: true }, { webSearch })
      assert.equal(response.status, 200)
      const disabled = tools.length ? webSearch !== true : webSearch === false
      assert.equal(fake.state.userMessages.at(-1).payload.web_search_enabled, disabled ? false : undefined)
    }
  }
})

test('opt-in respects client web search names without matching history management', async t => {
  const { fake, request } = await startChatFixture(t, { script: () => [complete('Done.')] })
  for (const name of ['web_search', 'WebSearch', 'WEB-SEARCH', 'mcp__brave__web_search', 'brave_web_search', 'web_search_preview', 'search_web', 'clear_web_search_history']) {
    await request({ messages: [user('Test')], tools: [fn(name)], tool_choice: 'auto' }, { webSearch: true })
    const { payload } = fake.state.userMessages.at(-1)
    assert.equal(payload.web_search_enabled, name === 'clear_web_search_history' ? undefined : false, name)
    if (name === 'clear_web_search_history') assert.doesNotMatch(payload.custom_prompt, /built-in web search/)
  }
  await request({ messages: [user('Test')], tools: [fn('Read'), { type: 'web_search_preview' }] }, { webSearch: true })
  assert.equal(fake.state.userMessages.at(-1).payload.web_search_enabled, false)
})

test('forced, disabled and permission-review turns never opt into built-in search', async t => {
  const { fake, request } = await startChatFixture(t, { script: () => [complete('Done.')] })
  const options = { webSearch: true }
  const messages = [user('Read.')]
  for (const tool_choice of ['required', { type: 'any' }, { type: 'tool', name: 'Read' },
    { type: 'function', function: { name: 'Read' } }, 'none', { type: 'none' }]) {
    await request({ messages, tools: [fn('Read')], tool_choice }, options)
    assert.equal(fake.state.userMessages.at(-1).payload.web_search_enabled, false)
  }
  await request({ messages, tool_choice: 'none' }, options)
  await request({ messages: [
    { role: 'system', content: 'You are a security monitor for autonomous AI coding agents. Report in a <block> field.' },
    user('<transcript>fixture</transcript>'),
  ] }, options)
  assert.equal(fake.state.userMessages.length, 8)
  assert.ok(fake.state.userMessages.every(({ payload }) => payload.web_search_enabled === false))
})

test('a forced client search restores its name and consumes the result on the same thread', async t => {
  let turns = 0
  const { request, fake } = await startChatFixture(t, { script: () => [++turns === 1
    ? complete(toolTag('client_WebSearch', { query: 'sample' })) : complete('Result received.')] })
  const messages = [user('Use the declared client search.')], tools = [fn('WebSearch'), fn('Read')]
  const tool_choice = { type: 'function', function: { name: 'WebSearch' } }
  const original = structuredClone({ messages, tools, tool_choice })
  const first = await (await request({ messages, tools, tool_choice })).json()
  const turn = first.choices[0].message
  assert.equal(first.choices[0].finish_reason, 'tool_calls')
  assert.equal(turn.tool_calls.length, 1)
  assert.equal(turn.tool_calls[0].function.name, 'WebSearch')
  assert.deepEqual(JSON.parse(turn.tool_calls[0].function.arguments), { query: 'sample' })
  const result = { role: 'tool', name: 'WebSearch', tool_call_id: turn.tool_calls[0].id, content: 'sample value' }
  const followup = await request({ messages: [...messages, turn, result], tools })
  assert.equal((await followup.json()).choices[0].message.content, 'Result received.')
  const [a, b] = fake.state.userMessages
  assert.equal(a.payload.web_search_enabled, false)
  assert.match(a.payload.text, /requires the client tool "client_WebSearch"/)
  assert.match(a.payload.custom_prompt, /WebSearch is listed as client_WebSearch/)
  assert.equal(a.threadId, b.threadId)
  assert.match(b.payload.text, /\[tool_result client_WebSearch .*?\] \[call #1: client_WebSearch\]\nsample value/)
  assert.deepEqual({ messages, tools, tool_choice }, original)
})

test('a name changing owner forces a fresh thread after restart, even with identical schemas', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'quick-search-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'sessions.json')
  let turns = 0
  const { outpostMgr, fake } = await startChatFixture(t, { script: () => {
    const name = ['client_web_search', 'client_web_search_2', 'client_web_search'][turns++]
    return [complete(toolTag(name, { query: 'item' }))]
  } })
  const send = async (sessions, messages, tools) => {
    const r = await handleChatCompletions({ outpostMgr, sessions, body: { messages, tools } })
    assert.equal(r.status, 200)
    return (await r.json()).choices[0].message
  }
  const tools = [fn('web_search')], messages = [user('Find the item.')]
  const first = await send(createSessionStore({ file }), messages, tools)
  messages.push(first, { role: 'tool', tool_call_id: first.tool_calls[0].id, name: 'web_search', content: 'previous result' })
  for (let i = 0; i < 50; i++) {
    if (await readFile(file).then(() => true, () => false)) break
    await delay(20)
  }
  const restored = createSessionStore({ file })
  assert.ok(restored.size > 0)
  tools.push(fn('client_web_search'))
  const second = await send(restored, messages, tools)
  const [oldThread, fresh] = fake.state.userMessages
  assert.notEqual(oldThread.threadId, fresh.threadId)
  assert.match(fresh.payload.text, /- client_web_search_2[^\n]*\n {2}parameters:/)
  assert.match(fresh.payload.text, /- client_web_search[^\n]*\n {2}parameters:/)
  assert.match(fresh.payload.text, /called tool client_web_search_2\(/)
  assert.equal(second.tool_calls[0].function.name, 'web_search')
  messages.push(second, { role: 'tool', tool_call_id: second.tool_calls[0].id, content: 'next result' })
  const third = await send(restored, messages, tools)
  assert.equal(fake.state.userMessages[2].threadId, fresh.threadId)
  assert.equal(third.tool_calls[0].function.name, 'client_web_search')
  // Let the file store finish its scheduled write before removing the directory.
  await delay(250)
})

test('inactive and similarly named tools do not advertise search or override user restrictions', async t => {
  const tools = [fn('web_search'), fn('Read'), fn('clear_web_search_history')]
  const messages = [{ role: 'system', content: 'Do not search the web.' }, user('Read the report.')]
  const { request, fake } = await startChatFixture(t, { script: () => [complete(toolTag('Read', { query: 'report' }))] })
  for (const tool_choice of [{ type: 'tool', name: 'Read' }, 'none']) {
    await (await request({ messages, tools, tool_choice })).text()
    const { custom_prompt, text, web_search_enabled } = fake.state.userMessages.at(-1).payload
    assert.equal(web_search_enabled, false)
    assert.ok(custom_prompt.includes(messages[0].content))
    assert.doesNotMatch(custom_prompt, /Client search tool naming|client_web_search/)
    assert.doesNotMatch(text, /- client_web_search/)
  }
  assert.equal(createToolCatalog([{ name: 'clear_web_search_history' }]).searchNote, '')
  assert.equal(createToolCatalog([{ name: 'brave_web_search' }]).aliases.size, 0)
})

test('case variants and name collisions retain stable distinct wire names regardless of tool order', () => {
  const tools = ['WebSearch', 'WEBSEARCH', 'client_websearch', 'client_websearch_2'].map(name => ({ name }))
  const forward = createToolCatalog(tools), reverse = createToolCatalog([...tools].reverse())
  assert.deepEqual(forward.aliases, reverse.aliases)
  assert.deepEqual(forward.schemaHashes, reverse.schemaHashes)
  assert.equal(new Set(forward.visible.map(t => t.name.toLowerCase())).size, tools.length)
})

test('native calls, malformed-call placeholders and replay text preserve client and wire names', { timeout: 5000 }, async t => {
  const { request, fake } = await startChatFixture(t, { script: (p) => p.text.includes('Native first') ? [
    { type: 'tool_start', payload: { tool_id: 'one', tool_name: 'CLIENT_WEB_SEARCH' } },
    { type: 'tool_arguments', payload: { tool_id: 'one', tool_name: 'CLIENT_WEB_SEARCH', arguments: { query: 'item' } } },
    { type: 'turn_usage', payload: {} },
  ] : [{ type: 'text_delta', payload: { delta: '<tool_call>{"name":"client_web_search","arguments":' } }, complete('')] })
  const messages = [user('Native first')], tools = [fn('web_search')]
  const response = await request({ messages, tools, stream: true })
  const chunks = (await response.text()).trim().split('\n\n').slice(0, -1).map(line => JSON.parse(line.slice(6)))
  const calls = chunks.flatMap(c => c.choices[0]?.delta?.tool_calls ?? [])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].function.name, 'web_search')
  const result = { role: 'tool', name: 'web_search', tool_call_id: calls[0].id, content: 'unchanged web_search text' }
  messages.push({ role: 'assistant', content: '', tool_calls: calls }, result)
  const replay = latestToolResults(messages, new Map([['web_search', 'client_web_search']]))
  assert.match(replay.get(result), /tool_result client_web_search .+called tool client_web_search\(\{"query":"item"\}\)/s)
  assert.ok(replay.get(result).endsWith(result.content))
  const second = await (await request({ messages, tools })).json()
  assert.match(fake.state.userMessages[1].payload.text, /assistant: \[called tool client_web_search\(/)
  const placeholder = second.choices[0].message.tool_calls[0]
  assert.equal(placeholder.function.name, INVALID_CALL_TOOL)
  assert.deepEqual(JSON.parse(placeholder.function.arguments), { tool: 'web_search', reason: 'unterminated' })
})
