import { rmSync } from 'node:fs'
import { claimLockWithin, releaseLockAt } from '../pr-monitor/lock.ts'
import {
  atomicWrite,
  readClassified,
  sessionGlobalScope,
  storePath,
} from '../workflow-store/store.ts'
// This module and background-wait.ts import each other, but every cross-reference is used inside a
// function, never while a module loads, so evaluation order doesn't matter.
import { teammateTask, toBackgroundTask, type BackgroundTask } from './background-wait.ts'
import { busyInProcessLabels, inProcessActivity } from './in-process-team.ts'
import type { TeammateIdentity } from './lead.ts'
import {
  flagValueArgs,
  invokeDashboardBin,
  lockedInvokeTimeoutMs,
  resolveDashboardBin,
} from './invoke.ts'
import { loadRegistry, registryLeaves } from './registry.ts'

// A lead's teammate turns, its own last stop tasks and its last `finished` outcome, kept in the
// lead's session scope. In-process teammates have no turn starts or ends of their own here: the
// wake mod's team sync saves them (in-process-team.ts), and a running member is mid-turn exactly as
// a pane teammate's open turn is. The engine reports an idle teammate as running, so the lead
// learns which teammates are mid-turn from the teammates' own turn starts and ends instead of from
// its Stop payload.
// A pane teammate whose turn ends while its own Stop payload still lists background work stays on
// the busy list the Stop gate reads until a later turn of its own ends with none, or its process
// exits (FLOW-480), since that work wakes the teammate; the resting lead's card lists the work in
// its wait.
// While a lead at rest has a teammate mid-turn, its own leaves carry no wait and no `finished`
// outcome. The board then derives `working` for the card: with neither, `deriveStatus`
// (ai-review-tool `packages/core/src/board/status.ts`) falls through to the last-activity test, and
// a teammate's heartbeat keeps the lead's leaves active (`runHeartbeat`, lifecycle.ts). With no
// teammate mid-turn, the leaves carry the teammates' background work, then the lead's own, as the
// wait, and the `finished` outcome. The last mid-turn teammate's turn end records both again.

const TEAMMATES_FILE = 'teammate-turns.json'
const STOP_TASKS_FILE = 'stop-tasks.json'
const FINISHED_FILE = 'finished-outcome.json'
const FAILED_FILE = 'failed-outcome.json'
const LOCK_FILE = 'teammate-turns.lock'
// A holder of the lock makes up to three board calls per own leaf, a wait, an outcome and a failed
// outcome recorded again, 5s each (lockedInvokeTimeoutMs, which only tests change), so 45s covers a
// lead with three leaves. A re-record makes one `ps` start-time read (PS_TIMEOUT_MS, 10s,
// process-table.ts) for the snapshot's owner and one for each unfinished recorded run whose process
// is alive. The bound allows 10s for all of them together: 45 + 10 = 55s covers one that hangs to
// its timeout, and more than one hanging can outlast it. hooks/wake.ts sizes its turn-start,
// wait-clear and teammates-sync timeouts from this.
const LOCK_WAIT_MS = 55_000
const LOCK_POLL_MS = 50

interface TeammateTurn {
  label: string
  pid: number
  startedAt: string
  endedAt?: string
  // The background work the teammate's own Stop payload listed when this turn ended; absent when
  // it listed none.
  tasks?: BackgroundTask[]
}

interface StopTasks {
  at: string
  tasks: BackgroundTask[]
}

// The lead's `finished` outcome for the turn that ended at `at`, with the message it carries.
// `recorded` is the state the last save aimed the lead's leaves at: true for the outcome recorded
// on them, false for it kept off while a teammate is mid-turn. `unsettled` is true when an outcome
// write was attempted and the board did not confirm it on every leaf, so a leaf may hold either
// state, and stays true across a replacement saved with no write while a teammate is mid-turn.
// `boardAt` is an instant taken when the record is built, after any outcome write it follows, and
// bounds the next clear.
interface FinishedOutcome {
  at: string
  message?: string
  recorded: boolean
  unsettled?: boolean
  boardAt: string
}

