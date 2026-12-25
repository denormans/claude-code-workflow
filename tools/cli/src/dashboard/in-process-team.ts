// in-process-team.ts and agent-runs.ts import each other, but every cross-reference is used inside
// a function, never while a module loads, so evaluation order doesn't matter.
import { agentsWithRunningRuns, runningAgentRuns } from '../mailbox/agent-runs.ts'
import { claimLockWithin, releaseLockAt } from '../pr-monitor/lock.ts'
import { readProcessStart } from '../process-table.ts'
import {
  atomicWrite,
  readClassified,
  sessionGlobalScope,
  storePath,
} from '../workflow-store/store.ts'
import type { ClaudeProcess } from './lead.ts'

// An in-process teammate runs inside its lead's own Claude process, so no process check can see it.
// The wake mod (hooks/wake.ts) reports the team from `$.agent.list()` instead, through
// `dashboard session teammates-sync`. Each sync replaces this snapshot whole. The lead's Claude
// process, by pid and start time, decides whether the members still exist: a snapshot saved by a
// process that has exited, or by a pid now running a process with another start time, describes a
// team that is gone, and none of its members is busy.
//
// The snapshot is also the outbox of the reports `mailbox check` delivers: a departure is written
// into it in the same atomic write as the team that shows it, and a separate file of delivered ids
// records what a check has printed, so a report is never lost between the sync and the check.

const TEAM_FILE = 'in-process-team.json'
const DELIVERED_FILE = 'in-process-delivered.json'
const REPORTS_LOCK_FILE = 'in-process-reports.lock'
const REPORTS_LOCK_WAIT_MS = 5_000
const REPORTS_LOCK_POLL_MS = 20

export type InProcessStatus = 'running' | 'idle' | 'failed'

export interface InProcessMember {
  // The `agent_id` in hook payloads and `agentId` in mod events.
  agentId: string
  // `name@<team>`, the `agentId` the team config records for the member.
  teammateId?: string
  name: string
  role: string
  status: InProcessStatus
  // The failed turns the mod has not yet had saved, one token each. A token this member's saved
  // snapshot lacks is a new failure, whatever the member's status is now.
  failedSeqs?: number[]
  // The lead sent it a shutdown request, so its departure is reported as `shutdown`, not `stopped`.
  shutdownRequested?: boolean
}

// A teammate the team config records with a backend other than `in-process`.
export interface PaneRef {
  name: string
  agentId: string
}

export interface InProcessTeam {
  owner: ClaudeProcess
  seq: number
  members: InProcessMember[]
  // The agent ids of the members the wake mod's agent list showed while the team config recorded
  // them as panes. Kept by the CLI across syncs from the same owner and reset when the owner changes,
  // so a pane stays out of the in-process view after the harness clears its config row and the team
  // directory, while a later teammate that reuses its name has another agent id and is listed. Only
  // the sync reads it: it keeps these members out of `members`, and the readers trust that.
  paneAgentIds?: string[]
  // Departures not yet delivered, and delivered ones until the next sync drops them.
  reports: InProcessReport[]
  // The highest failure token reported for each agent, kept by the CLI across syncs and never sent by
  // the mod. A token is the seq of its turn's end, so an agent's tokens only increase, and every sync
  // carries all the tokens the mod has not had saved: a sync that carries a token without a higher
  // one already reported was reserved before the higher one existed, and a stale seq is refused. A
  // token at or below its agent's mark has therefore already been reported.
  reportedThrough?: Record<string, number>
}

export interface InProcessReport {
  // `<seq>:<agentId>:<kind>`, with the failure's token as the seq of a `failed` report, so a delivery
  // can be recorded by id and a failed turn has only one id.
  id: string
  agentId: string
  name: string
  role: string
  kind: 'failed' | 'stopped' | 'shutdown'
  at: string
}

