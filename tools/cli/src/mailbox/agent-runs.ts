import { randomUUID } from 'node:crypto'
// agent-runs.ts and in-process-team.ts import each other, but every cross-reference is used inside
// a function, never while a module loads, so evaluation order doesn't matter.
import { isOwnerAlive } from '../dashboard/in-process-team.ts'
import { updateLeadTeam } from '../dashboard/teammate-turns.ts'
import { readProcessStart } from '../process-table.ts'
import { findRunTitle } from './run-titles.ts'
import {
  atomicWrite,
  readClassified,
  sessionGlobalScope,
  storePath,
} from '../workflow-store/store.ts'

// An in-process teammate shares its lead's Claude process, and a background command it starts
// finishing does not wake it (FLOW-482 design, Premises). `agent-run` and `test-lock --agent`
// record each such run here, and the wake mod tells the teammate when the run has finished or was
// lost. A test run in progress keeps its teammate on the busy list the Stop gate reads; a command
// run does not, since a dev server would hold its teammate busy for as long as it lives. Either
// kind is work a lead at rest is recorded as waiting on (dashboard/teammate-turns.ts). One file per
// lead session, written whole under the lead lock.

const RUNS_FILE = 'agent-runs.json'
// How long a write waits for the lead lock. test-lock records a start before it takes the machine
// lock and a finish after it has released it, so neither holds up other sessions' tests and both
// can wait for a team sync. A mark comes from the wake mod, which kills the call at its own
// AGENT_RUNS_TIMEOUT_MS (15 s, hooks/wake.ts), so it waits well inside that.
const WRITE_WAIT_MS = 30_000
const MARK_WAIT_MS = 5_000
const LABEL_MAX = 400
const AGENT_ID = /^[A-Za-z0-9_-]+$/

export interface AgentRun {
  runId: string
  agentId: string
  label: string
  // What `findRunTitle` found for the run when it started, absent when it found nothing.
  title?: string
  // test-lock's own process, by pid and start time, so a reused pid is never mistaken for it.
  process: { pid: number; startedAt: number }
  // A run with no kind is a test run.
  kind?: RunKind
  exitCode?: number
  notifiedAt?: string
}

export type RunState = 'running' | 'finished' | 'lost'

export type RunKind = 'test' | 'command'

export type AgentRunFlags = {
  session: string
  agent?: string
  label?: string
  kind?: string
  pid?: number
  run?: string
  exit?: number
}

/**
 * Records a new run for `agentId` and returns its id. `title` is what the lead's wait shows in place
 * of the command, left out when `findRunTitle` found none. Throws when the start time can't be read
 * or the lock can't be claimed.
 */
export const startAgentRun = (
  leadId: string,
  agentId: string,
  label: string,
  pid: number,
  kind: RunKind = 'test',
  title?: string
): string => {
  const startedAt = readProcessStart(pid)
  if (startedAt === null) {
    throw new Error(`could not read the start time of process ${pid}`)
  }

  const run: AgentRun = {
    runId: randomUUID(),
    agentId,
    label: label.length > LABEL_MAX ? `${label.slice(0, LABEL_MAX)}...` : label,
    title,
    process: { pid, startedAt },
    kind,
  }
  writeLocked(leadId, (runs) => [...runs, run], WRITE_WAIT_MS)
  return run.runId
}

/** Records the run's exit code. A run that is absent, or that already has one, is left as it is. */
export const finishAgentRun = (leadId: string, runId: string, exitCode: number): void =>
  writeLocked(
    leadId,
    (runs) =>
      runs.map((run) =>
        run.runId === runId && run.exitCode === undefined ? { ...run, exitCode } : run
      ),
    WRITE_WAIT_MS
  )

/**
 * Marks the run as told. Only a run that is finished or lost now, as read under the lock, and that
 * has no notifiedAt yet is marked; anything else is left alone, so a stale caller can't mark a
 * running run as told. Returns whether it marked the run.
 */
export const markAgentRunNotified = (leadId: string, runId: string, now: string): boolean => {
  let isMarked = false
  // Marking a run told never changes which teammates are busy or which runs the lead's wait lists
  // (the run is already finished or lost), so the board record is not rebuilt: a slow board would
  // otherwise hold the lock for this write.
  writeLocked(
    leadId,
    (runs) =>
      runs.map((run) => {
        if (run.runId !== runId || run.notifiedAt !== undefined || runState(run) === 'running') {
          return run
        }

        isMarked = true
        return { ...run, notifiedAt: now }
      }),
    MARK_WAIT_MS,
    false
  )
  return isMarked
}

/** Runs that are finished or lost and have not been told, oldest first. Read without the lock. */
export const untoldAgentRuns = (leadId: string): (AgentRun & { state: RunState })[] =>
  readAgentRuns(leadId)
    .filter((run) => run.notifiedAt === undefined)
    .map((run) => ({ ...run, state: runState(run) }))
    .filter((run) => run.state !== 'running')

/**
 * The runs in progress, of either kind. Read without the lock: every writer replaces the file
 * whole.
 */
export const runningAgentRuns = (leadId: string): AgentRun[] =>
  readAgentRuns(leadId).filter((run) => runState(run) === 'running')

/** The agent ids with a test run in progress; a command run never counts. */
export const agentsWithRunningRuns = (leadId: string): Set<string> =>
  new Set(
    runningAgentRuns(leadId)
      .filter((run) => run.kind !== 'command')
      .map((run) => run.agentId)
  )