// The lead's `failed` outcome for the turn that ended at `at`, with the message it carries. Its own
// file, so no rewrite of the finished record can replace it. `unsettled` is true until the board
// confirms the outcome on every leaf: an unconfirmed write may or may not have landed, so the
// next re-record writes it again.
interface FailedMarker {
  at: string
  message?: string
  unsettled?: boolean
}

/**
 * A teammate's turn started at `startedAt`: it is mid-turn, and a lead at rest is
 * re-recorded. A start older than the teammate's recorded turn end belongs to a turn that already
 * ended, whatever order the two reached the lock in, so it is dropped.
 */
export const teammateTurnStarted = (
  leadId: string,
  teammateId: string,
  identity: TeammateIdentity,
  startedAt: string
): void =>
  withLeadLock(leadId, () => {
    const turns = liveTurns(readTurns(leadId))
    const endedAt = turns[teammateId]?.endedAt
    if (endedAt !== undefined && startedAt < endedAt) {
      return
    }

    turns[teammateId] = { label: identity.label, pid: identity.pid, startedAt }
    writeTurns(leadId, turns)
    rerecordLead(leadId, turns)
  })

/**
 * A teammate's turn ended. With no `tasks` it leaves the lead's busy list; with background work its
 * own Stop payload still lists (`tasks`), it stays on that list until a later turn of its own ends
 * with none, or its process exits, and a lead at rest lists that work in its wait. Either way a
 * lead at rest is re-recorded. The end instant stays on the entry so a start that arrives later for
 * the same turn is recognised.
 */
export const teammateTurnEnded = (
  leadId: string,
  teammateId: string,
  identity: TeammateIdentity,
  tasks: BackgroundTask[] = []
): void =>
  withLeadLock(leadId, () => {
    const turns = liveTurns(readTurns(leadId))
    const endedAt = new Date().toISOString()
    const entry = turns[teammateId] ?? {
      label: identity.label,
      pid: identity.pid,
      startedAt: endedAt,
    }
    turns[teammateId] = {
      label: entry.label,
      pid: entry.pid,
      startedAt: entry.startedAt,
      endedAt,
      ...(tasks.length > 0 ? { tasks } : {}),
    }
    writeTurns(leadId, turns)
    rerecordLead(leadId, turns)
  })

/**
 * The lead's own Stop (runWait): keeps `tasks` so a teammate's turn change can rebuild the lead's
 * wait, and records them on the lead's own leaves, after the teammates' background work, unless a
 * live teammate is mid-turn, when the wait is cleared instead. The read and the record are one
 * locked step, so no teammate re-record lands between them.
 */
export const leadStopped = (leadId: string, tasks: BackgroundTask[]): void =>
  withLeadLock(leadId, () => {
    const stop: StopTasks = { at: new Date().toISOString(), tasks }
    atomicWrite(storePath(sessionGlobalScope(leadId), STOP_TASKS_FILE), `${JSON.stringify(stop)}\n`)

    const team = teamActivity(leadId, liveTurns(readTurns(leadId)))
    recordLeadWait(leadId, waitAtRest(team, tasks))
  })

/**
 * The lead's turn finished with `message` (runTurnEnd): the outcome is kept so a teammate's turn
 * change can withhold or restore it, and recorded on the lead's own leaves unless a live teammate
 * is mid-turn. A write the board did not confirm on every leaf is saved as unsettled, for the next
 * re-record that writes an outcome; so is a busy lead's record that replaces an unsettled one,
 * since no write has settled the board. The new turn has finished, so an earlier `failed` marker
 * is removed. One locked step, like leadStopped. A lock that cannot be claimed records nothing.
 */
