// OpenAI tools ⇄ Quick text convention.
//
// Quick's bidi protocol has no client-tool channel: its agent runtime owns the
// tool loop and executes ITS tools server-side (verified live — tool_start/
// tool_arguments/tool_result events, message_complete.tool_calls stays empty).
// But the underlying model will happily emit a caller-defined convention as
// plain text when the instruction is strong and inline (verified: a MANDATORY
// block in the user text produced exactly `<tool_call>{json}</tool_call>`).
//
// So we inject tool specs + rules into the message text, parse
// <tool_call>{"name":…,"arguments":{…}}</tool_call> blocks out of the streamed
// text, and surface them as OpenAI tool_calls. Results come back as role:'tool'
// messages, rendered into the next turn's text by renderDelta.

import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { canonRole, capText, escapedBytes, fitBytes, textOf, REMINDER_RE, TRUNC_MARK, UPSTREAM_TEXT_LIMIT } from './translate.mjs'

/** OpenAI tools[] → compact spec list (function tools only). */
export function normalizeTools(tools) {
  if (!Array.isArray(tools)) return []
  const out = []
  for (const t of tools) {
    const fn = t?.function ?? t
    if (!fn || typeof fn.name !== 'string' || !fn.name) continue
    // OpenAI uses `parameters`; Anthropic-style shims may send `input_schema`.
    const schema = fn.parameters ?? fn.input_schema
    out.push({
      name: fn.name,
      description: typeof fn.description === 'string' ? fn.description : '',
      parameters: schema && typeof schema === 'object' ? schema : { type: 'object', properties: {} },
    })
  }
  return out
}

// JSON-Schema annotation keywords that cost bytes but carry no structure.
const SCHEMA_ANNOTATIONS = new Set([
  'description', 'title', 'examples', 'example', 'default', '$comment',
  'deprecated', 'readOnly', 'writeOnly', 'markdownDescription',
])
const SCHEMA_NESTED = new Set(['properties', 'patternProperties', '$defs', 'definitions'])
const SCHEMA_SINGLE = new Set(['items', 'additionalProperties', 'contains', 'propertyNames', 'if', 'then', 'else', 'not'])
const SCHEMA_ARRAY = new Set(['anyOf', 'oneOf', 'allOf', 'prefixItems'])
const FIELD_RULE = /\b(required|requires|mandatory|must|omit|only (?:if|when|with)|mutually exclusive)\b/i
const pointerKey = key => key.replaceAll('~', '~0').replaceAll('/', '~1')

/** Strip decorative annotations while retaining structural and conditional requirements. */
export function slimSchema(schema, depth = 0, annotations, path = '') {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema) || depth > 8) return schema
  const out = {}
  for (const [k, v] of Object.entries(schema)) {
    if (SCHEMA_ANNOTATIONS.has(k)) {
      // Some MCP schemas express conditional requirements only in field descriptions.
      if (k === 'description' && typeof v === 'string') {
        const sentences = v.split(/(?<=[.!?])\s+/u)
        const rules = sentences.filter(line => FIELD_RULE.test(line))
        if (rules.length) out.description = rules.join(' ')
        if (annotations && depth) {
          const meaning = sentences.filter(line => !FIELD_RULE.test(line)).join(' ').replace(/\s+/gu, ' ').trim()
          if (meaning) {
            const hint = fitBytes(meaning, 80)
            annotations.set(out, { path, hint: hint === meaning ? hint : fitBytes(hint, 77).trimEnd() + '…' })
          }
        }
      }
      continue
    }
    if (SCHEMA_NESTED.has(k) && v && typeof v === 'object') {
      out[k] = Object.fromEntries(Object.entries(v).map(([pk, pv]) =>
        [pk, slimSchema(pv, depth + 1, annotations, path + '/' + k + '/' + pointerKey(pk))]))
    } else if (SCHEMA_SINGLE.has(k) && v && typeof v === 'object') {
      out[k] = slimSchema(v, depth + 1, annotations, path + '/' + k)
    } else if (SCHEMA_ARRAY.has(k) && Array.isArray(v)) {
      out[k] = v.map((x, i) => slimSchema(x, depth + 1, annotations, path + '/' + k + '/' + i))
    } else {
      out[k] = v
    }
  }
  return out
}

const SHAPE_KEYS = new Set(['type', 'properties', 'items', 'required', 'enum', 'const', 'description', '$schema'])

// A signature is an outline of the input, never an example argument object.
// Keep references and alternatives intact when a type alone would misrepresent them.
function signature(schema, partial = false) {
  if (!schema || typeof schema !== 'object') return JSON.stringify(schema) ?? 'any'
  const { properties, items, type, description, enum: values } = schema
  const required = Array.isArray(schema.required) ? schema.required : []
  let shape
  if (schema.$ref || schema.$defs || schema.definitions || schema.oneOf || schema.anyOf || schema.allOf ||
      schema.prefixItems || Array.isArray(items) || schema.contains ||
      schema.if || schema.dependencies || schema.dependentRequired || schema.dependentSchemas || schema.not) {
    return JSON.stringify(schema)
  } else if (Array.isArray(values)) {
    shape = values.map(value => JSON.stringify(value)).join('|')
  } else if (Object.hasOwn(schema, 'const')) {
    shape = JSON.stringify(schema.const)
  } else if ((properties || schema.additionalProperties || required.length) && (!type || type === 'object')) {
    const all = Object.entries(properties ?? {})
    const rules = new Set([description, ...all.map(([, field]) => field?.description)].filter(Boolean).join(' ').match(/[\w-]+/g))
    const sample = partial === 'required' ? (schema.minProperties ?? 0) : 2
    const kept = partial ? all.filter(([key, field], i) => i < sample || required.includes(key) || field?.description || rules.has(key)) : all
    const fields = kept.map(([key, value]) => {
      const label = /^[A-Za-z_][\w-]*$/.test(key) ? key : JSON.stringify(key)
      return label + (required.includes(key) ? ': ' : '?: ') + signature(value, partial)
    })
    if (kept.length < all.length) fields.push('…')
    for (const key of required) {
      if (!Object.hasOwn(properties ?? {}, key)) fields.push(JSON.stringify(key) + ': any')
    }
    if (schema.additionalProperties && typeof schema.additionalProperties === 'object' && Object.keys(schema.additionalProperties).length) {
      fields.push('[key: string]: ' + signature(schema.additionalProperties, partial))
    }
    shape = '{' + fields.join(', ') + '}'
  } else if (type === 'array' && items && !Array.isArray(items)) {
    shape = 'Array<' + signature(items, partial) + '>'
  } else {
    if (typeof type !== 'string') return JSON.stringify(schema)
    shape = type
  }
  // Retain validation keywords such as maxLength, pattern, minItems and numeric bounds.
  const constraints = Object.entries(schema).filter(([key, value]) =>
    !SHAPE_KEYS.has(key) && (key !== 'additionalProperties' || value === false))
  if (constraints.length) shape += ' ' + JSON.stringify(Object.fromEntries(constraints))
  return description ? shape + ' (' + description + ')' : shape
}

