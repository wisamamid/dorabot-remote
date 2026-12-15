import { describe, expect, it } from 'vitest'
import type { ChatItem, SessionMessage } from './gateway.js'
import {
  appendToolOutputDelta,
  applyStreamEvent,
  applyToolResult,
  cleanToolName,
  finalizeStreaming,
  parsePartialJson,
  sessionMessagesToChatItems,
  toolStatusText,
} from './stream.js'

const start = (block: Record<string, unknown>) => ({ type: 'content_block_start', content_block: block })
const delta = (d: Record<string, unknown>) => ({ type: 'content_block_delta', delta: d })
const stop = { type: 'content_block_stop' }

describe('cleanToolName', () => {
  it('strips the mcp__<server>__ prefix and leaves plain names alone', () => {
    expect(cleanToolName('mcp__dorabot-tools__tasks_add')).toBe('tasks_add')
    expect(cleanToolName('mcp__a__b__c')).toBe('b__c')
    expect(cleanToolName('Bash')).toBe('Bash')
  })

  it('maps empty input to "unknown" and keeps a malformed mcp name whole', () => {
    expect(cleanToolName('')).toBe('unknown')
    expect(cleanToolName('mcp__')).toBe('mcp__')
  })
})

describe('parsePartialJson', () => {
  it('parses complete JSON as-is', () => {
    expect(parsePartialJson('{"a":1}')).toEqual({ a: 1 })
  })

  it('repairs a truncated object, array and open string', () => {
    expect(parsePartialJson('{"cmd":"ls -la')).toEqual({ cmd: 'ls -la' })
    expect(parsePartialJson('{"items":[1,2')).toEqual({ items: [1, 2] })
    expect(parsePartialJson('{"a":{"b":[')).toEqual({ a: { b: [] } })
  })

  it('fills a dangling key with null and drops a trailing comma', () => {
    expect(parsePartialJson('{"a":1,"b":')).toEqual({ a: 1, b: null })
    expect(parsePartialJson('{"a":1,')).toEqual({ a: 1 })
  })

  it('returns null for empty or unrecoverable input instead of throwing', () => {
    expect(parsePartialJson('   ')).toBeNull()
    expect(parsePartialJson('{"a" 1')).toBeNull()
  })
})

describe('applyStreamEvent', () => {
  it('builds a streaming text block from start and deltas, then stops it', () => {
    let items: ChatItem[] = []
    items = applyStreamEvent(items, start({ type: 'text' }))
    items = applyStreamEvent(items, delta({ type: 'text_delta', text: 'Hel' }))
    items = applyStreamEvent(items, delta({ type: 'text_delta', text: 'lo' }))
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ type: 'text', content: 'Hello', streaming: true })
    items = applyStreamEvent(items, stop)
    expect(items[0]).toMatchObject({ content: 'Hello', streaming: false })
  })

  it('appends a tool_use item with a cleaned name and an empty input until its JSON arrives', () => {
    const items = applyStreamEvent([], start({ type: 'tool_use', id: 't1', name: 'mcp__dorabot-tools__tasks_view' }))
    expect(items[0]).toMatchObject({ type: 'tool_use', id: 't1', name: 'tasks_view', input: '', streaming: true })
  })

  it('keeps a tool streaming through content_block_stop (only tool_result ends it)', () => {
    let items = applyStreamEvent([], start({ type: 'tool_use', id: 't1', name: 'Bash' }))
    items = applyStreamEvent(items, delta({ type: 'input_json_delta', partial_json: '{"command":"ls"}' }))
    items = applyStreamEvent(items, stop)
    expect(items[0]).toMatchObject({ streaming: true })
  })

  it('accumulates thinking deltas into the open thinking block', () => {
    let items = applyStreamEvent([], start({ type: 'thinking' }))
    items = applyStreamEvent(items, delta({ type: 'thinking_delta', thinking: 'consider ' }))
    items = applyStreamEvent(items, delta({ type: 'thinking_delta', thinking: 'options' }))
    expect(items[0]).toMatchObject({ type: 'thinking', content: 'consider options', streaming: true })
  })

  it('a late text delta after the turn closed appends to the last text block', () => {
    let items = applyStreamEvent([], start({ type: 'text' }))
    items = applyStreamEvent(items, delta({ type: 'text_delta', text: 'done' }))
    items = applyStreamEvent(items, stop)
    items = applyStreamEvent(items, delta({ type: 'text_delta', text: '!' }))
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ content: 'done!' })
  })

  it('ignores unknown events and malformed payloads without changing the list', () => {
    const items: ChatItem[] = [{ type: 'result', timestamp: 1 } as ChatItem]
    expect(applyStreamEvent(items, { type: 'message_start' })).toBe(items)
    expect(applyStreamEvent(items, { type: 'content_block_start' })).toBe(items)
    expect(applyStreamEvent(items, { type: 'content_block_delta' })).toBe(items)
    expect(applyStreamEvent(items, start({ type: 'redacted_thinking' }))).toBe(items)
  })

  it('returns the same array when there is nothing to stop', () => {
    const items: ChatItem[] = [{ type: 'text', content: 'x', timestamp: 1 }]
    expect(applyStreamEvent(items, stop)).toBe(items)
  })
})

