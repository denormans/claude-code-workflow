import { resolveClaudeProcess, type ClaudeProcess } from './lead.ts'
import {
  deliveredReportIds,
  departures,
  isMember,
  readInProcessTeam,
  paneAgentIdsOf,
  withoutPanes,
  writeInProcessTeam,
  type InProcessMember,
  type PaneRef,
} from './in-process-team.ts'
import { paneMembers } from '../mailbox/teammate-deaths.ts'
import { tryResolveRawSessionId } from './session-id.ts'
import { updateLeadTeam, type LeadTeamUpdate } from './teammate-turns.ts'

export interface TeamSync {
  seq: number
  members: InProcessMember[]
  // The agent ids of teammates the lead asked to shut down, including ones that have already left.
  shutdownRequested: string[]
  // The agent ids whose shutdown request was withdrawn, so their mark is removed.
  shutdownWithdrawn: string[]
}

/**
 * `dashboard session teammates-sync`: the wake mod's report of the in-process team,
 * `{ seq, members, shutdownRequested?, shutdownWithdrawn? }` as JSON on stdin, `shutdownRequested`
 * being the agent ids of teammates the lead asked to shut down, so one that left before the report
 * is reported `shutdown`, not `stopped`, and `shutdownWithdrawn` the ids whose request was refused
 * or rejected, so a later departure is reported again. The owner is the Claude process above this command, so the snapshot is tied to the
 * process the team lives in. Exit codes: 0 when the snapshot was saved; 1 when the Claude
 * process cannot be identified; 2 on a missing session id or malformed input; 3 when nothing was
 * saved because the team config could not be judged, so the panes cannot be told apart: whenever
 * `mailbox teammates` would report `config-unusable`, `multiple-teams` or `roster-unusable`, or its
 * saved team is gone while the teams folder cannot be listed, a team config in it is unusable, or a
 * config naming this process has a `createdAt` that is present but not a finite number, the same
 * set as `paneMembers`'s undefined, or because the sync's `seq` was not newer
 * than the saved one (`unchanged`) or the lead lock
 * could not be claimed (`locked`). Only exit 0 means the snapshot is what the caller sent.
 */
export const runTeammatesSync = (session: string | undefined, payload: string): void => {
  const rawId = tryResolveRawSessionId(session)
  if (rawId === null) {
    console.error(
      'dashboard session teammates-sync: no session id: pass --session or set CLAUDE_CODE_SESSION_ID'
    )
    process.exitCode = 2
    return
  }

  const input = parseSync(payload)
  if (input === undefined) {
    console.error(
      'dashboard session teammates-sync: stdin is not { seq: number, members: [...], shutdownRequested?: string[], shutdownWithdrawn?: string[] }'
    )
    process.exitCode = 2
    return
  }

  const owner = resolveClaudeProcess()
  if (owner === undefined || owner === null) {
    console.error(
      'dashboard session teammates-sync: could not identify the Claude process above this command; nothing saved'
    )
    process.exitCode = 1
    return
  }

  const panes = paneMembers(rawId, owner)
  if (panes === undefined) {
    console.error(
      'dashboard session teammates-sync: nothing saved (team config could not be judged)'
    )
    process.exitCode = 3
    return
  }

  const result = syncInProcessTeam(rawId, owner, input, undefined, panes)
  if (result !== 'saved') {
    console.error(`dashboard session teammates-sync: nothing saved (${result})`)
    process.exitCode = 3
  }
}

/**
 * Saves `input` as the lead's in-process team owned by `owner` and re-records the lead's leaves,
 * under the lead lock. The snapshot carries the reports `mailbox check` delivers: the saved ones not
 * yet delivered, whichever process saved them, then one for each member that failed, left with no
 * shutdown request recorded (`stopped`) or left with one recorded (`shutdown`), all written in the same
 * atomic write as the team, so no report waits on a second lock
 * and none is lost between the sync and the check. A failure token is reported only above its
 * agent's `reportedThrough` mark, which each sync raises and no departure clears, so a token a stale
 * sync carries again is not reported twice; a report whose id is already in the outbox or among the
 * delivered ids is not queued again either. A sync whose `seq` is not newer than the saved
 * one from the same owner changes nothing. A shutdown request stays marked until it is withdrawn:
 * once a sync from that owner marked it, a later sync that lost the mark cannot turn a `shutdown`
 * departure into a `stopped` one. A saved member whose agent id is in the sync's
 * `shutdownRequested` is marked too, so a sync in which the member has already left is reported
 * `shutdown` as well, and one in
 * `shutdownWithdrawn` is unmarked, unless the same sync requests it again. A teammate that ran in a
 * pane (a member `configPanes`, the members the team config records with a backend other than
 * `in-process`, names, or one whose agent id an earlier sync from the same owner saved as a pane's)
 * is neither saved nor reported, whether the sync or the saved snapshot lists it, and stays so once
 * the config forgets it; a later teammate of the same name has another agent id. Returns `saved`,
 * `unchanged` (stale `seq`) or `locked`. Exported for the unit test, which supplies the owner.
 */