export const leadTurnFinished = (leadId: string, message: string | undefined): void =>
  withLeadLock(leadId, () => {
    const at = new Date().toISOString()
    const isMidTurn = teamActivity(leadId, liveTurns(readTurns(leadId))).isMidTurn
    rmSync(storePath(sessionGlobalScope(leadId), FAILED_FILE), { force: true })
    const wasUnsettled = readFinished(leadId)?.unsettled === true
    const isDelivered = isMidTurn ? !wasUnsettled : recordOwnFinished(leadId, message)

    writeFinished(leadId, finishedAfterWrite(at, message, !isMidTurn, isDelivered))
  })

/**
 * The lead's turn failed with `message` (runTurnEnd): a marker saved as unsettled is written
 * first, and then the failed outcome is recorded on the lead's own leaves (recordFailed). Every
 * outcome write of a teammate re-record reads the marker afterwards (rerecordLead), so the failed
 * outcome is the last write whatever the order. Under the lead lock when it can be claimed, and
 * without it when it cannot: a failed outcome is never dropped. Without the lock the marker is
 * not saved again after the write, so it stays unsettled and the next re-record writes the failed
 * outcome once more, unless a locked recordFailed read the marker before this branch's
 * writeFailed and saves its own after it (recordFailed).
 */
export const leadTurnFailed = (leadId: string, message: string | undefined): void => {
  const isLocked = tryLeadLock(leadId, () => {
    const failed: FailedMarker = { at: new Date().toISOString(), message, unsettled: true }
    writeFailed(leadId, failed)
    recordFailed(leadId, failed)
  })

  if (!isLocked) {
    writeFailed(leadId, { at: new Date().toISOString(), message, unsettled: true })
    recordOwnFailed(leadId, message)
  }
}

/**
 * A turn of this session started: its last stop tasks and its last `finished` or `failed` outcome
 * records no longer describe it. When the stop tasks are removed, the wait on its own leaves is
 * cleared in the same locked step, without a recorded-before bound: every wait on the node came
 * from that Stop or from a teammate re-record built on it, and a re-record that ran after the
 * turn's start would otherwise survive a bounded clear. A re-record that waited on the lock then
 * finds none of them and records nothing. The outcome on the board is cleared by the turn start
 * itself (runTurnStart), so removing the outcome files makes no board call.
 */
export const forgetLeadStopTasks = (leadId: string, startedAt: string): void =>
  withLeadLock(leadId, () => {
    const finished = readFinished(leadId)
    if (finished !== undefined && finished.at < startedAt) {
      rmSync(storePath(sessionGlobalScope(leadId), FINISHED_FILE), { force: true })
    }

    const failed = readFailed(leadId)
    if (failed !== undefined && failed.at < startedAt) {
      rmSync(storePath(sessionGlobalScope(leadId), FAILED_FILE), { force: true })
    }

    const stop = readStopTasks(leadId)
    if (stop === undefined || stop.at >= startedAt) {
      return
    }

    recordLeadWait(leadId, [])
    rmSync(storePath(sessionGlobalScope(leadId), STOP_TASKS_FILE), { force: true })
  })

/**
 * The lead's wait is cleared (runWait with no payload), as one locked step: a Stop recorded before
 * `recordedBefore` (any Stop, whatever its timestamp, when there is none) is removed, so a later
 * teammate turn change does not restore the cleared tasks, and every own leaf is cleared. When a
 * Stop is removed the clear carries no bound, which wipes a teammate re-record written after the
 * bound on top of that Stop. Otherwise each leaf is cleared limited to a wait recorded before
 * `recordedBefore` when one is given. A lock that cannot be claimed changes nothing: the leaves and
 * the Stop stay as they were.
 */
export const clearLeadWait = (leadId: string, recordedBefore?: string): void =>
  withLeadLock(leadId, () => {
    const stop = readStopTasks(leadId)
    if (stop !== undefined && (recordedBefore === undefined || stop.at < recordedBefore)) {
      clearOwnLeaves(leadId)
      rmSync(storePath(sessionGlobalScope(leadId), STOP_TASKS_FILE), { force: true })
      return
    }

    clearOwnLeaves(leadId, recordedBefore)
  })

export type LeadTeamUpdate = 'saved' | 'unchanged' | 'locked'