describe('appendToolOutputDelta and applyToolResult', () => {
  const withTool = (): ChatItem[] => applyStreamEvent([], start({ type: 'tool_use', id: 't1', name: 'Bash' }))

  it('appends streamed stdout onto the matching tool, reporting applied', () => {
    const a = appendToolOutputDelta(withTool(), 't1', 'line 1\n')
    const b = appendToolOutputDelta(a.items, 't1', 'line 2\n')
    expect(b.applied).toBe(true)
    expect(b.items[0]).toMatchObject({ output: 'line 1\nline 2\n', streaming: true })
  })

  it('reports not applied for an unknown tool id', () => {
    const items = withTool()
    expect(appendToolOutputDelta(items, 'nope', 'x')).toEqual({ items, applied: false })
  })

  it('a tool result ends streaming and sets the error flag', () => {
    const r = applyToolResult(withTool(), { toolUseId: 't1', content: 'boom', isError: true })
    expect(r.applied).toBe(true)
    expect(r.items[0]).toMatchObject({ output: 'boom', is_error: true, streaming: false })
  })

  it('finds a result nested under a subagent Task', () => {
    const task: ChatItem = { type: 'tool_use', id: 'task1', name: 'Task', input: '', timestamp: 1, subItems: withTool() }
    const r = applyToolResult([task], { toolUseId: 't1', content: 'nested ok' })
    expect(r.applied).toBe(true)
    const sub = (r.items[0] as Extract<ChatItem, { type: 'tool_use' }>).subItems!
    expect(sub[0]).toMatchObject({ output: 'nested ok', streaming: false })
  })

  it('keeps an existing image when the result carries none', () => {
    const items = applyStreamEvent([], start({ type: 'tool_use', id: 't1', name: 'screenshot' }))
    const withImg = applyToolResult(items, { toolUseId: 't1', content: '', imageData: 'AAAA' }).items
    const later = applyToolResult(withImg, { toolUseId: 't1', content: 'done' }).items
    expect(later[0]).toMatchObject({ imageData: 'AAAA', output: 'done' })
  })
})

describe('finalizeStreaming', () => {
  it('clears every streaming flag and returns the same array when nothing was streaming', () => {
    const items = applyStreamEvent(applyStreamEvent([], start({ type: 'text' })), delta({ type: 'text_delta', text: 'hi' }))
    const done = finalizeStreaming(items)
    expect(done[0]).toMatchObject({ streaming: false })
    expect(items[0]).toMatchObject({ streaming: true }) // input not mutated
    expect(finalizeStreaming(done)).toBe(done)
  })
})

