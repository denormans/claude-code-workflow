// Waits shared by item.test.ts's helper processes. Every wait here ends at a deadline.
import { existsSync } from 'node:fs'

const POLL_MS = 20
const RELEASE_DEADLINE_MS = 30_000

export const sleepMs = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** True once `path` exists, false if `deadlineMs` passes first. */
export const waitForFile = (path: string, deadlineMs: number): boolean => {
  const startedAt = Date.now()
  while (!existsSync(path)) {
    if (Date.now() - startedAt >= deadlineMs) return false
    sleepMs(POLL_MS)
  }
  return true
}

/** Holds for `holdMs`, or, when `releasePath` is given, until the test creates it (at most
 * RELEASE_DEADLINE_MS). */
export const holdUntilReleased = (releasePath: string | undefined, holdMs: number): void => {
  if (releasePath === undefined) {
    sleepMs(holdMs)
    return
  }
  waitForFile(releasePath, RELEASE_DEADLINE_MS)
}