// Receipts contain hashes and lengths only. A retained schema and a retained
// description can improve independently on different turns of the same thread.
const digest = value => createHash('sha256').update(value).digest('hex')
const NAME = 0, REQUIRED_FIELDS = 1, PARTIAL = 2, OUTLINE = 3, COMPACT_SCHEMA = 4, SCHEMA = 5
const CATCHUP_CAP = 8 * 1024
const CALL_FORMAT = '<tool_call>{"name":"<tool_name>","arguments":{}}</tool_call>'
// Object key order must not change the thread's tool contract hash.
const canonicalKeys = (_, v) => v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v

function clientSearchAliases(tools) {
  const taken = new Set(tools.map(t => t.name.toLowerCase()))
  const names = tools.map(t => t.name).filter(name => /^web[_-]?search$/i.test(name))
  const aliases = new Map()
  // Stable across declaration order, including tools differing only by case.
  for (const name of [...new Set(names)].sort()) {
    const base = 'client_' + name
    let alias = base
    let n = 2
    while (taken.has(alias.toLowerCase())) alias = base + '_' + n++
    taken.add(alias.toLowerCase())
    aliases.set(name, alias)
  }
  return aliases
}

// null means the spelling is ambiguous. An unknown name returns undefined.
function toolNameMatcher(entries) {
  const exact = new Map(entries)
  const folded = new Map()
  for (const [name, clientName] of exact) {
    const key = name.toLowerCase()
    folded.set(key, folded.has(key) && folded.get(key) !== clientName ? null : clientName)
  }
  return name => typeof name === 'string' ? exact.get(name) ?? folded.get(name.toLowerCase()) : undefined
}

// Quick can quote scalars even when the original client schema specifies a
// number or boolean. Never infer a type from a value or a shortened outline.
function normalizeToolValue(value, schema, depth = 0) {
  if (!schema || value == null || depth > 24 || schema.$ref || schema.allOf || schema.if) return value
  const variants = schema.anyOf ?? schema.oneOf
  if (variants) {
    if (schema.type || !Array.isArray(variants) || (schema.anyOf && schema.oneOf)) return value
    const choices = variants.filter(v => v?.type !== 'null')
    return choices.length === 1 ? normalizeToolValue(value, choices[0], depth + 1) : value
  }
  let type = schema.type
  if (Array.isArray(type)) {
    const choices = type.filter(t => t !== 'null')
    if (choices.length !== 1) return value
    type = choices[0]
  }
  if (typeof value === 'string') {
    if (type === 'boolean' && (value === 'true' || value === 'false')) return value === 'true'
    if ((type === 'integer' || type === 'number') && /^(0|[1-9]\d{0,15})$/.test(value)) {
      const n = Number(value)
      if (Number.isSafeInteger(n)) return n
    }
  } else if (Array.isArray(value)) {
    if ((!type || type === 'array') && schema.items && !schema.prefixItems && !Array.isArray(schema.items)) {
      return value.map(item => normalizeToolValue(item, schema.items, depth + 1))
    }
  } else if (typeof value === 'object' && (!type || type === 'object') && schema.properties) {
    const result = { ...value }
    for (const key of Object.keys(value)) {
      if (Object.hasOwn(schema.properties, key)) result[key] = normalizeToolValue(value[key], schema.properties[key], depth + 1)
    }
    return result
  }
  return value
}