export const syncInProcessTeam = (
  leadId: string,
  owner: ClaudeProcess,
  input: TeamSync,
  at: string = new Date().toISOString(),
  configPanes: PaneRef[] = []
): LeadTeamUpdate => {
  return updateLeadTeam(leadId, () => {
    const saved = readInProcessTeam(leadId)
    const isSameOwner =
      saved !== undefined &&
      saved.owner.pid === owner.pid &&
      saved.owner.startedAt === owner.startedAt
    if (isSameOwner && input.seq <= saved.seq) {
      return false
    }

    const savedAll = isSameOwner ? saved.members : []
    const paneAgentIds = paneAgentIdsOf(
      [...savedAll, ...input.members],
      configPanes,
      isSameOwner ? (saved.paneAgentIds ?? []) : []
    )

    const requestedIds = new Set(input.shutdownRequested)
    const withdrawnIds = new Set(input.shutdownWithdrawn.filter((id) => !requestedIds.has(id)))
    const savedMembers = withoutPanes(savedAll, configPanes, paneAgentIds).map((member) =>
      withMark(member, requestedIds.has(member.agentId) || isMarkedAndKept(member, withdrawnIds))
    )
    const wasRequested = new Set(
      savedMembers.filter((member) => member.shutdownRequested === true).map((m) => m.agentId)
    )
    const members = withoutPanes(input.members, configPanes, paneAgentIds).map((member) =>
      withMark(
        member,
        requestedIds.has(member.agentId) ||
          (!withdrawnIds.has(member.agentId) &&
            (member.shutdownRequested === true || wasRequested.has(member.agentId)))
      )
    )
    const delivered = deliveredReportIds(leadId)
    const outbox = (saved?.reports ?? []).filter((entry) => !delivered.has(entry.id))
    const known = new Set([...outbox.map((entry) => entry.id), ...delivered])
    const found = departures(savedMembers, members, at, input.seq, saved?.reportedThrough)
    writeInProcessTeam(leadId, {
      owner,
      seq: input.seq,
      members,
      paneAgentIds,
      reports: [...outbox, ...found.reports.filter((entry) => !known.has(entry.id))],
      reportedThrough: found.reportedThrough,
    })
    return true
  })
}

const isMarkedAndKept = (member: InProcessMember, withdrawnIds: Set<string>): boolean =>
  member.shutdownRequested === true && !withdrawnIds.has(member.agentId)

const withMark = (member: InProcessMember, marked: boolean): InProcessMember => {
  if (marked) {
    return { ...member, shutdownRequested: true }
  }

  const unmarked: InProcessMember = { ...member }
  delete unmarked.shutdownRequested
  return unmarked
}

const isIdList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((id) => typeof id === 'string')

const parseSync = (payload: string): TeamSync | undefined => {
  let parsed: unknown
  try {
    parsed = JSON.parse(payload)
  } catch {
    return undefined
  }

  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('seq' in parsed) ||
    !('members' in parsed) ||
    typeof parsed.seq !== 'number' ||
    !Number.isFinite(parsed.seq) ||
    !Array.isArray(parsed.members) ||
    !parsed.members.every(isMember)
  ) {
    return undefined
  }

  const requested = 'shutdownRequested' in parsed ? parsed.shutdownRequested : []
  const withdrawn = 'shutdownWithdrawn' in parsed ? parsed.shutdownWithdrawn : []
  if (!isIdList(requested) || !isIdList(withdrawn)) {
    return undefined
  }

  return {
    seq: parsed.seq,
    members: parsed.members,
    shutdownRequested: requested,
    shutdownWithdrawn: withdrawn,
  }
}
