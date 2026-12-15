import { describe, expect, it } from 'vitest'
import { DeviceConnection } from './connection.js'
import { clampEventLimit } from './bridge.js'

type Row = { seq: number; event: string; sessionKey: string | null; data: string }
const row = (seq: number, event: string, sessionKey: string | null = 'k'): Row => ({ seq, event, sessionKey, data: '{}' })

function make(device: Record<string, unknown>, rows: Row[] = [], fresh?: () => Record<string, unknown> | null) {
  const sent: Array<{ event: string; seq?: number }> = []
  const host = {
    onClosed() {},
    getDevice: () => (fresh ? fresh() : device),
    eventsSince: (after: number) => rows.filter((r) => r.seq > after),
    knownSessionKeys: () => ['k'],
    currentSeq: () => 99,
    snapshotFor: () => null,
    log() {},
  }
  const ws = { on() {}, close() {}, send() {}, bufferedAmount: 0 } as never
  const conn = new DeviceConnection(ws, host as never, 'x') as any
  conn.send = (e: any) => sent.push(e)
  conn.device = { id: 'd', revoked: false, scopeExpiry: {}, ...device }
  conn.authed = true
  conn.subscriptions.add('k')
  return { conn, sent, names: () => sent.map((s) => s.event) }
}

describe('event scope enforcement', () => {
  it('live: approval events need both sessions and approvals', () => {
    const a = make({ scopes: ['sessions'] })
    a.conn.forward('agent.message', {}, 1, 'k')
    a.conn.forward('agent.tool_approval', {}, 2, 'k')
    expect(a.names()).toEqual(['agent.message'])
    const b = make({ scopes: ['sessions', 'approvals'] })
    b.conn.forward('agent.tool_approval', {}, 2, 'k')
    expect(b.names()).toEqual(['agent.tool_approval'])
    const c = make({ scopes: ['approvals'] })
    c.conn.forward('agent.tool_approval', {}, 2, 'k')
    c.conn.forward('agent.message', {}, 3, 'k')
    expect(c.names()).toEqual([])
  })

  it('replay: only what the scopes allow, never approval rows without approvals', async () => {
    const rows = [row(1, 'agent.message'), row(2, 'agent.tool_approval'), row(3, 'agent.tool_approval_resolved'), row(4, 'agent.result')]
    const a = make({ scopes: ['sessions'] }, rows)
    await a.conn.replayFrom(0)
    expect(a.names()).toEqual(['agent.message', 'agent.result'])
    const b = make({ scopes: ['sessions', 'approvals'] }, rows)
    await b.conn.replayFrom(0)
    expect(b.names()).toHaveLength(4)
    const c = make({ scopes: ['chat'] }, rows)
    await c.conn.replayFrom(0)
    expect(c.names()).toEqual([])
  })

  it('a scope whose deadline has passed is not in force, even before the sweep', () => {
    const t = make({ scopes: ['sessions', 'approvals'], scopeExpiry: { approvals: Date.now() - 1 } })
    t.conn.forward('agent.tool_approval', {}, 1, 'k')
    t.conn.forward('agent.message', {}, 2, 'k')
    expect(t.names()).toEqual(['agent.message'])
    const u = make({ scopes: ['sessions'], scopeExpiry: { sessions: Date.now() - 1 } })
    u.conn.forward('agent.message', {}, 1, 'k')
    expect(u.names()).toEqual([])
    expect(u.conn.subscriptions.size).toBe(0)
  })

  it('remote.scopes_changed drops subscriptions once sessions is gone, and is itself still delivered', () => {
    let current: Record<string, unknown> = { id: 'd', revoked: false, scopes: ['sessions', 'approvals'], scopeExpiry: {} }
    const t = make({ scopes: ['sessions', 'approvals'] }, [], () => current)
    t.conn.forward('agent.message', {}, 1, 'k')
    current = { id: 'd', revoked: false, scopes: ['chat'], scopeExpiry: {} }
    t.conn.forward('remote.scopes_changed', { scopes: ['chat'] }, undefined, null)
    expect(t.conn.subscriptions.size).toBe(0)
    t.conn.forward('agent.message', {}, 2, 'k')
    expect(t.names()).toEqual(['agent.message', 'remote.scopes_changed'])
  })
})

describe('remote.events limit', () => {
  it('clamps to an integer in 1..1000 and rejects NaN', () => {
    expect(clampEventLimit(undefined)).toBe(200)
    expect(clampEventLimit(50)).toBe(50)
    expect(clampEventLimit(5000)).toBe(1000)
    expect(clampEventLimit(0)).toBe(1)
    expect(clampEventLimit(-7)).toBe(1)
    expect(clampEventLimit(12.9)).toBe(12)
    expect(clampEventLimit('25')).toBe(25)
    expect(() => clampEventLimit(NaN)).toThrow()
    expect(() => clampEventLimit('abc')).toThrow()
    expect(() => clampEventLimit({})).toThrow()
    expect(() => clampEventLimit(Infinity)).toThrow()
  })
})

describe('live snapshot', () => {
  it('drops pendingApproval for a device without approvals', () => {
    const a = make({ scopes: ['sessions'] })
    a.conn.forward('session.snapshot', { pendingApproval: { requestId: 'r' } }, undefined, 'k')
    expect((a.sent[0] as any).data.pendingApproval).toBeNull()
    const b = make({ scopes: ['sessions', 'approvals'] })
    b.conn.forward('session.snapshot', { pendingApproval: { requestId: 'r' } }, undefined, 'k')
    expect((b.sent[0] as any).data.pendingApproval).toEqual({ requestId: 'r' })
  })
})