export function createToolCatalog(tools, choice, parallelToolCalls) {
  const aliases = clientSearchAliases(tools)
  const disabled = choice === 'none' || choice?.type === 'none'
  const named = disabled ? undefined : choice?.function?.name ?? (choice?.type === 'tool' ? choice.name : undefined)
  const required = !disabled && Boolean(named || choice === 'required' || choice?.type === 'any' || choice?.type === 'required')
  const all = tools.map(tool => {
    const description = tool.description ?? ''
    const annotations = new Map()
    const schema = slimSchema(tool.parameters ?? { type: 'object', properties: {} }, 0, annotations)
    // Keep the required schema usable on its own. With room, annotate it inline.
    // Stable pointer order also lets a later turn deliver just the missing notes.
    const notes = [...annotations.values()].map(({ path, hint }) => [path, hint])
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    const describedJSON = notes.length ? JSON.stringify(schema, (_, node) => {
      const note = annotations.get(node)
      return note ? { ...node, description: [node.description, note.hint].filter(Boolean).join(' ') } : node
    }) : undefined
    return { ...tool, name: aliases.get(tool.name) ?? tool.name, clientName: tool.name,
      description, schema, schemaJSON: JSON.stringify(schema, canonicalKeys), notes, describedJSON,
      id: digest(tool.name), hash: digest(description) }
  })
  const shown = disabled ? [] : named ? all.filter(tool => tool.clientName === named) : all
  const annotatedTools = shown.filter(tool => tool.notes.length)
  if (required && !shown.length) {
    throw Object.assign(new Error(named ? 'The selected client tool is unavailable: ' + named : 'A required tool call needs at least one declared tool.'), { status: 400 })
  }
  const must = named ? 'This request requires the client tool "' + shown[0].name + '" — reply with only its <tool_call> block.'
    : required ? 'This request requires a client tool — reply with <tool_call> block(s) only.' : ''
  const singleCallRule = parallelToolCalls === false ? 'Request at most one client tool call this turn. Wait for its result before requesting another.' : ''
  const brief = '[Client tool calling]\nCall with ' + CALL_FORMAT + '. In outlines, ? marks optional fields.'
  const availability = named ? '' : 'All declared client tools are available this turn.'
  const briefHeader = [brief, availability, must, singleCallRule].filter(Boolean).join('\n')
  const header = [
    '[Client tool calling]',
    'The application executes the client tools below on the user\'s machine and returns each result in a [tool_result …] message.',
    'To call a tool, reply with ONLY <tool_call>{"name":"<tool_name>","arguments":{<json arguments>}}</tool_call> blocks.',
    'Guidelines:',
    singleCallRule || '- one block per call; several blocks are allowed for parallel calls;',
    '- use a JSON argument object that matches the parameters;',
    '- continue the task after a [tool_result …] arrives; request fresh results when an earlier result is truncated;',
    '- updated entries replace prior definitions of the same name. Other previously described tools remain available unless this turn restricts the choice.',
    must,
    'Tools provided by the client (in parameter outlines, ? marks optional fields):',
  ].filter(Boolean).join('\n')
  const line = e => '- ' + e.tool.name + (e.desc ? ': ' + e.desc : '') + e.detail
  // For an unrestricted required choice, one usable alternative suffices at
  // the limit. A named choice must describe that particular tool's arguments.
  let minimum, minimumBytes = 0
  for (const tool of shown) {
    const entry = { tool, desc: '', level: required ? REQUIRED_FIELDS : NAME,
      detail: required ? '\n  partial outline: ' + signature(tool.schema, 'required') : '' }
    const size = escapedBytes(briefHeader + '\n' + line(entry))
    if (!minimum || size < minimumBytes) { minimum = entry; minimumBytes = size }
  }

  function prepare({ maxBytes = UPSTREAM_TEXT_LIMIT, previous, stats = {}, reminder = false } = {}) {
    const coverage = { ...previous }
    const complete = tool => {
      const sent = coverage[tool.id]
      return sent?.hash === tool.hash && sent.level === SCHEMA && sent.chars >= tool.description.length
    }
    const hasGuidelines = () => Object.values(coverage).some(r => r.level === SCHEMA || r.guidelines)
    function rememberGuidelines() {
      if (hasGuidelines()) return
      const first = shown.find(tool => coverage[tool.id])
      if (first) coverage[first.id] = { ...coverage[first.id], guidelines: true }
    }
    function improves(e) {
      const old = coverage[e.tool.id]
      return !old || old.hash !== e.tool.hash || e.level > old.level || descriptionChars(e) > old.chars
    }
    function finish(text, sent = [], omittedSchemas = 0, inlineNotes) {
      let shortened = 0, outlined = 0
      for (const e of sent) {
        const old = coverage[e.tool.id]
        const chars = descriptionChars(e)
        // An ordinary reminder repeats a tool the thread already knows.
        // Only count definitions actually introduced or updated in this render.
        if (improves(e)) {
          if (chars < e.tool.description.length) shortened++
          if (e.level === NAME) omittedSchemas++
          else if (e.level <= OUTLINE) outlined++
        }
        const level = Math.max(e.level, old?.level ?? NAME)
        // A minimum invocation can omit a changed description altogether.
        // Its replacement, including an explicit empty one, is still owed.
        const keepDescription = old && old.hash !== e.tool.hash && !chars
        coverage[e.tool.id] = keepDescription ? { ...old, level } : {
          ...old, hash: e.tool.hash, level, chars: Math.max(chars, old?.hash === e.tool.hash ? old.chars : 0),
        }
      }
      if (text.startsWith(header + '\n')) rememberGuidelines()
      return publish(text, shortened, outlined, omittedSchemas, { inlineNotes })
    }
    function publish(text, shortened, outlined, omittedSchemas, { descriptionRoom, inlineNotes } = {}) {
      const changes = []
      if (shortened) changes.push(`shortened ${shortened} tool description${shortened === 1 ? '' : 's'}`)
      if (outlined) changes.push(`sent ${outlined} parameter ${outlined === 1 ? 'schema as an outline' : 'schemas as outlines'}`)
      if (omittedSchemas) changes.push(`omitted ${omittedSchemas} parameter schema${omittedSchemas === 1 ? '' : 's'}`)
      stats.toolNotice = changes.length ? 'Magpie ' + new Intl.ListFormat('en').format(changes) + ' to fit this Quick request.' : ''
      // The handler fits this baseline alongside the conversation and caller
      // instructions before committing spare frame bytes to field meanings.
      function withParameterNotes(spareBytes = Infinity) {
        let result = text
        let delivered = coverage
        if (spareBytes > 0 && text && annotatedTools.length) {
          delivered = { ...coverage }
          if (inlineNotes && escapedBytes(inlineNotes) - escapedBytes(text) <= spareBytes) {
            result = inlineNotes
            for (const tool of annotatedTools) {
              delivered[tool.id] = { ...coverage[tool.id], notesSent: tool.notes.length }
            }
          } else {
            result = appendParameterNotes(text, descriptionRoom, spareBytes, delivered)
          }
        }
        stats.toolCoverage = delivered
        stats.needsToolSpecs = shown.length < all.length || all.some(tool =>
          !complete(tool) || (delivered[tool.id]?.notesSent ?? 0) < tool.notes.length)
        return result
      }
      return { text, withParameterNotes }
    }
    function appendParameterNotes(text, descriptionRoom, spareBytes, delivered) {
      const pending = annotatedTools.filter(tool => {
        const sent = coverage[tool.id]
        return sent?.level >= COMPACT_SCHEMA && (sent.notesSent ?? 0) < tool.notes.length
      })
      if (!pending.length) return text
      const bytes = escapedBytes(text)
      let room = Math.min(spareBytes, maxBytes - bytes, descriptionRoom ?? (previous ? CATCHUP_CAP - bytes : CATCHUP_CAP))
      let heading = '\nParameter descriptions (tool, schema path, meaning):'
      for (const tool of pending) {
        const receipt = delivered[tool.id]
        const start = receipt.notesSent ?? 0
        let i = start
        for (; i < tool.notes.length; i++) {
          const line = heading + '\n' + JSON.stringify([tool.name, ...tool.notes[i]])
          const size = escapedBytes(line)
          if (size > room) break
          text += line
          room -= size
          heading = ''
        }
        if (i > start) delivered[tool.id] = { ...receipt, notesSent: i }
      }
      return text
    }
    function descriptionChars(e) {
      return e.desc !== e.tool.description && e.desc.endsWith(TRUNC_MARK) ? e.desc.length - TRUNC_MARK.length : e.desc.length
    }
    function minimal(pending = []) {
      if (!minimum || minimumBytes > maxBytes) return finish('', [], pending.length)
      const omitted = pending.filter(tool => tool !== minimum.tool).length
      return finish(briefHeader + '\n' + line(minimum), [minimum], omitted)
    }
    function remind() {
      if (required) return minimal()
      const note = '[Client tool calling — reminder]\nAll declared client tools are available and optional this turn. To call one, reply with ' + CALL_FORMAT + '.'
      const names = note + (singleCallRule ? '\n' + singleCallRule : '') + '\nAvailable: ' + shown.map(t => t.name).join(', ')
      const budget = previous ? Math.min(maxBytes, Math.max(CATCHUP_CAP, minimumBytes)) : maxBytes
      if (escapedBytes(names) <= budget) return finish(names)
      return minimal()
    }
    if (!shown.length) return finish('')
    const priority = t => coverage[t.id]?.hash === t.hash ? 1 : 0
    const pending = shown.filter(t => !complete(t)).sort((a, b) => priority(a) - priority(b))
    if (!pending.length || reminder) return remind()
    if (previous) return catchUp()

    function catchUp() {
      const hint = '\nUpdate only the named field. Each parameters entry replaces its earlier schema. Append only a continued description.'
      let prefix = briefHeader + hint
      let room = maxBytes - escapedBytes(prefix)
      if (room < 0) return minimal(pending.filter(tool => !previous[tool.id]))

      const receipt = tool => coverage[tool.id] ?? { hash: tool.hash, chars: 0, level: NAME }
      let details = ''
      let changed = false
      function update(tool, fields) {
        coverage[tool.id] = { ...receipt(tool), ...fields }
        changed = true
      }
      function append(value) {
        const bytes = escapedBytes(value)
        if (bytes > room) return false
        details += value
        room -= bytes
        return true
      }
      function sendSchema(tool) {
        if (receipt(tool).level >= COMPACT_SCHEMA || !append('\n- ' + tool.name + '\n  parameters: ' + tool.schemaJSON)) return false
        update(tool, { level: COMPACT_SCHEMA })
        return true
      }
      // The full schema also satisfies a forced choice. Reserve its outline only
      // when the schema is already known or cannot fit in this turn.
      if (required && !sendSchema(minimum.tool)) {
        if (!append('\n' + line(minimum))) return minimal(pending.filter(tool => !previous[tool.id]))
        if (receipt(minimum.tool).level < REQUIRED_FIELDS) update(minimum.tool, { level: REQUIRED_FIELDS })
      }
      for (const tool of pending) sendSchema(tool)
      // Give other whole schemas a chance before adding outlines for those that did not fit.
      for (const tool of pending) {
        if (receipt(tool).level >= REQUIRED_FIELDS) continue
        if (append('\n- ' + tool.name + '\n  partial outline: ' + signature(tool.schema, 'required'))) {
          update(tool, { level: REQUIRED_FIELDS })
        } else if (!coverage[tool.id] && append('\n- ' + tool.name)) {
          update(tool, { level: NAME })
        }
      }

      const fullHeader = availability ? header + '\n' + availability : header
      const extra = escapedBytes(fullHeader) - escapedBytes(briefHeader)
      const knownGuidelines = hasGuidelines()
      const useHeader = !knownGuidelines && extra <= room
      if (useHeader) {
        prefix = fullHeader + hint
        room -= extra
      }
      // Description updates share 8 KiB, including their instructions and labels.
      // Schema bytes, including a required outline, use the separate frame allowance.
      room = Math.min(room, CATCHUP_CAP - escapedBytes(prefix))
      for (const tool of pending) {
        const old = receipt(tool)
        if (old.level === COMPACT_SCHEMA && (knownGuidelines || useHeader)) update(tool, { level: SCHEMA })
        const start = old.hash === tool.hash ? old.chars : 0
        if (!tool.description && old.hash !== tool.hash) {
          if (append('\n- ' + tool.name + '\n  description: (cleared)')) update(tool, { hash: tool.hash, chars: 0 })
        } else if (start < tool.description.length) {
          const label = '\n- ' + tool.name + (start ? '\n  description continued: ' : '\n  description: ')
          const part = fitBytes(tool.description.slice(start), room - escapedBytes(label), escapedBytes)
          if (part && append(label + part)) update(tool, { hash: tool.hash, chars: start + part.length })
        }
      }
      if (!changed) return remind()
      // ToolSearch can add a tool between turns. Keep the current roster visible
      // beside its new definition when both fit in this update.
      if (!named && shown.some(t => previous[t.id]) && shown.some(t => !previous[t.id])) {
        append('\n[Client tool calling — reminder]\nAvailable: ' + shown.map(t => t.name).join(', '))
      }
      if (useHeader) rememberGuidelines()
      let shortened = 0, outlined = 0, omitted = 0
      for (const tool of pending) {
        const old = previous[tool.id], sent = coverage[tool.id]
        if (!old && (!sent || sent.level === NAME)) omitted++
        else if (!old && sent.level <= OUTLINE) outlined++
        if (old?.hash !== tool.hash && sent?.hash === tool.hash && sent.chars < tool.description.length) shortened++
      }
      return publish(prefix + details, shortened, outlined, omitted, { descriptionRoom: room })
    }

    const entries = pending.map(tool => ({
      tool, desc: tool.description, level: SCHEMA, detail: '\n  parameters: ' + JSON.stringify(tool.schema),
    }))
    let prefix = header
    const textFor = list => prefix + '\n' + list.map(line).join('\n')
    function deliver(candidates = entries, omitted = 0) {
      if (required && candidates.every(e => e.level === NAME)) return minimal(pending)
      return finish(textFor(candidates), candidates, omitted)
    }

    if (annotatedTools.length) {
      const described = textFor(entries.map(e => e.tool.describedJSON
        ? { ...e, detail: '\n  parameters: ' + e.tool.describedJSON } : e))
      if (escapedBytes(described) <= maxBytes) return finish(textFor(entries), entries, 0, described)
    }
    for (const limit of [Infinity, 2048, 1024, 256, 96]) {
      for (const e of entries) e.desc = capText(e.tool.description, limit, escapedBytes)
      if (escapedBytes(textFor(entries)) <= maxBytes) return deliver()
    }
    // Replace the largest schemas first, stopping as soon as the catalog fits.
    function replaceLargest(level, detailFor) {
      let size = escapedBytes(textFor(entries))
      const replacements = entries.map(e => {
        const detail = detailFor(e.tool.schema)
        return { e, detail, saved: escapedBytes(e.detail) - escapedBytes(detail) }
      }).sort((a, b) => b.saved - a.saved)
      for (const { e, detail, saved } of replacements) {
        if (size <= maxBytes || saved <= 0) break
        e.level = level
        e.detail = detail
        size -= saved
      }
      return size <= maxBytes
    }
    if (replaceLargest(OUTLINE, s => '\n  outline: ' + signature(s))) return deliver()
    for (const e of entries) {
      e.desc = ''
      if (e.level === SCHEMA) e.level = COMPACT_SCHEMA // the short header omits the guidelines
    }
    prefix = briefHeader
    if (escapedBytes(textFor(entries)) <= maxBytes) return deliver()
    if (replaceLargest(PARTIAL, s => '\n  partial outline: ' + signature(s, true))) return deliver()
    if (required) return minimal(pending)
    if (replaceLargest(NAME, () => '')) return deliver()
    let room = maxBytes - escapedBytes(prefix)
    const fit = []
    for (const e of entries) {
      const size = escapedBytes('\n' + line(e))
      if (size <= room) { fit.push(e); room -= size }
    }
    return fit.length ? deliver(fit, entries.length - fit.length) : minimal(pending)
  }
  // Object key order and the order of advertised tools do not change the contract.
  // Session receipts are keyed by the client name. A changed wire spelling
  // invalidates an old binding even when the JSON schema is identical.
  const unannotatedHashes = {}
  const schemaHashes = Object.fromEntries(all.map(t => {
    const schema = t.name === t.clientName ? t.schemaJSON : JSON.stringify([t.name, t.schemaJSON])
    const shapeHash = digest(schema)
    if (!t.notes.length) return [t.id, shapeHash]
    // Older entries never sent optional field meanings. They may receive
    // these notes on their existing thread when the underlying schema agrees.
    unannotatedHashes[t.id] = shapeHash
    return [t.id, digest(JSON.stringify([schema, t.notes]))]
  }))
  const matchesSchema = (id, hash) => schemaHashes[id] === hash || unannotatedHashes[id] === hash
  const contracts = all.map(t => [t.clientName, schemaHashes[t.id]])
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  const searchTools = shown.filter(t => t.name !== t.clientName)
  const wireNames = shown.map(t => [t.name, t.clientName])
  const matchWireName = toolNameMatcher(wireNames)
  // Text can echo the client's original search name. A native search event
  // belongs to Quick unless it uses a name advertised on the wire.
  const matchTextName = searchTools.length
    ? toolNameMatcher(wireNames.concat(searchTools.map(t => [t.clientName, t.clientName]))) : matchWireName
  // Duplicate declarations cannot tell us which contract the client intended.
  const schemas = new Map()
  for (const { clientName, parameters } of shown) schemas.set(clientName, schemas.has(clientName) ? null : parameters)
  const normalizeArguments = (name, args) => normalizeToolValue(args, schemas.get(name))
  function wrapPatch(name, text) {
    if (matchTextName(name) !== 'apply_patch') return
    const schema = schemas.get('apply_patch')
    if (schema?.properties?.input?.type !== 'string' || (schema.type && schema.type !== 'object')) return
    if (Array.isArray(schema.required) && schema.required.some(k => k !== 'input')) return
    const lines = text.trimEnd().split(/\r?\n/)
    if (lines.shift() !== '*** Begin Patch' || lines.pop() !== '*** End Patch') return
    if (!lines.some(line => line.trim()) || lines.some(line => /^\*\*\* (Begin|End) Patch\s*$/.test(line))) return
    return { input: text }
  }
  let searchNote = ''
  if (searchTools.length) {
    const mapping = searchTools.length <= 4
      ? searchTools.map(t => t.clientName + ' is listed as ' + t.name).join(', ')
      : 'Use the client-prefixed names in this turn’s tool list'
    searchNote = 'Quick’s built-in web search is off. The application executes its own declared search functions: ' + mapping + '. Follow the caller’s instructions on whether to search.'
  }
  return { required, named, disabled, visible: shown, aliases, searchNote, matchWireName, matchTextName,
    contracts, schemaHashes, matchesSchema, minimumBytes, prepare, normalizeArguments, wrapPatch,
    render: options => prepare(options).withParameterNotes() }
}

