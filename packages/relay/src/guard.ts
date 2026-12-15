/**
 * Worker-level guard that runs BEFORE a Room Durable Object is addressed.
 *
 * Every distinct 22-char id names a separate Durable Object, so without this anyone could create
 * unlimited rooms by walking ids on /h or /d. The relay has no way to authenticate a connection
 * before the Room exists: a host proves itself by answering a challenge the Room issues, and a
 * device's token is checked against state the Room holds. So the guard is deliberately cheap and
 * content-blind (it only looks at method, headers and the id, never at frames):
 *
 *  1. /h and /d must be a GET WebSocket upgrade. Anything else used to reach the Room and be
 *     answered 426 there, which still instantiated it.
 *  2. A device token offered in Sec-WebSocket-Protocol must be well formed.
 *  3. Per client IP, only a few DISTINCT room ids may be opened per window. A real phone or
 *     bridge talks to one room; an id scanner trips this almost immediately.
 *
 * No Cloudflare rate-limiting binding is configured in wrangler.toml, so (3) is per Worker isolate,
 * in memory: best effort, not a global limit. If a `ratelimit` binding is added later, call it from
 * here as well (see `Env.ROOM_CREATE_LIMITER`).
 */
import { RELAY_TOKEN_PROTOCOL_PREFIX, RELAY_TOKEN_RE } from '@dorabot-remote/protocol'

export const GUARD_LIMITS = {
  /** Distinct room ids one IP may open per window, per isolate. */
  distinctRoomsPerWindow: 30,
  windowMs: 60_000,
  /** Cap on tracked IPs so the map cannot grow without bound. */
  maxTrackedIps: 5000,
}

const seen = new Map<string, Map<string, number>>()

/** Test seam. */
export function resetGuard(): void {
  seen.clear()
}

function roomBudgetOk(ip: string, relayId: string, now: number, max: number): boolean {
  if (seen.size > GUARD_LIMITS.maxTrackedIps) seen.clear()
  const rooms = seen.get(ip) ?? new Map<string, number>()
  for (const [id, at] of rooms) if (now - at >= GUARD_LIMITS.windowMs) rooms.delete(id)
  if (!rooms.has(relayId) && rooms.size >= max) {
    seen.set(ip, rooms)
    return false
  }
  rooms.set(relayId, now)
  seen.set(ip, rooms)
  return true
}

/** A Response to send instead of touching the Room, or null to let the request through. */
export function guardRoomRequest(request: Request, relayId: string, now = Date.now(), maxRooms = GUARD_LIMITS.distinctRoomsPerWindow): Response | null {
  if (request.method !== 'GET') return new Response('method not allowed', { status: 405 })
  if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return new Response('expected websocket', { status: 426 })
  const offered = (request.headers.get('Sec-WebSocket-Protocol') ?? '').split(',').map((p) => p.trim())
  const tok = offered.find((p) => p.startsWith(RELAY_TOKEN_PROTOCOL_PREFIX))
  if (tok && !RELAY_TOKEN_RE.test(tok.slice(RELAY_TOKEN_PROTOCOL_PREFIX.length))) return new Response('bad request', { status: 400 })
  // Without CF-Connecting-IP (local dev) there is no client to count.
  const ip = request.headers.get('CF-Connecting-IP')
  if (ip && !roomBudgetOk(ip, relayId, now, maxRooms)) return new Response('rate limited', { status: 429 })
  return null
}
