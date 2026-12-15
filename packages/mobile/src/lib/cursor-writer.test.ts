import { describe, expect, it } from 'vitest'
import { createCursorWriter } from './cursor-writer.js'

/** Fake clock + timers so the throttle can be driven deterministically. */
function setup() {
  let t = 0
  let next = 1
  const timers = new Map<number, { at: number; fn: () => void }>()
  const writes: Array<[string, number]> = []
  const w = createCursorWriter({
    write: (h, s) => writes.push([h, s]),
    now: () => t,
    setTimer: (fn, ms) => {
      const id = next++
      timers.set(id, { at: t + ms, fn })
      return id
    },
    clearTimer: (id) => timers.delete(id as number),
  })
  /** Advance the clock, firing any timers that come due. */
  const advance = (ms: number) => {
    t += ms
    for (const [id, tm] of [...timers]) {
      if (tm.at <= t) {
        timers.delete(id)
        tm.fn()
      }
    }
  }
  return { w, writes, advance, pending: () => timers.size }
}

describe('createCursorWriter', () => {
  it('does not write on every event: a burst collapses into one write per second', () => {
    const s = setup()
    for (let seq = 1; seq <= 500; seq++) s.w.note('mac', seq)
    expect(s.writes).toEqual([])
    s.advance(1000)
    expect(s.writes).toEqual([['mac', 500]])
  })

  it('writes at most once per interval across a long stream', () => {
    const s = setup()
    for (let i = 0; i < 10; i++) {
      s.w.note('mac', i + 1)
      s.advance(250)
    }
    // 2.5s of events at one event per 250ms: about one write a second, never one per event.
    expect(s.writes.length).toBeLessThanOrEqual(4)
    s.advance(1000)
    expect(s.writes.at(-1)).toEqual(['mac', 10])
  })

  it('never goes backwards', () => {
    const s = setup()
    s.w.note('mac', 40)
    s.w.note('mac', 12)
    s.advance(1000)
    s.w.note('mac', 30)
    s.w.flush()
    expect(s.writes.at(-1)).toEqual(['mac', 40])
  })

  it('flush writes immediately and cancels the pending timer', () => {
    const s = setup()
    s.w.note('mac', 7)
    expect(s.pending()).toBe(1)
    s.w.flush()
    expect(s.writes).toEqual([['mac', 7]])
    expect(s.pending()).toBe(0)
    s.advance(5000)
    expect(s.writes).toHaveLength(1)
  })

  it('skips the write when the value has not changed since the last one', () => {
    const s = setup()
    s.w.note('mac', 3)
    s.advance(1000)
    s.w.flush()
    expect(s.writes).toEqual([['mac', 3]])
  })

  it('keeps hosts separate and ignores non-finite seqs', () => {
    const s = setup()
    s.w.note('a', 5)
    s.w.note('b', 9)
    s.w.note('a', Number.NaN)
    s.w.flush()
    expect(s.writes).toEqual(expect.arrayContaining([['a', 5], ['b', 9]]))
    expect(s.writes).toHaveLength(2)
  })

  it('forget drops pending writes and resets the high-water mark for that host', () => {
    const { w, writes, advance } = setup()
    w.note('h', 500)
    w.forget('h')
    advance(5000)
    expect(writes).toEqual([])
    w.note('h', 3)
    advance(5000)
    expect(writes).toEqual([['h', 3]])
  })
})