/** Standalone formatter; the handler also uses the catalog's minimum for budgeting. */
export function buildToolPreamble(tools, choice, options) {
  return createToolCatalog(tools, choice).render(options)
}

const OPEN_TAG = '<tool_call>'
const CLOSE_TAG = '</tool_call>'
const TICK = '`'

const toolCallBlock = json => OPEN_TAG + json + CLOSE_TAG

/** Only calls with a corresponding client result in this follow-up can have been replayed. */
export function returnedToolCalls(calls, followUp, wireTails, aliases, declared) {
  if (!Array.isArray(calls)) return []
  const ids = new Set()
  for (const message of followUp) {
    const role = canonRole(message.role)
    // An explicit user prompt can ask to quote or repeat the call. Claude's
    // system reminders can accompany an otherwise automatic tool result.
    if (role === 'user' && textOf(message.content).replace(REMINDER_RE, '').trim()) return []
    if (role === 'tool' || role === 'function') ids.add(message.tool_call_id ?? message.id)
  }
  const returned = []
  for (const call of calls) {
    if (!call?.id || !ids.has(call.id)) continue
    const fn = call.function ?? call
    let args = fn.arguments
    if (typeof args === 'string') {
      try { args = JSON.parse(args) } catch { continue }
    }
    if (!fn.name || !args || typeof args !== 'object' || Array.isArray(args)) continue
    const canonical = toolCallBlock(JSON.stringify({ name: fn.name, arguments: args }))
    const wire = wireTails?.[call.id]
    const tails = [canonical]
    const alias = aliases?.get(fn.name)
    if (alias) tails.push(toolCallBlock(JSON.stringify({ name: alias, arguments: args })))
    if (typeof wire === 'string') {
      if (!tails.includes(wire)) tails.push(wire)
    } else {
      // After a restart the client may have reordered the argument keys. Any
      // one of these fields could have been the last one in the original call.
      for (const [key, value] of Object.entries(args).slice(0, -1)) {
        tails.push(JSON.stringify(key) + ':' + JSON.stringify(value) + '}}' + CLOSE_TAG)
      }
    }
    returned.push({ name: fn.name, args, tails, repeated: false })
  }
  if (returned.length && declared) {
    // Older replies can carry the model's spelling. Preserve their raw tails
    // and resolve replay identity against all declarations, including tools
    // that a named choice excludes on the current turn.
    const match = toolNameMatcher(declared.map(t => [t.name, t.name]))
    for (const call of returned) call.name = match(call.name) ?? call.name
  }
  return returned
}