/**
 * Runs `body` under the lead lock and, when it reports a change, re-records the lead's own leaves
 * as a teammate turn change does. For the in-process team sync, so the team state it saves and the
 * board record built on it are one locked step. A lock that cannot be claimed changes nothing.
 * `saved` when `body` reported a change, `unchanged` when it did not, and `locked` when the lock
 * could not be claimed and `body` never ran. The claim waits at most `waitMs` when it is given, and
 * never longer than the usual wait bound.
 */
export const updateLeadTeam = (
  leadId: string,
  body: () => boolean,
  waitMs?: number
): LeadTeamUpdate => {
  let isChanged = false
  const didRun = tryLeadLock(
    leadId,
    () => {
      isChanged = body()
      if (isChanged) {
        rerecordLead(leadId, liveTurns(readTurns(leadId)))
      }
    },
    waitMs
  )
  if (!didRun) {
    return 'locked'
  }

  return isChanged ? 'saved' : 'unchanged'
}

/**
 * The process ids of this lead's teammates that have a turn recorded in the turn list their own turn
 * starts and ends write. An absent list means no teammate has recorded a turn yet. null when the
 * list exists but cannot be read or is not a turn list: which teammates recorded a turn is then
 * unknown, not none.
 */
export const startedTeammatePids = (leadId: string): Set<number> | null => {
  const read = readClassified(storePath(sessionGlobalScope(leadId), TEAMMATES_FILE))
  if (read.kind === 'absent') {
    return new Set()
  }

  if (read.kind === 'unreadable') {
    return null
  }

  const parsed = parseJson(read.content)
  return isTurns(parsed) ? new Set(Object.values(parsed).map((turn) => turn.pid)) : null
}

/**
 * The labels of this lead's busy teammates: those whose turn is under way (started, not yet ended)
 * and those whose last turn ended with their own background work still listed, each with a process
 * still running. Read without the lock, for a reader that only decides whether the lead
 * has a wait (the Stop gate); every writer replaces the file whole, so a read sees one version or
 * the other. An absent, unreadable or malformed list reads as none: the caller treats a busy
 * teammate as a reason to stop quietly, so an unknown list must not grant one. In-process members
 * count when the snapshot's owner process is alive and the member is running.
 */
export const busyTeammateLabels = (leadId: string): string[] =>
  [
    ...busyTurns(liveTurns(readTurns(leadId))).map((turn) => turn.label),
    ...busyInProcessLabels(leadId),
  ].sort()

// Re-records the lead's own leaves from what this module saved: stop tasks, a `finished` record and
// a `failed` marker, each present only if some turn saved it and nothing removed it since, so any
// can be absent (a turn that saved none, a lock claim that was skipped, a turn start that removed
// them) and then is left alone. Any can also belong to an earlier turn than the lead's current
// one, while that turn start's forget is queued on the lock or was skipped, and the leaves are then
// re-recorded from it. While a teammate is mid-turn the leaves carry no wait, and a `finished`
// outcome is cleared and marked withheld; when none is, the teammates' background work and then the
// stop tasks are recorded and a withheld outcome is recorded again. A `failed` marker
// (leadTurnFailed) means no other outcome is touched, and a marker saved as unsettled is recorded
// again before anything else, busy or not.
// An outcome write the board did not confirm on every leaf may still have landed on some, so the
// record is saved as unsettled. The next re-record that finds no `failed` marker then writes the
// `finished` outcome as whether a teammate is mid-turn calls for, in either direction.
//
// The clear carries `--recorded-before` the record's `boardAt` (ai-review-tool
// `packages/services/src/sessions/turn-outcome.ts`, `clearTurnOutcome`'s `recordedBefore`), so the
// board keeps a `failed` outcome recorded later. After its outcome write this re-reads the marker
// and, if there is one, records `failed` again. leadTurnFailed writes the marker and then records
// `failed`: if the marker came before the re-read, `failed` is written after this write; if the
// re-read came first, this write came before the marker, which came before the failed record.
// Either way `failed` is the last write.
const rerecordLead = (leadId: string, turns: Record<string, TeammateTurn>): void => {
  const marker = readFailed(leadId)
  if (marker?.unsettled === true) {
    recordFailed(leadId, marker)
  }

  const stop = readStopTasks(leadId)
  const finished = readFinished(leadId)
  if (stop === undefined && finished === undefined) {
    return
  }

  const team = teamActivity(leadId, turns)
  if (stop !== undefined) {
    recordLeadWait(leadId, waitAtRest(team, stop.tasks))
  }

  if (finished === undefined || readFailed(leadId) !== undefined) {
    return
  }

  if (finished.unsettled !== true && finished.recorded !== team.isMidTurn) {
    return
  }

  const isDelivered = team.isMidTurn
    ? clearOwnOutcome(leadId, finished.boardAt)
    : recordOwnFinished(leadId, finished.message)
  writeFinished(
    leadId,
    finishedAfterWrite(finished.at, finished.message, !team.isMidTurn, isDelivered)
  )

  const failed = readFailed(leadId)
  if (failed !== undefined) {
    recordFailed(leadId, failed)
  }
}