/** The saved snapshot, whoever saved it. undefined when absent, unreadable or malformed. */
export const readInProcessTeam = (leadId: string): InProcessTeam | undefined => {
  const read = readClassified(storePath(sessionGlobalScope(leadId), TEAM_FILE))
  if (read.kind !== 'content') {
    return undefined
  }

  const parsed = parseJson(read.content)
  if (!isTeam(parsed)) {
    return undefined
  }

  const reports = 'reports' in parsed && Array.isArray(parsed.reports) ? parsed.reports : []
  const paneAgentIds =
    'paneAgentIds' in parsed && Array.isArray(parsed.paneAgentIds) ? parsed.paneAgentIds : []

  return {
    ...parsed,
    reports: reports.filter(isReport),
    reportedThrough: validMarks('reportedThrough' in parsed ? parsed.reportedThrough : undefined),
    paneAgentIds: paneAgentIds.filter((id): id is string => typeof id === 'string'),
  }
}

/** A snapshot member is the configured one by `teammateId`, or by name when it carries none. */
export const isConfigured = (m: InProcessMember, c: PaneRef): boolean =>
  m.teammateId === undefined ? m.name === c.name : m.teammateId === c.agentId

/**
 * The in-process view of a list that can show panes too: the members that are neither one the config
 * records as a pane nor one whose agent id is in `paneAgentIds`.
 */
export const withoutPanes = (
  members: InProcessMember[],
  panes: PaneRef[],
  paneAgentIds: string[] = []
): InProcessMember[] =>
  members.filter((m) => !paneAgentIds.includes(m.agentId) && !panes.some((p) => isConfigured(m, p)))

/** `known` and the agent ids of the `members` that `panes` records as panes, each id once. */
export const paneAgentIdsOf = (
  members: InProcessMember[],
  panes: PaneRef[],
  known: string[]
): string[] => [
  ...new Set([
    ...known,
    ...members.filter((m) => panes.some((p) => isConfigured(m, p))).map((m) => m.agentId),
  ]),
]

export const writeInProcessTeam = (leadId: string, team: InProcessTeam): void =>
  atomicWrite(storePath(sessionGlobalScope(leadId), TEAM_FILE), `${JSON.stringify(team)}\n`)

/** The saved snapshot when the process that saved it is still the one running under its pid. */
export const liveInProcessTeam = (leadId: string): InProcessTeam | undefined => {
  const team = readInProcessTeam(leadId)
  return team !== undefined && isTeamLive(team) ? team : undefined
}

/** Whether the process that saved the snapshot is still the one running under its pid. */
export const isTeamLive = (team: InProcessTeam): boolean => isOwnerAlive(team.owner)

/**
 * The names of in-process members whose turn is under way, or who have a test run recorded by
 * `test-lock --agent` in progress (FLOW-485), so a teammate waiting on its tests stays busy after
 * its turn ends. A command run recorded by `agent-run` doesn't count. Read without a lock, like
 * busyTeammateLabels: every writer replaces its file whole. An absent, unreadable or malformed
 * snapshot reads as none, so an unknown snapshot never grants the lead a wait.
 */
export const busyInProcessLabels = (leadId: string): string[] => {
  const team = liveInProcessTeam(leadId)
  const members = team?.members ?? []
  if (members.length === 0) {
    return []
  }

  const running = agentsWithRunningRuns(leadId)
  return members
    .filter((member) => member.status === 'running' || running.has(member.agentId))
    .map((member) => member.name)
}

export interface InProcessActivity {
  isMidTurn: boolean
  // Each member's runs in progress, by the member's name. Empty while a member is mid-turn.
  runs: { name: string; label: string; title?: string }[]
}

/**
 * Whether an in-process member's turn is under way and, when none is, the runs `test-lock --agent`
 * and `agent-run` recorded for the members that are still in progress. Read without a lock, like
 * busyInProcessLabels, and an absent, unreadable or malformed snapshot reads as no activity.
 */
export const inProcessActivity = (leadId: string): InProcessActivity => {
  const members = liveInProcessTeam(leadId)?.members ?? []
  if (members.some((member) => member.status === 'running')) {
    return { isMidTurn: true, runs: [] }
  }

  if (members.length === 0) {
    return { isMidTurn: false, runs: [] }
  }

  const names = new Map(members.map((member) => [member.agentId, member.name]))
  const runs = runningAgentRuns(leadId).flatMap((run) => {
    const name = names.get(run.agentId)

    return name === undefined ? [] : [{ name, label: run.label, title: run.title }]
  })

  return { isMidTurn: false, runs }
}

