import { describe, expect, it, vi } from 'vitest'
import { Store } from './store.js'

const pubkey = (n: number) => `pk-${n}`
const newDevice = (s: Store, n = 1, scopes: Array<'sessions' | 'approvals'> = ['sessions']) =>
  s.createDevice({ name: `Phone ${n}`, platform: 'ios', publicKey: pubkey(n), scopes: scopes as never })

describe('Store: meta', () => {
  it('round-trips JSON values and falls back when the key is missing', () => {
    const s = new Store(':memory:')
    expect(s.getMeta('nope', { a: 1 })).toEqual({ a: 1 })
    s.setMeta('cursor', { 'agent:main': 7 })
    expect(s.getMeta('cursor', {})).toEqual({ 'agent:main': 7 })
    s.setMeta('cursor', 'second')
    expect(s.getMeta('cursor', '')).toBe('second')
    s.close()
  })
})

describe('Store: pins', () => {
  it('pins once, reports change only when the set changes, and keeps the original pinnedAt', () => {
    const s = new Store(':memory:')
    expect(s.setPin('desktop:dm:1', true)).toBe(true)
    expect(s.setPin('desktop:dm:1', true)).toBe(false)
    expect(s.listPins().map((p) => p.id)).toEqual(['desktop:dm:1'])
    expect(s.setPin('desktop:dm:1', false)).toBe(true)
    expect(s.setPin('desktop:dm:1', false)).toBe(false)
    expect(s.listPins()).toEqual([])
    s.close()
  })

  it('prunePins removes only pins outside the keep set', () => {
    const s = new Store(':memory:')
    s.setPin('a', true)
    s.setPin('b', true)
    s.setPin('c', true)
    expect(s.prunePins(new Set(['b']))).toBe(2)
    expect(s.listPins().map((p) => p.id)).toEqual(['b'])
    s.close()
  })
})

describe('Store: always-allow rules', () => {
  it('dedupes identical rules and removes by id', () => {
    const s = new Store(':memory:')
    const a = s.addRule({ kind: 'tool', toolName: 'Read' })
    const again = s.addRule({ kind: 'tool', toolName: 'Read', createdBy: 'other' })
    expect(again.id).toBe(a.id)
    const exact = s.addRule({ kind: 'exact', toolName: 'Bash', command: 'git status' })
    expect(exact.command).toBe('git status')
    expect(s.listRules()).toHaveLength(2)
    expect(s.removeRule(a.id)?.id).toBe(a.id)
    expect(s.removeRule(a.id)).toBeNull()
    expect(s.listRules().map((r) => r.id)).toEqual([exact.id])
    s.close()
  })

  it('treats a tool rule and an exact rule with the same tool name as different', () => {
    const s = new Store(':memory:')
    s.addRule({ kind: 'tool', toolName: 'Bash' })
    s.addRule({ kind: 'exact', toolName: 'Bash', command: 'ls' })
    expect(s.listRules()).toHaveLength(2)
    s.close()
  })
})