// Records `tasks` as the wait on the lead's own leaves, or clears it when there are none.
const recordLeadWait = (leadId: string, tasks: BackgroundTask[]): void => {
  if (tasks.length === 0) {
    clearOwnLeaves(leadId)
    return
  }

  waitOnOwnLeaves(leadId, ['--tasks', JSON.stringify(tasks)])
}

// Clears the wait on the lead's own leaves, limited to a wait recorded before `recordedBefore` when
// one is given.
const clearOwnLeaves = (leadId: string, recordedBefore?: string): void =>
  waitOnOwnLeaves(
    leadId,
    recordedBefore === undefined ? ['--clear'] : ['--clear', '--recorded-before', recordedBefore]
  )

const waitOnOwnLeaves = (leadId: string, flags: string[]): void => {
  onOwnLeaves(leadId, (leaf) => ['session', 'wait', '--id', leaf, ...flags])
}

const recordOwnFinished = (leadId: string, message: string | undefined): boolean =>
  recordOwnOutcome(leadId, 'finished', message)

const recordOwnFailed = (leadId: string, message: string | undefined): boolean =>
  recordOwnOutcome(leadId, 'failed', message)

// Records the lead's `failed` outcome and saves `failed` as the marker again, settled only when
// every leaf confirmed the write. The save is skipped when the marker on disk no longer has
// `failed`'s `at` when it is read after the write: a turn start removed it, or a later failure
// replaced it. Runs under the lead lock only, so a turn start's removal cannot land between that
// read and the save. A failure written without the lock (leadTurnFailed's fallback) that lands
// between the read and the save is overwritten: this marker is saved again, settled when delivered,
// and the newer marker's message and `unsettled` are lost. That window opens only when the lead's
// turn end could not claim the lock within its wait, and its write lands between two local file
// operations. The board then keeps the outcome `failed`, possibly with the older message, and the
// newer write is not retried if it went unconfirmed.
const recordFailed = (leadId: string, failed: FailedMarker): void => {
  const isDelivered = recordOwnFailed(leadId, failed.message)
  if (readFailed(leadId)?.at !== failed.at) {
    return
  }

  writeFailed(leadId, {
    at: failed.at,
    message: failed.message,
    ...(isDelivered ? {} : { unsettled: true }),
  })
}

const recordOwnOutcome = (
  leadId: string,
  outcome: 'finished' | 'failed',
  message: string | undefined
): boolean =>
  onOwnLeaves(leadId, (leaf) => [
    'session',
    'turn',
    '--id',
    leaf,
    '--outcome',
    outcome,
    ...(message === undefined ? [] : flagValueArgs('--message', message)),
  ])

const clearOwnOutcome = (leadId: string, recordedBefore: string): boolean =>
  onOwnLeaves(leadId, (leaf) => [
    'session',
    'turn',
    '--id',
    leaf,
    '--clear',
    '--recorded-before',
    recordedBefore,
  ])