/**
 * What the sync numbered `seq` from the same owner reports, comparing the saved members with the new
 * ones: a member that left with no shutdown request recorded by the wake mod is `stopped`, one that
 * left with a request recorded is `shutdown`, and each failure token a member carries above its agent's mark in
 * `reportedThrough` is `failed`. Returns the reports and the marks raised to the highest token each
 * agent has now reported.
 */
export const departures = (
  saved: InProcessMember[],
  next: InProcessMember[],
  at: string,
  seq: number,
  reportedThrough: Record<string, number> = {}
): { reports: InProcessReport[]; reportedThrough: Record<string, number> } => {
  const nextIds = new Set(next.map((member) => member.agentId))
  const stopped = saved
    .filter((member) => !nextIds.has(member.agentId))
    .map((member) =>
      report(member, member.shutdownRequested === true ? 'shutdown' : 'stopped', at, seq)
    )
  const marks = Object.assign(emptyMarks(), reportedThrough)
  const failed = next.flatMap((member) => {
    const mark = Object.hasOwn(reportedThrough, member.agentId)
      ? reportedThrough[member.agentId]!
      : Number.NEGATIVE_INFINITY
    const tokens = (member.failedSeqs ?? []).filter((token) => token > mark)
    if (tokens.length > 0) {
      marks[member.agentId] = Math.max(...tokens)
    }

    return tokens.map((token) => report(member, 'failed', at, token))
  })
  return { reports: [...stopped, ...failed], reportedThrough: marks }
}

/**
 * The ids of the reports a check has printed. Read without a lock: the file is replaced whole, and a
 * sync that reads it just before a delivery lands only carries a delivered report once more.
 */
export const deliveredReportIds = (leadId: string): Set<string> => {
  const read = readClassified(storePath(sessionGlobalScope(leadId), DELIVERED_FILE))
  if (read.kind !== 'content') {
    return new Set()
  }

  const parsed = parseJson(read.content)
  return new Set(
    Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []
  )
}

/**
 * Hands every report in the snapshot that has not been delivered to `print`, then records the
 * snapshot's reports as delivered, as one locked step: printed before recorded, so a crash between
 * the two costs a duplicate line, never a lost one. A report is printed once however many copies the
 * snapshot holds. Recording only the ids still in the snapshot drops the ids of reports a later sync
 * has already removed; a failure is kept from being reported again by `reportedThrough`, not by
 * these ids. A snapshot that is absent, unreadable or malformed prints nothing and leaves the
 * delivered ids alone. A lock it cannot claim prints nothing, and the next check delivers.
 */
export const takeInProcessReports = (
  leadId: string,
  print: (reports: InProcessReport[]) => void
): void =>
  withReportsLock(leadId, () => {
    const team = readInProcessTeam(leadId)
    if (team === undefined) {
      return
    }

    const reports = team.reports
    const delivered = deliveredReportIds(leadId)
    const pending = [
      ...new Map(
        reports.filter((entry) => !delivered.has(entry.id)).map((entry) => [entry.id, entry])
      ).values(),
    ]
    if (pending.length > 0) {
      print(pending)
    }

    const recorded = new Set(reports.map((entry) => entry.id))
    if (pending.length > 0 || recorded.size !== delivered.size) {
      writeDelivered(leadId, [...recorded])
    }
  })

export const formatInProcessReport = (entry: InProcessReport): string =>
  entry.kind === 'shutdown'
    ? `[team] in-process-teammate-shutdown ${entry.name} — ${entry.agentId} (${entry.role}) left ` +
      `the team at ${entry.at} after a shutdown request. Follow Team Dispatch step 9, "Shutting ` +
      `down an in-process teammate": a report that arrives first, with no blocker open, means run ` +
      `that check, and its result decides. A shutdown that already concluded as ended needs ` +
      `nothing, and while a board blocker for the shutdown is open, a report whose check now ` +
      `passes ends it.`
    : entry.kind === 'failed'
      ? `[team] in-process-teammate-failed ${entry.name} — ${entry.agentId} (${entry.role}) ended ` +
        `a turn with an error at ${entry.at}. A failed turn is not a shutdown. Follow Team ` +
        `Dispatch step 9, "Check each teammate before its first brief" and "Shutting down an ` +
        `in-process teammate", and the reference's in-process-teammate-failed row.`
      : `[team] in-process-teammate-stopped ${entry.name} — ${entry.agentId} (${entry.role}) ` +
        `left the team at ${entry.at}, and the wake mod had no record of a shutdown request. It ` +
        `was stopped from outside, it ended on its own, or it acted on a request the wake mod ` +
        `did not see. Nothing more can arrive from it. If you had asked it to shut down, this is ` +
        `its shutdown report: follow Team Dispatch step 9, "Shutting down an in-process ` +
        `teammate". Otherwise follow step 9, "Check each teammate before its first brief", and ` +
        `the reference's in-process-teammate-stopped row.`