/** Hold a possible leading suffix before the tool parser or the client sees any of its bytes. */
export function createToolReplayFilter(returned) {
  let watching = returned.length > 0
  let whitespace = ''
  let pending = ''
  let nextProbe = 1
  let seen = false
  // Initially only a proper suffix proves a replay. Once confirmed, Quick can
  // also repeat the whole call before sending another suffix or the next action.
  const eligibleTail = (call, tail) => !call.repeated && tail.startsWith(OPEN_TAG) ? tail.slice(1) : tail
  function release() {
    watching = false
    const text = whitespace + pending
    whitespace = pending = ''
    return text
  }
  function holdWhitespace(text) {
    const rest = text.trimStart()
    whitespace += text.slice(0, text.length - rest.length)
    return rest
  }
  function removeRepeatedPrefix(from) {
    for (let at = pending.indexOf(CLOSE_TAG, from); at !== -1; at = pending.indexOf(CLOSE_TAG, at + 1)) {
      if (at === 0) continue // a literal closing tag alone proves nothing
      const end = at + CLOSE_TAG.length
      const suffix = pending.slice(0, end)
      const matches = returned.filter(call => call.tails.some(tail => eligibleTail(call, tail).endsWith(suffix)))
      if (matches.length) {
        for (const call of matches) call.repeated = true
        seen = true
        whitespace = ''
        pending = holdWhitespace(pending.slice(end))
        return true
      }
    }
    return false
  }
  return {
    push(delta) {
      if (!watching || !delta) return delta
      let from = Math.max(0, pending.length - CLOSE_TAG.length + 1)
      pending += pending ? delta : holdWhitespace(delta)
      while (removeRepeatedPrefix(from)) {
        from = 0
        nextProbe = 1
      }
      // Recheck at doubling lengths so a long Edit streamed byte by byte does
      // not search its entire previous payload once for every character.
      if (pending.length >= nextProbe) {
        if (!returned.some(call => call.tails.some(tail => eligibleTail(call, tail).includes(pending)))) return release()
        nextProbe = pending.length * 2
      }
      return ''
    },
    end() {
      const text = release()
      return seen && !text.trim() ? '' : text
    },
    skipCall(name, args) {
      // Identical calls are legitimate on ordinary turns. Suppress only an
      // invocation whose replay was established on this request or its retry.
      if (!returned.some(call => call.repeated && call.name === name && isDeepStrictEqual(call.args, args))) return false
      seen = true
      return true
    },
    get seen() { return seen },
  }
}