// Whether every one of the lead's own leaves confirmed the write: false when there is no dashboard
// binary, when the lead has no leaf yet, or when any leaf's call failed or timed out. A call that
// failed may still have reached the board, so false means unknown, not untaken. A failed leaf does
// not stop the rest from being tried.
const onOwnLeaves = (leadId: string, args: (leaf: string) => string[]): boolean => {
  const bin = resolveDashboardBin()
  if (bin === null) {
    return false
  }

  const leaves = registryLeaves(loadRegistry(leadId))
  let isDelivered = leaves.length > 0
  for (const leaf of leaves) {
    if (
      invokeDashboardBin(bin, args(leaf.internalId), {
        quiet: true,
        timeoutMs: lockedInvokeTimeoutMs(),
      }) === null
    ) {
      isDelivered = false
    }
  }

  return isDelivered
}

// A turn under way, or one that ended while the teammate's own background work was still running.
const busyTurns = (turns: Record<string, TeammateTurn>): TeammateTurn[] =>
  Object.values(turns).filter(
    (turn) => turn.endedAt === undefined || (turn.tasks !== undefined && turn.tasks.length > 0)
  )

// The work a lead at rest is waiting on: none while a teammate is mid-turn, since the card then
// shows the teammate working; otherwise the teammates' background work and then the lead's own.
const waitAtRest = (team: TeamActivity, ownTasks: BackgroundTask[]): BackgroundTask[] =>
  team.isMidTurn ? [] : [...team.tasks, ...ownTasks]

interface TeamActivity {
  isMidTurn: boolean
  tasks: BackgroundTask[]
}

// Whether any teammate's turn is under way, and the background work the teammates have: what a pane
// teammate's own Stop payload listed, and an in-process teammate's recorded runs in progress.
const teamActivity = (leadId: string, turns: Record<string, TeammateTurn>): TeamActivity => {
  const paneTurns = Object.values(turns)
  const inProcess = inProcessActivity(leadId)

  return {
    isMidTurn: inProcess.isMidTurn || paneTurns.some((turn) => turn.endedAt === undefined),
    tasks: [
      ...paneTurns.flatMap((turn) =>
        (turn.tasks ?? []).map((task) => teammateTask(turn.label, task))
      ),
      ...inProcess.runs.map((run) =>
        teammateTask(run.name, toBackgroundTask('shell', run.title ?? run.label, run.label))
      ),
    ],
  }
}

// An entry whose teammate process has exited is dropped: the fact is read now, never scheduled. A
// teammate interrupted mid-turn fires no Stop, so it stays on its lead's node until its next turn
// ends; no event corrects it sooner and no timer is added.
const liveTurns = (turns: Record<string, TeammateTurn>): Record<string, TeammateTurn> =>
  Object.fromEntries(Object.entries(turns).filter(([, turn]) => isAlive(turn.pid)))

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

const readTurns = (leadId: string): Record<string, TeammateTurn> => {
  const read = readClassified(storePath(sessionGlobalScope(leadId), TEAMMATES_FILE))
  if (read.kind !== 'content') {
    return {}
  }

  const parsed = parseJson(read.content)
  return isTurns(parsed) ? parsed : {}
}

const writeTurns = (leadId: string, turns: Record<string, TeammateTurn>): void =>
  atomicWrite(storePath(sessionGlobalScope(leadId), TEAMMATES_FILE), `${JSON.stringify(turns)}\n`)

const readStopTasks = (leadId: string): StopTasks | undefined => {
  const read = readClassified(storePath(sessionGlobalScope(leadId), STOP_TASKS_FILE))
  if (read.kind !== 'content') {
    return undefined
  }

  const parsed = parseJson(read.content)
  return isStopTasks(parsed) ? parsed : undefined
}

const readFinished = (leadId: string): FinishedOutcome | undefined => {
  const read = readClassified(storePath(sessionGlobalScope(leadId), FINISHED_FILE))
  if (read.kind !== 'content') {
    return undefined
  }

  const parsed = parseJson(read.content)
  return isFinished(parsed) ? parsed : undefined
}