describe('Store: pairing codes', () => {
  it('a code is single-use and yields the scopes it was created with', () => {
    const s = new Store(':memory:')
    const { code } = s.createPairing(60_000, ['sessions', 'approvals'])
    expect(code).toMatch(/^[A-HJ-NP-Z2-9]{10}$/)
    expect(s.consumePairing(code)).toEqual(['sessions', 'approvals'])
    expect(s.consumePairing(code)).toBeNull()
    s.close()
  })

  it('rejects unknown and expired codes', () => {
    vi.useFakeTimers()
    try {
      const s = new Store(':memory:')
      expect(s.consumePairing('NOSUCHCODE1')).toBeNull()
      const { code } = s.createPairing(1_000)
      vi.setSystemTime(Date.now() + 2_000)
      expect(s.consumePairing(code)).toBeNull()
      s.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancelOpenPairings only cancels codes that were not used', () => {
    const s = new Store(':memory:')
    const used = s.createPairing(60_000).code
    s.consumePairing(used)
    s.createPairing(60_000)
    s.createPairing(60_000)
    expect(s.cancelOpenPairings()).toBe(2)
    s.close()
  })
})

describe('Store: devices', () => {
  it('creates, reads back, and lists a device with its scopes', () => {
    const s = new Store(':memory:')
    const d = newDevice(s, 1, ['sessions', 'approvals'])
    const got = s.getDevice(d.id)!
    expect(got.name).toBe('Phone 1')
    expect(got.scopes).toEqual(['sessions', 'approvals'])
    expect(got.revoked).toBe(false)
    expect(s.listDevices().map((x) => x.id)).toEqual([d.id])
    expect(s.getDevice('missing')).toBeNull()
    s.close()
  })

  it('re-pairing the same public key replaces the old record', () => {
    const s = new Store(':memory:')
    const first = newDevice(s, 1)
    const second = newDevice(s, 1)
    expect(second.id).not.toBe(first.id)
    expect(s.getDevice(first.id)).toBeNull()
    expect(s.listDevices()).toHaveLength(1)
    s.close()
  })

  it('pending devices can be approved once, and rejected only while pending', () => {
    const s = new Store(':memory:')
    const d = s.createDevice({ name: 'New', platform: 'ios', publicKey: pubkey(9), scopes: ['sessions'], pending: true })
    expect(s.listPending().map((x) => x.id)).toEqual([d.id])
    expect(s.approveDevice(d.id)).toBe(true)
    expect(s.approveDevice(d.id)).toBe(false)
    expect(s.rejectDevice(d.id)).toBe(false) // no longer pending: rejecting must not delete an active device
    expect(s.getDevice(d.id)).not.toBeNull()
    s.close()
  })

  it('expirePending removes only pending devices older than the cutoff', () => {
    const s = new Store(':memory:')
    const old = s.createDevice({ name: 'Old', platform: 'ios', publicKey: pubkey(1), scopes: ['sessions'], pending: true })
    const active = newDevice(s, 2)
    const later = Date.now() + 10_000
    const gone = s.expirePending(5_000, later)
    expect(gone.map((d) => d.id)).toEqual([old.id])
    expect(s.getDevice(active.id)).not.toBeNull()
    s.close()
  })

  it('revoking drops the push token so a revoked phone is never notified', () => {
    const s = new Store(':memory:')
    const d = newDevice(s)
    s.setPushToken(d.id, 'ab'.repeat(32), 'ios', 'production', 'key')
    expect(s.getDevice(d.id)?.pushToken).toBe('ab'.repeat(32))
    s.setRevoked(d.id, true, 'lost')
    const after = s.getDevice(d.id)!
    expect(after.revoked).toBe(true)
    expect(after.revokedReason).toBe('lost')
    expect(after.pushToken).toBeNull()
    expect(after.pushKey).toBeNull()
    s.close()
  })

  it('clearPushTokenIf only clears when the token still matches', () => {
    const s = new Store(':memory:')
    const d = newDevice(s)
    const t1 = 'aa'.repeat(32)
    const t2 = 'bb'.repeat(32)
    s.setPushToken(d.id, t1, 'ios')
    s.setPushToken(d.id, t2, 'ios')
    expect(s.clearPushTokenIf(d.id, t1)).toBe(false)
    expect(s.getDevice(d.id)?.pushToken).toBe(t2)
    expect(s.clearPushTokenIf(d.id, t2)).toBe(true)
    expect(s.getDevice(d.id)?.pushToken).toBeNull()
    s.close()
  })

  it('hides a scope whose time limit has passed even before the sweep runs', () => {
    vi.useFakeTimers()
    try {
      const s = new Store(':memory:')
      const d = newDevice(s, 1, ['sessions', 'approvals'])
      const soon = Date.now() + 1_000
      s.setScopes(d.id, ['sessions', 'approvals'], { approvals: soon })
      expect(s.getDevice(d.id)?.scopes).toEqual(['sessions', 'approvals'])
      vi.setSystemTime(soon + 1)
      expect(s.getDevice(d.id)?.scopes).toEqual(['sessions'])
      const swept = s.expireScopes()
      expect(swept).toHaveLength(1)
      expect(swept[0]!.device.id).toBe(d.id)
      s.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('deleteDevice and renameDevice touch only the named device', () => {
    const s = new Store(':memory:')
    const a = newDevice(s, 1)
    const b = newDevice(s, 2)
    expect(s.renameDevice(a.id, 'Renamed')).toBe(true)
    expect(s.getDevice(a.id)?.name).toBe('Renamed')
    expect(s.deleteDevice(a.id)).toBe(true)
    expect(s.deleteDevice(a.id)).toBe(false)
    expect(s.getDevice(b.id)).not.toBeNull()
    s.close()
  })
})

describe('Store: login tokens', () => {
  it('a login token works once and never after it expires', () => {
    vi.useFakeTimers()
    try {
      const s = new Store(':memory:')
      const t = s.createLoginToken(60_000)
      expect(s.consumeLoginToken(t)).toBe(true)
      expect(s.consumeLoginToken(t)).toBe(false)
      const expired = s.createLoginToken(1_000)
      vi.setSystemTime(Date.now() + 5_000)
      expect(s.consumeLoginToken(expired)).toBe(false)
      expect(s.consumeLoginToken('')).toBe(false)
      expect(s.consumeLoginToken('x'.repeat(201))).toBe(false)
      s.close()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('Store: audit log', () => {
  it('records entries newest first and filters by device', () => {
    const s = new Store(':memory:')
    const a = newDevice(s, 1)
    const b = newDevice(s, 2)
    s.recordAudit({ action: 'rpc', deviceId: a.id, deviceName: 'A', method: 'tool.approve', summary: 'x'.repeat(300) })
    s.recordAudit({ action: 'pair', deviceId: b.id, deviceName: 'B' })
    const all = s.listAudit()
    expect(all).toHaveLength(2)
    expect(s.listAudit({ deviceId: a.id }).map((e) => e.action)).toEqual(['rpc'])
    expect(all.find((e) => e.action === 'rpc')!.summary!.length).toBeLessThanOrEqual(200)
    s.close()
  })
})

describe('Store: session events', () => {
  it('assigns increasing seqs and reports the current max', () => {
    const s = new Store(':memory:')
    expect(s.currentSeq()).toBe(0)
    const a = s.appendEvent('agent.text', 'k1', { n: 1 })
    const b = s.appendEvent('agent.text', 'k2', { n: 2 })
    expect(b).toBeGreaterThan(a)
    expect(s.currentSeq()).toBe(b)
    s.close()
  })

  it('eventsSince is strictly after the cursor, oldest first, and respects the limit', () => {
    const s = new Store(':memory:')
    for (let i = 1; i <= 5; i++) s.appendEvent('agent.text', 'k1', { i })
    const page = s.eventsSince(2, 2)
    expect(page.map((r) => r.seq)).toEqual([3, 4])
    expect(JSON.parse(page[0]!.data)).toEqual({ i: 3 })
    expect(s.eventsSince(s.currentSeq(), 10)).toEqual([])
    s.close()
  })

  it('filters by session key but always includes global (null-key) events', () => {
    const s = new Store(':memory:')
    s.appendEvent('agent.text', 'k1', {})
    s.appendEvent('agent.text', 'k2', {})
    s.appendEvent('session.update', null, {})
    const keys = s.eventsSince(0, 10, ['k1']).map((r) => [r.sessionKey, r.event])
    expect(keys).toEqual([
      ['k1', 'agent.text'],
      [null, 'session.update'],
    ])
    // With no filter, everything comes back.
    expect(s.eventsSince(0, 10)).toHaveLength(3)
    s.close()
  })

  it('pruneEvents drops only events older than the window', () => {
    vi.useFakeTimers()
    try {
      const s = new Store(':memory:')
      s.appendEvent('agent.text', 'k1', {})
      vi.setSystemTime(Date.now() + 10_000)
      s.appendEvent('agent.text', 'k1', {})
      expect(s.pruneEvents(5_000)).toBe(1)
      expect(s.eventsSince(0, 10)).toHaveLength(1)
      s.close()
    } finally {
      vi.useRealTimers()
    }
  })
})