/** Parse client calls incrementally. Markdown code and escaped tags stay verbatim. */
export function createToolCallParser({ captureTail = false, wrapPatch } = {}) {
  let buffer = ''
  let block = null
  let quoted = false, jsonEscape = false
  let ticks = 0, fence = '', indent = 0, escaped = false
  let dropped, droppedName
  const pending = [] // parsed calls waiting for id assignment

  function recordDrop(reason) {
    if (dropped) return
    dropped = reason
    droppedName = guessName(block) || undefined
  }

  // Consume plain text, keeping a split tag or Markdown delimiter for the next delta.
  function plainEnd(final) {
    let i = 0
    while (i < buffer.length) {
      const ch = buffer[i]
      if (!ticks && !fence && !escaped && ch === '<') {
        if (buffer.startsWith(OPEN_TAG, i)) {
          // A marker mentioned in prose can be followed by an actual call. Leave
          // the mention in the text and let the scanner find the later call.
          if (indent < 0) {
            const after = buffer.slice(i + OPEN_TAG.length).trimStart()
            if (!after && !final) break
            if (!after.startsWith('{') && !after.startsWith(TICK)) {
              i += OPEN_TAG.length
              continue
            }
          }
          return { length: i, open: true }
        }
        if (!final && OPEN_TAG.startsWith(buffer.slice(i))) break
      }
      if (ch === TICK || (ch === '~' && indent >= 0 && indent <= 3)) {
        let end = i + 1
        while (end < buffer.length && buffer[end] === ch) end++
        if (end === buffer.length && !final) break
        const count = end - i
        if (fence) {
          if (indent >= 0 && indent <= 3 && ch === fence[0] && count >= fence.length) {
            let next = end
            while (buffer[next] === ' ' || buffer[next] === '\t' || buffer[next] === '\r') next++
            if (next === buffer.length && !final) break
            if (next === buffer.length || buffer[next] === '\n') fence = ''
          }
        } else if (ticks) {
          if (ch === TICK && count === ticks) ticks = 0
        } else if (!escaped) {
          if (indent >= 0 && indent <= 3 && count >= 3) fence = buffer.slice(i, end)
          else if (ch === TICK) ticks = count
        }
        indent = -1
        escaped = false
        i = end
        continue
      }
      if (ch === '\n') {
        if (indent >= 0) ticks = 0 // an inline code span cannot cross a paragraph
        indent = 0
      }
      else if (indent >= 0) indent = ch === ' ' ? indent + 1 : -1
      escaped = ch === '\\' && !escaped
      i++
    }
    return { length: i, open: false }
  }

  // A tag inside a JSON string is part of the tool's arguments. Track string
  // escapes across deltas, and resynchronise on a new unquoted opening tag.
  function blockEnd(final) {
    let i = 0
    for (; i < buffer.length; i++) {
      const ch = buffer[i]
      if (quoted) {
        if (jsonEscape) jsonEscape = false
        else if (ch === '\\') jsonEscape = true
        else if (ch === '"') quoted = false
      } else if (ch === '"') {
        quoted = true
      } else if (ch === '<') {
        if (buffer.startsWith(CLOSE_TAG, i)) return { length: i, tag: CLOSE_TAG }
        if (buffer.startsWith(OPEN_TAG, i)) return { length: i, tag: OPEN_TAG }
        if (!final && buffer.length - i < CLOSE_TAG.length) {
          const tail = buffer.slice(i)
          if (OPEN_TAG.startsWith(tail) || CLOSE_TAG.startsWith(tail)) break
        }
      }
    }
    return { length: i }
  }

  function drain(final, recoverUnclosed = false) {
    const text = [], calls = []
    while (buffer) {
      if (block === null) {
        const { length, open } = plainEnd(final)
        text.push(buffer.slice(0, length))
        buffer = buffer.slice(length)
        if (!open) break
        buffer = buffer.slice(OPEN_TAG.length)
        block = ''
        indent = -1
        escaped = false
      } else {
        const { length, tag } = blockEnd(final)
        block += buffer.slice(0, length)
        buffer = buffer.slice(length)
        if (!tag) break
        buffer = buffer.slice(tag.length)
        const call = tag === CLOSE_TAG && parseCall(block, { captureTail, wrapPatch })
        if (call) calls.push(call)
        else if (tag === OPEN_TAG && !/^\s*[{`]/.test(block)) text.push(OPEN_TAG + block)
        else recordDrop(tag === CLOSE_TAG ? 'invalid' : 'unterminated')
        block = tag === OPEN_TAG ? '' : null
        quoted = jsonEscape = false
      }
    }
    if (final && block !== null) {
      if (!/^\s*[{`]/.test(block)) {
        text.push(OPEN_TAG + block)
      } else if (recoverUnclosed) {
        // A normally completed turn can end between the JSON and the last
        // character of its closing tag. Recover only a complete JSON value.
        const end = block.length - heldPrefixLen(block, CLOSE_TAG)
        const call = parseCall(block.slice(0, end), { repair: false, captureTail, wrapPatch })
        if (call) calls.push(call)
        else recordDrop(block.trimEnd().endsWith(CLOSE_TAG) ? 'invalid' : 'unterminated')
      }
      block = null
    }
    for (const call of calls) pending.push(call)
    return { text: text.join(''), calls }
  }

  return {
    push(delta) {
      buffer += delta || ''
      return drain(false)
    },
    end({ recoverUnclosed = true } = {}) { return { ...drain(true, recoverUnclosed), dropped, droppedName } },
    get calls() { return pending },
  }
}

/** Best-effort tool name out of a block that failed to parse. */
function guessName(json) {
  const m = /"name"\s*:\s*"([^"\\]{1,128})"/.exec(json)
  return m ? m[1] : ''
}