const writeFinished = (leadId: string, finished: FinishedOutcome): void =>
  atomicWrite(storePath(sessionGlobalScope(leadId), FINISHED_FILE), `${JSON.stringify(finished)}\n`)

// The finished record saved after an outcome write aimed at `recorded`, unsettled unless the board
// confirmed that write on every leaf.
const finishedAfterWrite = (
  at: string,
  message: string | undefined,
  recorded: boolean,
  isDelivered: boolean
): FinishedOutcome => ({
  at,
  message,
  recorded,
  ...(isDelivered ? {} : { unsettled: true }),
  boardAt: new Date().toISOString(),
})

const readFailed = (leadId: string): FailedMarker | undefined => {
  const read = readClassified(storePath(sessionGlobalScope(leadId), FAILED_FILE))
  if (read.kind !== 'content') {
    return undefined
  }

  const parsed = parseJson(read.content)
  return isFailed(parsed) ? parsed : undefined
}

const writeFailed = (leadId: string, failed: FailedMarker): void =>
  atomicWrite(storePath(sessionGlobalScope(leadId), FAILED_FILE), `${JSON.stringify(failed)}\n`)

// Text that is not JSON reads like JSON of the wrong shape: the caller's shape check refuses it.
const parseJson = (content: string): unknown => {
  try {
    return JSON.parse(content)
  } catch {
    return undefined
  }
}

// DASHBOARD_TEAMMATE_TURNS_LOCK_WAIT_MS overrides the 55 s wait bound; a test sets it to reach the
// timeout without waiting it out.
const lockWaitMs = (): number => {
  const override = Number(process.env.DASHBOARD_TEAMMATE_TURNS_LOCK_WAIT_MS)
  return Number.isFinite(override) && override > 0 ? override : LOCK_WAIT_MS
}

// A lock it cannot claim in time means another writer is stuck; the change is dropped rather than
// written unlocked.
const withLeadLock = (leadId: string, body: () => void): void => {
  tryLeadLock(leadId, body)
}

// Runs `body` under the lead lock and returns whether it ran. The claim waits at most `waitMs`, and
// never longer than lockWaitMs().
const tryLeadLock = (leadId: string, body: () => void, waitMs?: number): boolean => {
  const lockPath = storePath(sessionGlobalScope(leadId), LOCK_FILE)
  const wait = waitMs === undefined ? lockWaitMs() : Math.min(waitMs, lockWaitMs())
  if (!claimLockWithin(lockPath, 'teammate turns', wait, LOCK_POLL_MS)) {
    process.stderr.write('dashboard: teammate turns are locked by another writer; skipped\n')
    return false
  }

  try {
    body()
  } finally {
    releaseLockAt(lockPath)
  }

  return true
}

const isTurns = (value: unknown): value is Record<string, TeammateTurn> =>
  isObject(value) &&
  Object.values(value).every(
    (turn) =>
      isObject(turn) &&
      typeof turn.label === 'string' &&
      typeof turn.pid === 'number' &&
      typeof turn.startedAt === 'string' &&
      (turn.endedAt === undefined || typeof turn.endedAt === 'string') &&
      (turn.tasks === undefined || Array.isArray(turn.tasks))
  )

const isStopTasks = (value: unknown): value is StopTasks =>
  isObject(value) && typeof value.at === 'string' && Array.isArray(value.tasks)

const isFinished = (value: unknown): value is FinishedOutcome =>
  isObject(value) &&
  typeof value.at === 'string' &&
  typeof value.recorded === 'boolean' &&
  typeof value.boardAt === 'string' &&
  (value.unsettled === undefined || typeof value.unsettled === 'boolean') &&
  (value.message === undefined || typeof value.message === 'string')

const isFailed = (value: unknown): value is FailedMarker =>
  isObject(value) &&
  typeof value.at === 'string' &&
  (value.unsettled === undefined || typeof value.unsettled === 'boolean') &&
  (value.message === undefined || typeof value.message === 'string')

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
