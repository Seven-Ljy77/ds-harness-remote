/** Read-only history projection. Never removes records or changes cursor/identity/state. */
const LIMIT = 512
const MARKER = '\n[Compact history: output omitted]'
const TOOL_EVENT_TYPES = new Set([
  'tool/call',
  'tool/result',
  'tool/ptc-dispatch',
  'tool/ptc-dispatch-start',
  'tool/code-dispatch',
  'tool/code-dispatch-start',
])
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

function summary(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value) ?? ''
  if (text.length <= LIMIT) return text
  return text.slice(0, LIMIT) + MARKER
}

function toolValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(item => toolValue(item))
  if (!object(value)) return value
  const result: Record<string, unknown> = { ...value }
  for (const [key, child] of Object.entries(value)) {
    if (['input', 'arguments', 'output', 'result', 'rawInput', 'rawOutput', 'uiResultMeta', 'meta', 'argumentsDelta', 'code'].includes(key)) {
      result[key] = typeof child === 'string' ? summary(child) : { summary: summary(child) }
    } else if (key === 'content' && Array.isArray(child)) {
      let previews = 0
      const blocks = child.flatMap(block => {
        // Keep every tool correlation block, even when several share a message.
        if (object(block) && (block.type === 'tool-call' || block.type === 'tool-result')) return [toolValue(block)]
        const preview = object(block) ? block.text ?? block : block
        if (previews++ >= 2) return []
        return [{ type: 'text', text: summary(preview) }]
      })
      // An omitted block must never turn a failed result into a success.
      if (child.some(block => object(block) && block.isError === true) && object(blocks[0])) blocks[0].isError = true
      result[key] = blocks
    } else if (key === 'text' && typeof child === 'string') result[key] = summary(child)
    else result[key] = toolValue(child)
  }
  return result
}

function compactMessageSource(value: unknown, isInjectedUser: boolean): unknown {
  if (!object(value)) return value
  let next: Record<string, unknown> = value
  if ('replayState' in next) {
    const { replayState: _replayState, ...rest } = next
    next = rest
  }
  if (isInjectedUser) {
    const { entries: _entries, sections: _sections, changes: _changes, baselineIdentity: _baselineIdentity, ...rest } = next
    next = rest
  }
  return next
}

/**
 * Usage carried by the last usage chunk of a V3 `assistant/message.data.stream`.
 * Mirrors the Android `nativeUsage()` fallback, so omitting `stream` from the
 * compact projection never hides Token usage that client could still derive.
 */
function streamUsage(stream: unknown): Record<string, unknown> | undefined {
  if (!Array.isArray(stream)) return undefined
  for (let index = stream.length - 1; index >= 0; index--) {
    const row = stream[index]
    if (object(row) && row.type === 'chunk' && object(row.chunk) && row.chunk.type === 'usage') {
      return object(row.chunk.usage) ? row.chunk.usage : undefined
    }
  }
  return undefined
}

function messageValue(value: unknown, isInjectedUser = false): unknown {
  if (Array.isArray(value)) return value.map(item => messageValue(item, isInjectedUser))
  if (!object(value)) return value
  if (value.type === 'tool-call' || value.type === 'tool-result') return toolValue(value)
  if (value.type === 'text' && typeof value.text === 'string' && value.text.length > LIMIT) {
    if (isInjectedUser) return { ...value, text: summary(value.text) }
  }
  const out: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value)) {
    if (key === 'stream') continue
    if (key === 'source') out[key] = compactMessageSource(child, isInjectedUser)
    else out[key] = messageValue(child, isInjectedUser)
  }
  // An explicit top-level usage keeps priority, exactly like the client fallback.
  if (value.usage === undefined || value.usage === null) {
    const usage = streamUsage(value.stream)
    if (usage !== undefined) out.usage = messageValue(usage, isInjectedUser)
  }
  return out
}

const PRESERVED_USER_SOURCE_KINDS = new Set(['user', 'user-question-reply', 'schedule'])

/**
 * Only non-human context injections carry an explicit `source.kind` other than
 * preserved conversational user/schedule/question-reply records (e.g.
 * `'agent-instructions'`, `'skill-catalog'`, `'runtime-context'`).
 * Human prompts are never truncated.
 */
function isInjectedUserEvent(event: Record<string, unknown>): boolean {
  const data = object(event.data) ? event.data : undefined
  const msg = data && object(data.message) ? data.message : data
  const src = msg && object(msg.source) ? msg.source : undefined
  return Boolean(src && typeof src.kind === 'string' && !PRESERVED_USER_SOURCE_KINDS.has(src.kind))
}

function requestHeaderEvent(event: Record<string, unknown>): Record<string, unknown> {
  if (!object(event.data) || !object(event.data.header)) return event
  const { tools: _tools, system: _system, ...restHeader } = event.data.header
  return { ...event, data: { ...event.data, header: restHeader } }
}

function project(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(item => project(item))
  if (!object(value)) return value
  // Only history containers and native events are projected. Other RPCs never use this helper.
  if (object(value.event)) {
    const eventType = String(value.event.type)
    if (TOOL_EVENT_TYPES.has(eventType)) {
      const { view, ...rest } = value
      const event = toolValue(value.event) as Record<string, unknown>
      const data = object(event.data) ? event.data : {}
      const title = object(view) && object(view.view) ? view.view.title : undefined
      return { ...rest, event: { ...event, data: { ...data, ...(typeof title === 'string' && !data.name && !data.toolName ? { toolName: title } : {}) } } }
    }
    if (eventType === 'request/header') return { ...value, event: requestHeaderEvent(value.event) }
    if (eventType === 'assistant/message') return { ...value, event: messageValue(value.event, false) }
    if (eventType === 'user/message') return { ...value, event: messageValue(value.event, isInjectedUserEvent(value.event)) }
  }
  if (typeof value.type === 'string') {
    if (TOOL_EVENT_TYPES.has(value.type)) return toolValue(value)
    if (value.type === 'request/header') return requestHeaderEvent(value)
    if (value.type === 'assistant/message') return messageValue(value, false)
    if (value.type === 'user/message') return messageValue(value, isInjectedUserEvent(value))
  }
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, project(child)]))
}

export function compactHistory<T>(value: T): T {
  return project(value) as T
}