function parseCall(json, { repair = true, captureTail = false, wrapPatch } = {}) {
  let obj
  try {
    obj = JSON.parse(json.trim())
  } catch {
    if (!repair) return null
    // The model sometimes wraps the JSON in stray markup — a ```json fence or
    // an Anthropic-style `</invoke>` before </tool_call> (seen live on a 6 KB
    // Bash heredoc). Retry on the outermost {…} span before giving up.
    const a = json.indexOf('{')
    const b = json.lastIndexOf('}')
    if (a < 0 || b <= a) return null
    if (!/^\s*(?:```(?:json)?\s*)?$/i.test(json.slice(0, a)) ||
        !/^(?:\s|<\/invoke>|```)*$/i.test(json.slice(b + 1))) return null
    const span = json.slice(a, b + 1)
    try { obj = JSON.parse(escapeRawControls(span)) } catch { return null }
  }
  if (obj === undefined) return null
  const name = obj?.name ?? obj?.tool ?? obj?.function?.name
  if (typeof name !== 'string' || !name) return null
  let args = [obj.arguments, obj.args, obj.input, obj.parameters, obj.function?.arguments]
    .find(value => value !== undefined)
  if (args === undefined) args = {} // a no-argument call may omit the field
  if (typeof args === 'string') {
    try { args = JSON.parse(args) } catch { args = wrapPatch?.(name, args) }
  }
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return null
  const call = { name, arguments: args }
  // The client can reorder or reserialize the arguments before returning a
  // result. Keep the original spelling in the in-memory session entry only.
  if (captureTail) call.wireTail = toolCallBlock(json).slice(-UPSTREAM_TEXT_LIMIT)
  return call
}