describe('sessionMessagesToChatItems', () => {
  const msg = (type: SessionMessage['type'], content: Record<string, unknown>, timestamp = '2026-01-01T00:00:00.000Z'): SessionMessage => ({ type, timestamp, content })

  it('rebuilds user text, assistant text and a tool call with its result', () => {
    const items = sessionMessagesToChatItems([
      msg('user', { message: { content: 'list files' } }),
      msg('assistant', { message: { content: [{ type: 'text', text: 'Sure.' }, { type: 'tool_use', id: 'u1', name: 'mcp__x__Glob', input: { pattern: '*' } }] } }),
      msg('user', { message: { content: [{ type: 'tool_result', tool_use_id: 'u1', content: [{ type: 'text', text: 'a.ts' }] }] } }),
      msg('assistant', { message: { content: [{ type: 'thinking', thinking: 'done' }] } }),
      msg('result', { total_cost_usd: 0.01 }),
    ])
    expect(items.map((i) => i.type)).toEqual(['user', 'text', 'tool_use', 'thinking', 'result'])
    expect(items[0]).toMatchObject({ type: 'user', content: 'list files' })
    expect(items[2]).toMatchObject({ type: 'tool_use', name: 'Glob', input: JSON.stringify({ pattern: '*' }), output: 'a.ts' })
    expect(items[4]).toMatchObject({ type: 'result', cost: 0.01 })
  })

  it('skips system messages and keeps base64 images on user messages', () => {
    const items = sessionMessagesToChatItems([
      msg('system', { subtype: 'init' }),
      msg('user', { message: { content: [{ type: 'text', text: 'look' }, { type: 'image', source: { type: 'base64', data: 'QQ==', media_type: 'image/png' } }] } }),
    ])
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ type: 'user', content: 'look', images: [{ data: 'QQ==', mediaType: 'image/png' }] })
  })

  it('nests subagent output under its Task and folds the Task result in', () => {
    const items = sessionMessagesToChatItems([
      msg('assistant', { message: { content: [{ type: 'tool_use', id: 'task1', name: 'Task', input: { prompt: 'p' } }] } }),
      msg('assistant', { parent_tool_use_id: 'task1', message: { content: [{ type: 'text', text: 'inner' }] } }),
      msg('user', { message: { content: [{ type: 'tool_result', tool_use_id: 'task1', content: 'final answer' }] } }),
    ])
    expect(items).toHaveLength(1)
    const task = items[0] as Extract<ChatItem, { type: 'tool_use' }>
    expect(task).toMatchObject({ name: 'Task', output: 'final answer' })
    expect(task.subItems).toEqual([{ type: 'text', content: 'inner', timestamp: expect.any(Number) }])
  })

  it('closes an unfinished Task as interrupted when a real user message follows', () => {
    const items = sessionMessagesToChatItems([
      msg('assistant', { message: { content: [{ type: 'tool_use', id: 'task1', name: 'Agent', input: {} }] } }),
      msg('user', { message: { content: 'are you still there?' } }),
    ])
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({ type: 'tool_use', output: '(interrupted)' })
    expect(items[1]).toMatchObject({ type: 'user', content: 'are you still there?' })
  })

  it('drops user messages that have neither text nor images', () => {
    expect(sessionMessagesToChatItems([msg('user', { message: { content: [] } })])).toEqual([])
  })
})

describe('toolStatusText', () => {
  it('uses the friendly label for known tools, including after MCP prefix stripping', () => {
    expect(toolStatusText('Read')).toBe('reading file')
    expect(toolStatusText('mcp__dorabot-tools__tasks_add')).toBe('adding task')
  })

  it('falls back to "running <name>" and "working" when unknown or missing', () => {
    expect(toolStatusText('SomethingNew')).toBe('running SomethingNew')
    expect(toolStatusText(undefined)).toBe('working')
  })
})
