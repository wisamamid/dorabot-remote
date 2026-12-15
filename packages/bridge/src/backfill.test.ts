import { PROTOCOL_VERSION, SecureChannel, deriveSessionKeys, fromB64, generateIdentity, sodiumReady, toB64 } from '@dorabot-remote/protocol'
import type { Scope } from '@dorabot-remote/protocol'
import { describe, expect, it } from 'vitest'
import { DeviceConnection, type ConnectionHost } from './connection.js'
import type { DeviceRecord, StoredEvent } from './store.js'

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** A paired phone talking to a DeviceConnection whose event log is a fake of `rows`. */
async function connectWithLog(rows: StoredEvent[]) {
  const s = await sodiumReady()
  const hostId = generateIdentity(s)
  const devId = generateIdentity(s)
  const record = { id: 'dev1', name: 'Phone', platform: 'ios', publicKey: toB64(s, devId.publicKey), scopes: ['sessions'] as Scope[], createdAt: 0, lastSeenAt: null, revoked: false } as DeviceRecord
  const eventsSince = (afterSeq: number, limit: number, keys?: string[]) =>
    rows.filter((r) => r.seq > afterSeq && (!keys || keys.includes(r.sessionKey ?? ''))).slice(0, limit)
  const queries: Array<[number, number]> = []
  const host = {
    sodium: s, hostIdentity: hostId, hostSummary: { id: 'h', name: 'Mac' } as never,
    getDevice: () => record, touchDevice() {}, deviceSummary: () => ({}) as never,
    currentSeq: () => 0,
    eventsSince: (a: number, l: number, k?: string[]) => {
      queries.push([a, l])
      return eventsSince(a, l, k)
    },
    snapshotFor: () => null, knownSessionKeys: () => [],
    gatewayConnected: () => true,
    callGateway: async () => ({ ok: true }),
    handleBridgeMethod: async () => ({}), log() {}, onClosed() {},
    protectedPaths: () => [] as string[], allowedRoots: () => [] as string[], hostSummaryFor: () => ({ id: 'h', name: 'Mac' }) as never,
  } as unknown as ConnectionHost
  const handlers: Record<string, (...a: never[]) => void> = {}
  const sent: Array<string | Buffer> = []
  const ws = { on: (ev: string, fn: (...a: never[]) => void) => { handlers[ev] = fn }, send: (d: string | Buffer) => { sent.push(d) }, close() {}, bufferedAmount: 0 }
  new DeviceConnection(ws as never, host, '127.0.0.1')
  const text = (o: unknown) => (handlers.message as (b: Buffer, bin: boolean) => void)(Buffer.from(JSON.stringify(o)), false)
  const bin = (b: Uint8Array) => (handlers.message as (b: Buffer, bin: boolean) => void)(Buffer.from(b), true)
  const devEph = generateIdentity(s)
  text({ t: 'hello', v: PROTOCOL_VERSION, deviceId: 'dev1', ephPk: toB64(s, devEph.publicKey) })
  await wait(20)
  const ack = JSON.parse(String(sent[0])) as { ephPk: string }
  const hostHdr = JSON.parse(String(sent[1])) as { hdr: string }
  const ch = SecureChannel.create(s, deriveSessionKeys(s, 'device', { myEphemeral: devEph, theirEphemeralPk: fromB64(s, ack.ephPk), myStatic: devId, theirStaticPk: hostId.publicKey }), { acceptCompressed: true })
  ch.startReceive(fromB64(s, hostHdr.hdr))
  text({ t: 'hdr', hdr: toB64(s, ch.startSend()) })
  await wait(10)
  bin(ch.seal({ t: 'auth', lastSeq: 0 }))
  await wait(30)
  // sent[0..1] are the plaintext handshake; everything after is sealed and must be opened in order.
  let cursor = 2
  /** Send a subscribe, then decode every frame the bridge sent back since the last call. */
  const subscribe = async (sessionKeys: string[]) => {
    bin(ch.seal({ t: 'rpc', id: 9, method: 'sessions.subscribe', params: { sessionKeys } }))
    await wait(60)
    const out: Array<{ t: string; event?: string; seq?: number; sessionKey?: string }> = []
    while (cursor < sent.length) out.push(ch.open(new Uint8Array(sent[cursor++] as Buffer)))
    return out
  }
  return { subscribe, queries }
}

const row = (seq: number, sessionKey: string): StoredEvent => ({ seq, event: 'agent.text', sessionKey, data: JSON.stringify({ n: seq }), createdAt: seq })

describe('subscribe backfill', () => {
  it('pages past the 1000-row query cap so a long session is backfilled whole', async () => {
    const rows = Array.from({ length: 2500 }, (_, i) => row(i + 1, 'k1'))
    const c = await connectWithLog(rows)
    const frames = await c.subscribe(['k1'])
    const events = frames.filter((f) => f.t === 'event')
    expect(events).toHaveLength(2500)
    expect(events.at(-1)?.seq).toBe(2500)
    expect(c.queries.map(([after]) => after)).toEqual([0, 1000, 2000])
  })

  it('stops after a short page and only delivers rows for the subscribed session', async () => {
    const rows = [row(1, 'k1'), row(2, 'other'), row(3, 'k1')]
    const c = await connectWithLog(rows)
    const frames = await c.subscribe(['k1'])
    const seqs = frames.filter((f) => f.t === 'event').map((f) => f.seq)
    expect(seqs).toEqual([1, 3])
    expect(c.queries).toHaveLength(1)
  })
})