const report = (
  member: InProcessMember,
  kind: InProcessReport['kind'],
  at: string,
  seq: number
): InProcessReport => ({
  id: `${seq}:${member.agentId}:${kind}`,
  agentId: member.agentId,
  name: member.name,
  role: member.role,
  kind,
  at,
})

// A pid is reused once its process exits, so the start time must match too. `readProcessStart` is
// the reading resolveClaudeProcess saved as `startedAt`, so the two compare exactly.
export const isOwnerAlive = (owner: ClaudeProcess): boolean => {
  try {
    process.kill(owner.pid, 0)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EPERM') {
      return false
    }
  }

  return readProcessStart(owner.pid) === owner.startedAt
}

// An agent id is a key of the marks, so they have no prototype: with one, `constructor` as an id
// would read the member inherited from `Object.prototype`, and `__proto__` would hit its inherited
// setter instead of storing a mark.
const emptyMarks = (): Record<string, number> => Object.create(null)

const validMarks = (value: unknown): Record<string, number> => {
  const marks = emptyMarks()
  for (const [agentId, mark] of isObject(value) ? Object.entries(value) : []) {
    if (typeof mark === 'number' && Number.isFinite(mark)) {
      marks[agentId] = mark
    }
  }

  return marks
}

const writeDelivered = (leadId: string, ids: string[]): void =>
  atomicWrite(storePath(sessionGlobalScope(leadId), DELIVERED_FILE), `${JSON.stringify(ids)}\n`)

const withReportsLock = (leadId: string, body: () => void): void => {
  const lockPath = storePath(sessionGlobalScope(leadId), REPORTS_LOCK_FILE)
  if (
    !claimLockWithin(lockPath, 'in-process reports', REPORTS_LOCK_WAIT_MS, REPORTS_LOCK_POLL_MS)
  ) {
    process.stderr.write('dashboard: in-process reports are locked by another writer; skipped\n')
    return
  }

  try {
    body()
  } finally {
    releaseLockAt(lockPath)
  }
}

const parseJson = (content: string): unknown => {
  try {
    return JSON.parse(content)
  } catch {
    return undefined
  }
}

const STATUSES: readonly string[] = ['running', 'idle', 'failed']

export const isMember = (value: unknown): value is InProcessMember =>
  isObject(value) &&
  typeof value.agentId === 'string' &&
  value.agentId !== '' &&
  (value.teammateId === undefined || typeof value.teammateId === 'string') &&
  typeof value.name === 'string' &&
  typeof value.role === 'string' &&
  typeof value.status === 'string' &&
  STATUSES.includes(value.status) &&
  (value.failedSeqs === undefined ||
    (Array.isArray(value.failedSeqs) && value.failedSeqs.every(Number.isFinite))) &&
  (value.shutdownRequested === undefined || typeof value.shutdownRequested === 'boolean')

const isTeam = (value: unknown): value is Omit<InProcessTeam, 'reports'> =>
  isObject(value) &&
  isObject(value.owner) &&
  typeof value.owner.pid === 'number' &&
  typeof value.owner.startedAt === 'number' &&
  typeof value.seq === 'number' &&
  Array.isArray(value.members) &&
  value.members.every(isMember)

const isReport = (value: unknown): value is InProcessReport =>
  isObject(value) &&
  typeof value.id === 'string' &&
  typeof value.agentId === 'string' &&
  typeof value.name === 'string' &&
  typeof value.role === 'string' &&
  (value.kind === 'failed' || value.kind === 'stopped' || value.kind === 'shutdown') &&
  typeof value.at === 'string'

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