/**
 * `mailbox agent-run start|finish`. Exit 2 on bad arguments, 3 when the store can't be read or
 * written, or when the process's start time can't be read.
 */
export const runAgentRun = (action: string, flags: AgentRunFlags): void => {
  try {
    if (
      action === 'start' &&
      flags.agent !== undefined &&
      AGENT_ID.test(flags.agent) &&
      flags.label !== undefined &&
      Number.isInteger(flags.pid) &&
      (flags.kind === undefined || flags.kind === 'test' || flags.kind === 'command')
    ) {
      const title = findRunTitle(flags.session, flags.agent, flags.label)
      const pid = flags.pid as number
      process.stdout.write(
        `${startAgentRun(flags.session, flags.agent, flags.label, pid, flags.kind, title)}\n`
      )
      return
    }

    if (action === 'finish' && flags.run !== undefined && Number.isInteger(flags.exit)) {
      finishAgentRun(flags.session, flags.run, flags.exit as number)
      return
    }
  } catch (err) {
    process.stderr.write(`mailbox agent-run: ${(err as Error).message}\n`)
    process.exitCode = 3
    return
  }

  process.stderr.write(
    'usage: mailbox agent-run start --session <id> --agent <agent id> --label <command> --pid <pid> [--kind test|command]\n' +
      '       mailbox agent-run finish --session <id> --run <run id> --exit <code>\n'
  )
  process.exitCode = 2
}

/**
 * `mailbox agent-runs`: prints untold runs as a JSON array, or marks one told. Exit 3 when a mark
 * can't be written.
 */
export const runAgentRuns = (flags: { session: string; notified?: string }): void => {
  if (flags.notified === undefined) {
    process.stdout.write(`${JSON.stringify(untoldAgentRuns(flags.session))}\n`)
    return
  }

  try {
    const isMarked = markAgentRunNotified(flags.session, flags.notified, new Date().toISOString())
    process.stdout.write(`${JSON.stringify({ marked: isMarked })}\n`)
  } catch (err) {
    process.stderr.write(`mailbox agent-runs: ${(err as Error).message}\n`)
    process.exitCode = 3
  }
}

export const runState = (run: AgentRun): RunState => {
  if (run.exitCode !== undefined) {
    return 'finished'
  }

  return isOwnerAlive(run.process) ? 'running' : 'lost'
}

export const readAgentRuns = (leadId: string): AgentRun[] => {
  const read = readClassified(storePath(sessionGlobalScope(leadId), RUNS_FILE))
  if (read.kind !== 'content') {
    return []
  }

  try {
    const parsed: unknown = JSON.parse(read.content)
    return Array.isArray(parsed) ? parsed.filter(isAgentRun) : []
  } catch {
    return []
  }
}

// Told runs are dropped on each write, so the file holds only what is running or still owed.
// `rebuildsLeadRecord` says whether the lead's board record is rebuilt under the lock: it is when a
// write can change which teammates are busy or which runs the lead's wait lists, so a command run's
// start and finish count. One claim attempt that waits at most `waitMs` for the lead lock; a write
// that can't claim it throws. A file that is unreadable or malformed is never written over: the
// write throws instead.
const writeLocked = (
  leadId: string,
  change: (runs: AgentRun[]) => AgentRun[],
  waitMs: number,
  rebuildsLeadRecord = true
): void => {
  const result = updateLeadTeam(
    leadId,
    () => {
      const before = readAgentRunsStrict(leadId).filter((run) => run.notifiedAt === undefined)
      const after = change(before)
      atomicWrite(storePath(sessionGlobalScope(leadId), RUNS_FILE), `${JSON.stringify(after)}\n`)
      return rebuildsLeadRecord
    },
    waitMs
  )
  if (result === 'locked') {
    throw new Error(`could not claim the lead lock within ${waitMs / 1000}s`)
  }
}

// The file as a writer must see it: absent is no runs, but a file that can't be read or isn't a
// list of runs throws, since writing from an empty list would overwrite what is owed.
const readAgentRunsStrict = (leadId: string): AgentRun[] => {
  const read = readClassified(storePath(sessionGlobalScope(leadId), RUNS_FILE))
  if (read.kind === 'absent') {
    return []
  }

  if (read.kind === 'unreadable') {
    throw new Error(`the agent runs file can't be read (${read.code})`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(read.content)
  } catch {
    throw new Error("the agent runs file isn't valid JSON")
  }

  if (!Array.isArray(parsed) || !parsed.every(isAgentRun)) {
    throw new Error("the agent runs file isn't a list of runs")
  }

  return parsed
}

const isAgentRun = (value: unknown): value is AgentRun => {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  const run = value as Record<string, unknown>
  const proc = run.process as Record<string, unknown> | undefined
  return (
    typeof run.runId === 'string' &&
    typeof run.agentId === 'string' &&
    typeof run.label === 'string' &&
    (run.title === undefined || typeof run.title === 'string') &&
    typeof proc === 'object' &&
    proc !== null &&
    Number.isInteger(proc.pid) &&
    typeof proc.startedAt === 'number' &&
    (run.kind === undefined || run.kind === 'test' || run.kind === 'command') &&
    (run.exitCode === undefined || Number.isInteger(run.exitCode)) &&
    (run.notifiedAt === undefined || typeof run.notifiedAt === 'string')
  )
}
