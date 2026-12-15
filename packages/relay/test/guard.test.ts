import { describe, expect, it, vi, beforeEach } from 'vitest'
import { GUARD_LIMITS, guardRoomRequest, resetGuard } from '../src/guard.js'

const ID = 'AAAAAAAAAAAAAAAAAAAAAA'
const req = (h: Record<string, string> = {}, method = 'GET') => new Request(`https://relay.test/d/${ID}`, { method, headers: h })
const ws = (h: Record<string, string> = {}) => req({ Upgrade: 'websocket', ...h })

beforeEach(() => resetGuard())

describe('worker guard (before a Room exists)', () => {
  it('lets a normal websocket upgrade through', () => {
    expect(guardRoomRequest(ws({ 'CF-Connecting-IP': '1.1.1.1' }), ID)).toBeNull()
  })
  it('refuses non-websocket and non-GET requests without reaching the Room', async () => {
    expect((await guardRoomRequest(req(), ID))?.status).toBe(426)
    expect(guardRoomRequest(req({ Upgrade: 'websocket' }, 'POST'), ID)?.status).toBe(405)
  })
  it('rejects a malformed token offered in Sec-WebSocket-Protocol', () => {
    expect(guardRoomRequest(ws({ 'Sec-WebSocket-Protocol': 'dorabot.tok.short' }), ID)?.status).toBe(400)
    expect(guardRoomRequest(ws({ 'Sec-WebSocket-Protocol': 'dorabot.tok.' + 'a'.repeat(32) }), ID)).toBeNull()
  })
  it('limits how many distinct rooms one IP can open per window, but not reconnects to the same room', () => {
    const now = 1_000_000
    for (let i = 0; i < GUARD_LIMITS.distinctRoomsPerWindow; i++) expect(guardRoomRequest(ws({ 'CF-Connecting-IP': '9.9.9.9' }), `room${String(i).padStart(18, '0')}`.slice(0, 22), now)).toBeNull()
    expect(guardRoomRequest(ws({ 'CF-Connecting-IP': '9.9.9.9' }), 'ZZZZZZZZZZZZZZZZZZZZZZ', now)?.status).toBe(429)
    // An already-open room is still reachable, another IP is unaffected, and the window expires.
    expect(guardRoomRequest(ws({ 'CF-Connecting-IP': '9.9.9.9' }), `room${'0'.padStart(18, '0')}`.slice(0, 22), now)).toBeNull()
    expect(guardRoomRequest(ws({ 'CF-Connecting-IP': '8.8.8.8' }), 'ZZZZZZZZZZZZZZZZZZZZZZ', now)).toBeNull()
    expect(guardRoomRequest(ws({ 'CF-Connecting-IP': '9.9.9.9' }), 'ZZZZZZZZZZZZZZZZZZZZZZ', now + GUARD_LIMITS.windowMs + 1)).toBeNull()
  })
})

// The Room is a Durable Object; stand in for the runtime so its push state can be exercised directly.
vi.mock('cloudflare:workers', () => ({
  DurableObject: class {
    ctx: unknown
    env: unknown
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx
      this.env = env
    }
  },
}))

vi.stubGlobal('WebSocketRequestResponsePair', class {})

function fakeStorage() {
  const m = new Map<string, unknown>()
  return {
    get: async (k: string) => m.get(k),
    put: async (k: string, v: unknown) => void m.set(k, v),
    delete: async (k: string | string[]) => {
      for (const x of Array.isArray(k) ? k : [k]) m.delete(x)
      return true
    },
    list: async (o: { prefix?: string; limit?: number }) => new Map([...m].filter(([k]) => k.startsWith(o.prefix ?? '')).slice(0, o.limit)),
  }
}

describe('Room push state survives hibernation', () => {
  async function room(storage: ReturnType<typeof fakeStorage>) {
    const { Room } = await import('../src/room.js')
    const ctx = { storage, blockConcurrencyWhile: async (f: () => Promise<void>) => f(), setWebSocketAutoResponse() {}, getWebSockets: () => [] }
    return new Room(ctx as never, {} as never) as any
  }

  it('refuses a replayed key after the object is recreated, and expires old keys', async () => {
    const storage = fakeStorage()
    const a = await room(storage)
    expect(await a.pushDedupe('k1', false)).toBe(204)
    expect(await a.pushDedupe('k1', false)).toBe(409)
    const b = await room(storage) // hibernation: fresh instance, same storage
    expect(await b.pushDedupe('k1', false)).toBe(409)
    expect(await b.pushDedupe('k2', false)).toBe(204)
    expect(await b.pushDedupe('k1', true)).toBe(204) // forget after a failed send
    expect(await b.pushDedupe('k1', false)).toBe(204)
    // expiry cleanup
    await storage.put('pd:old', Date.now() - 1)
    expect(await b.pushDedupe('k3', false)).toBe(204)
    expect(await storage.get('pd:old')).toBeUndefined()
    expect(await b.pushDedupe('old', false)).toBe(204)
  })

  it('keeps the push rate window across recreation', async () => {
    const storage = fakeStorage()
    const a = await room(storage)
    for (let i = 0; i < 60; i++) expect(await a.pushAllow()).toBe(true)
    expect(await a.pushAllow()).toBe(false)
    const b = await room(storage)
    expect(await b.pushAllow()).toBe(false)
  })
})
