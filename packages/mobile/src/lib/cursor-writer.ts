/**
 * Persists the per-Mac event cursor without one storage write per event.
 *
 * The highest seq seen is kept in memory and written at most once per `intervalMs`.
 * `flush()` writes at once (going to the background). The value never goes backwards,
 * so an out-of-order or replayed event cannot lower the stored resume point.
 */
export interface CursorWriterOptions {
  write: (hostId: string, seq: number) => unknown
  intervalMs?: number
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (timer: unknown) => void
}

export interface CursorWriter {
  note(hostId: string, seq: number): void
  flush(): void
  /** Drop everything held for a host (unpair or re-pair): nothing may be written for it afterwards, and its high-water mark resets. */
  forget(hostId: string): void
}

export function createCursorWriter(opts: CursorWriterOptions): CursorWriter {
  const interval = opts.intervalMs ?? 1000
  const now = opts.now ?? Date.now
  const setT = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearT = opts.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>))
  const latest = new Map<string, number>()
  const written = new Map<string, number>()
  let timer: unknown = null
  let lastWrite = Number.NEGATIVE_INFINITY

  const writeDirty = (): void => {
    for (const [hostId, seq] of latest) {
      if (written.get(hostId) === seq) continue
      written.set(hostId, seq)
      opts.write(hostId, seq)
    }
    lastWrite = now()
  }

  return {
    note(hostId, seq) {
      if (!Number.isFinite(seq)) return
      if (seq > (latest.get(hostId) ?? Number.NEGATIVE_INFINITY)) latest.set(hostId, seq)
      if (timer !== null) return
      const wait = Math.max(0, lastWrite + interval - now())
      timer = setT(() => {
        timer = null
        writeDirty()
      }, wait)
    },
    flush() {
      if (timer !== null) clearT(timer)
      timer = null
      writeDirty()
    },
    forget(hostId) {
      latest.delete(hostId)
      written.delete(hostId)
    },
  }
}