/** Assign OpenAI-style ids to parsed calls: call_<rand>. */
export function withCallIds(calls) {
  return calls.map((c) => ({
    id: `call_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`,
    type: 'function',
    function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) },
  }))
}

const CTRL_ESC = { '\n': '\\n', '\r': '\\r', '\t': '\\t', '\b': '\\b', '\f': '\\f' }

/** Escape raw control characters that sit inside JSON string literals. */
export function escapeRawControls(s) {
  let out = ''
  let inStr = false
  let esc = false
  for (const ch of s) {
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      else if (ch < ' ') { out += CTRL_ESC[ch] ?? `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`; continue }
    } else if (ch === '"') inStr = true
    out += ch
  }
  return out
}

// A Quick citation block holds nothing but markdown links, e.g.
// `<sources> [numeric tool args](mem://d5e9…) </sources>`. A real XML
// <sources> element (Maven build-helper's <sources><source>…) never does.
const CITATIONS_ONLY = /^\s*(?:\[[^\]\n]*\]\([^)\s]+\)[\s,;]*)+$/
const SOURCES_SCAN_CAP = 4096

/** Characters to hold when a citation tag or Markdown fence spans deltas. */
function heldPrefixLen(buf, tag) {
  const max = Math.min(buf.length, tag.length - 1)
  for (let k = max; k >= 1; k--) {
    if (buf.endsWith(tag.slice(0, k))) return k
  }
  return 0
}

/**
 * Streaming remover for Quick-app citation blocks that the prompt note alone
 * doesn't always suppress. Conservative: a `<sources>…</sources>` block is
 * dropped outside a ``` code fence if it contains only markdown links, or
 * if it is an empty footer on a separate line at the end of the reply.
 * push(delta) → visible text; end() → whatever was still held back.
 */
export function createSourcesStripper() {
  const OPEN = '<sources>'
  const CLOSE = '</sources>'
  let buf = ''
  let inBlock = false
  let inner = ''
  let inFence = false
  let lineBreaks = ''
  const emit = (s) => {
    // Track ``` fences in what actually goes out, so blocks inside code are kept.
    const n = s.split('```').length - 1
    if (n % 2) inFence = !inFence
    // Keep the paragraph separator until we know whether a footer follows it.
    const text = lineBreaks + s
    lineBreaks = text.match(/(?:\r?\n){0,2}\r?$/)[0]
    return text.slice(0, text.length - lineBreaks.length)
  }
  const drain = (ending = false) => {
    let out = ''
    for (;;) {
      if (!inBlock) {
        const i = inFence ? -1 : buf.indexOf(OPEN)
        const fence = buf.indexOf('```')
        if (fence >= 0 && (i < 0 || fence < i)) {
          // emit through the fence marker so the fence state flips first
          out += emit(buf.slice(0, fence + 3))
          buf = buf.slice(fence + 3)
          continue
        }
        if (i < 0) {
          const hold = Math.max(inFence ? 0 : heldPrefixLen(buf, OPEN), heldPrefixLen(buf, '```'))
          out += emit(buf.slice(0, buf.length - hold))
          buf = buf.slice(buf.length - hold)
          return out
        }
        out += emit(buf.slice(0, i))
        buf = buf.slice(i + OPEN.length)
        inBlock = true
        inner = ''
      }
      const j = buf.indexOf(CLOSE)
      if (j < 0) {
        const hold = heldPrefixLen(buf, CLOSE)
        inner += buf.slice(0, buf.length - hold)
        buf = buf.slice(buf.length - hold)
        if (inner.length > SOURCES_SCAN_CAP) {
          // too long to be a citation list: give it back untouched
          out += emit(OPEN + inner)
          inBlock = false
          inner = ''
          continue
        }
        return out
      }
      const body = inner + buf.slice(0, j)
      const after = buf.slice(j + CLOSE.length)
      if (lineBreaks.endsWith('\n') && body.length + after.length <= SOURCES_SCAN_CAP && !body.trim() && !after.trim()) {
        // Later text (for example a closing XML parent) makes this pair literal.
        if (!ending) return out
        lineBreaks = ''
        buf = ''
      } else {
        if (!CITATIONS_ONLY.test(body)) out += emit(OPEN + body + CLOSE)
        buf = after
      }
      inBlock = false
      inner = ''
    }
  }
  return {
    push(delta) { buf += delta || ''; return drain() },
    end() {
      let out = drain(true)
      if (inBlock) out += emit(OPEN + inner + buf)
      else out += emit(buf)
      out += lineBreaks
      lineBreaks = ''
      buf = ''
      inner = ''
      inBlock = false
      return out
    },
  }
}
