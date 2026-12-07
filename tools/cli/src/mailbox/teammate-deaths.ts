import { readdirSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { resolveClaudeProcess, type ClaudeProcess } from '../dashboard/lead.ts'
import { tryResolveRawSessionId } from '../dashboard/session-id.ts'
import { startedTeammatePids } from '../dashboard/teammate-turns.ts'
import {
  isConfigured,
  isTeamLive,
  readInProcessTeam,
  withoutPanes,
  type InProcessMember,
  type InProcessStatus,
  type PaneRef,
} from '../dashboard/in-process-team.ts'
import { parseTeammateArgv, readPsOutput } from '../process-table.ts'
import {
  atomicWrite,
  readClassified,
  sessionGlobalScope,
  storePath,
} from '../workflow-store/store.ts'

// Ground truth for "is this teammate alive" is the process table — but only for a pane-backed
// teammate (`backendType` `iterm2` or `tmux`): it runs as its own process,
// `claude … --agent-id <name>@<team> --agent-name <name> --team-name <team> …`. The team lead and
// any member explicitly marked `backendType: 'in-process'` share the lead's own process and have no
// such argv, so those two are excluded from the process scan by name/backendType rather than by an
// allowlist: an absent or unrecognized backendType is scanned, not skipped, so a config this code
// doesn't yet understand fails toward being checked instead of silently vanishing from the roster.
// In-process members are listed separately, from the wake mod's snapshot (`inProcess`). For a
// pane-backed teammate, a spawn result, ListAgents, SendMessage and the team config all report
// success even after it never started or has exited (FLOW-358), so none of them is a liveness
// signal for it.

// How long a roster member may have no process before it is dead rather than still starting.
export const SPAWN_GRACE_MS = 5 * 60_000

const LEDGER_FILENAME = 'teammate-deaths-reported.json'
const NEVER_STARTED_LEDGER_FILENAME = 'teammate-never-started-reported.json'
const ROSTER_FILENAME = 'teammate-roster.json'

export interface RunningAgent {
  pid: number
  agentId: string
  teamName: string
  parentSessionId?: string
}

export interface TeammateStatus {
  name: string
  agentId: string
  joinedAt: number
  // null = no process: the teammate is not running
  pid: number | null
}

// Why a scan reports no team: nothing was ever saved, the teams folder or a team config cannot be
// used, the saved team still has a config but this session's Claude process is not known to lead
// it, more than one team names this session's Claude process as its lead, or the saved roster
// cannot be used. Each means the lead could not check, never that shutdown is clean.
export type EmptyReason =
  'no-config-no-roster' | 'config-unusable' | 'multiple-teams' | 'roster-unusable'

const emptyScan = (emptyReason: EmptyReason): TeammateScan => ({
  team: null,
  emptyReason,
  dissolved: false,
  members: [],
  inProcess: [],
  orphans: [],
})

// An in-process member as `mailbox teammates` lists it. `lost`: its snapshot was saved by a Claude
// process that is gone. `unsynced`: the team config lists it, but no snapshot from the live owner
// does, which means the wake mod is not reporting the team.
export interface InProcessRow {
  name: string
  teammateId: string | null
  agentId: string | null
  role: string | null
  status: InProcessStatus | 'lost' | 'unsynced'
}

export interface TeammateScan {
  team: string | null
  emptyReason: EmptyReason | null
  // `members` is the roster last saved for this session, and that team's config is now absent: the
  // harness removes the team directory once its last teammate exits. Each pid is still read live.
  // A team whose config is present but unusable is never dissolved.
  dissolved: boolean
  members: TeammateStatus[]
  // In-process members, from the wake mod's snapshot; never judged by the process table.
  inProcess: InProcessRow[]
  // Running teammate processes of this team that are not in its roster.
  orphans: RunningAgent[]
}

export interface TeammateDeathScan {
  all: TeammateStatus[]
  unreported: TeammateStatus[]
}

// `mailbox teammates`: the on-demand check Team Cleanup reads instead of waiting on an ack that
// cannot come.
export const runTeammates = (session?: string): void => {
  const rawId = tryResolveRawSessionId(session)
  if (rawId === null) {
    console.error('mailbox teammates: no session id: pass --session or set CLAUDE_CODE_SESSION_ID')
    process.exitCode = 2
    return
  }

  const scan = scanTeammates(
    rawId,
    undefined,
    isOwnSession(session) ? resolveClaudeProcess() : undefined
  )
  if (scan === null) {
    console.error(
      'mailbox teammates: could not read the process table or the start time of the Claude process above this command'
    )
    process.exitCode = 1
    return
  }

  if (scan.emptyReason !== null) {
    console.error(emptyMessages[scan.emptyReason])
    process.exitCode = 1
    return
  }

  console.log(JSON.stringify(scan, null, 2))
  if (scan.inProcess.some((row) => row.status === 'unsynced')) {
    console.error(
      'mailbox teammates: the team config lists in-process members that the wake mod has not reported from this Claude process; their status is unknown'
    )
    process.exitCode = 1
  }
}

// Whether `session` is treated as the caller's own: yes unless CLAUDE_CODE_SESSION_ID names
// another. A session's own Bash has that session's id; the wake mod's call has none, or one its
// `claude` inherited from another session's shell. Call it before anything sets the variable.
export const isOwnSession = (session: string | undefined): boolean => {
  const ambient = process.env.CLAUDE_CODE_SESSION_ID
  return session === undefined || !ambient || session === ambient
}

const emptyMessages: Record<EmptyReason, string> = {
  'no-config-no-roster':
    'mailbox teammates: no team config for this session, and no roster saved from one',
  'config-unusable':
    "mailbox teammates: the teams folder or a team config could not be read or is malformed, or this session's team config is another session's, or this session's saved team still has a config but this session's Claude process is not known to lead it",
  'multiple-teams':
    "mailbox teammates: more than one team names this session's Claude process as its lead",
  'roster-unusable':
    'mailbox teammates: no team could be identified for this session, and its saved roster is unreadable or malformed',
}

// null only when the process table, or the start time of the Claude process above the caller, could
// not be read. The team a scan reports from a live config is saved as this session's roster, but
// for the one case excepted below, a roster the next scan could not load, or a failed write. Once the
// harness deletes the team directory — which it does when the last teammate exits, taking that
// teammate's shutdown acknowledgment with it — the roster last saved is still known. After a failed
// write it can be an earlier team's. A roster the next scan could not load removes the one saved
// before it instead, unless the case excepted below keeps it or the removal fails.
// An empty scan carries its `emptyReason`, which `runTeammates` above turns into a non-zero exit:
// no config and no saved roster shows only that no roster was saved — the team never existed, it
// dissolved before any scan, no scan found it, every save failed, or its roster could not have been
// loaded; no other reason shows a dissolved team either.
export const scanTeammates = (
  rawSessionId: string,
  processes: RunningAgent[] | null = runningAgents(),
  claudeProcess?: ClaudeProcess | null
): TeammateScan | null => {
  if (processes === null || claudeProcess === null) {
    return null
  }

  const judged = judgeTeam(rawSessionId, claudeProcess)
  if (judged.kind === 'empty') {
    return emptyScan(judged.reason)
  }

  if (judged.kind === 'dissolved') {
    return scanRoster(judged.saved, processes, true, inProcessRows(rawSessionId, []))
  }

  const { config, saved } = judged
  const roster = rosterOf(config)
  // Without a Claude process this is the session id's team, which can be an old one, so it
  // replaces a roster saved from another directory only when it is the newer team.
  const savedLead = typeof saved === 'object' ? saved.lead : undefined
  const keepsSaved =
    claudeProcess === undefined &&
    !!savedLead &&
    savedLead.directory !== config.directory &&
    !(
      config.config.createdAt !== undefined &&
      Number.isFinite(config.config.createdAt) &&
      config.config.createdAt > savedLead.createdAt
    )
  // A roster the next scan's loadRoster would reject is not saved: an unusable saved roster stops
  // that scan before it reads the session id's team. The roster saved before it is removed instead,
  // so that it is not reported in this team's place once this team is gone.
  if (!keepsSaved) {
    if (isRoster(roster)) {
      saveRoster(roster, rawSessionId)
    } else {
      forgetRoster(rawSessionId)
    }
  }

  const configured = config.config.members.filter(
    (m) => m.name !== 'team-lead' && m.backendType === 'in-process'
  )
  return scanRoster(
    roster,
    processes,
    false,
    inProcessRows(rawSessionId, configured, panesOf(config.config.members))
  )
}

// What a scan and `paneMembers` both ask first: which team this session has. A team (its config is
// present and usable), a dissolved one (its config is gone, its roster saved; `complete` is false when
// `teamsLedBy` could not judge every team, so the team that replaced it may be among those it could
// not read), or empty with the reason no team could be judged: nothing was ever saved, a config or
// the teams folder is unusable, more than one team names this process as its lead, or the saved
// roster is unusable.
type TeamJudgment =
  | { kind: 'team'; config: FoundTeam; saved: Roster | 'absent' | 'unusable' }
  | { kind: 'dissolved'; saved: Roster; complete: boolean }
  | { kind: 'empty'; reason: EmptyReason }

const judgeTeam = (
  rawSessionId: string,
  claudeProcess: ClaudeProcess | undefined
): TeamJudgment => {
  const saved = loadRoster(rawSessionId)
  const teams = claudeProcess === undefined ? undefined : teamsLedBy(claudeProcess)
  const config = findTeamConfig(rawSessionId, claudeProcess, saved, teams)
  if (config === 'unusable') {
    return { kind: 'empty', reason: 'config-unusable' }
  }

  if (config === 'multiple') {
    return { kind: 'empty', reason: 'multiple-teams' }
  }

  if (config !== 'absent') {
    return { kind: 'team', config, saved }
  }

  if (saved === 'absent') {
    return { kind: 'empty', reason: 'no-config-no-roster' }
  }

  if (saved === 'unusable') {
    return { kind: 'empty', reason: 'roster-unusable' }
  }

  // A roster with no `lead` was saved from the session id's team, which is absent here.
  if (saved.lead !== undefined && readTeamConfig(saved.lead.directory) !== 'absent') {
    return { kind: 'empty', reason: 'config-unusable' }
  }

  return {
    kind: 'dissolved',
    saved,
    complete: teams?.complete ?? true,
  }
}

// Which of this session's teammates are dead and not yet reported to the lead. Same one-wake-per-
// death ledger shape as monitor-deaths.ts: a death already reported stays silent, so an unhandled
// wake does not become a wake every poll.
export const scanTeammateDeaths = (
  rawSessionId: string,
  now: number = Date.now(),
  processes: RunningAgent[] | null = runningAgents(),
  claudeProcess?: ClaudeProcess | null
): TeammateDeathScan => {
  const scan = scanTeammates(rawSessionId, processes, claudeProcess)
  if (scan === null) {
    return { all: [], unreported: [] }
  }

  // A dissolved team has nothing still starting, so a missing
  // process there is dead without the grace.
  const all = scan.members.filter(
    (m) => m.pid === null && (scan.dissolved || now - m.joinedAt >= SPAWN_GRACE_MS)
  )
  const reported = new Set(loadKeys(ledgerPath(rawSessionId)))
  return { all, unreported: all.filter((m) => !reported.has(deathKey(m))) }
}

// Rewrite the ledger to exactly `all` (never the `unreported` subset — see
// recordMonitorDeathsReported for why). A teammate that came back or left the roster drops out.
export const recordTeammateDeathsReported = (all: TeammateStatus[], rawSessionId: string): void => {
  atomicWrite(ledgerPath(rawSessionId), JSON.stringify(all.map(deathKey), null, 2))
}

export const formatTeammateDeath = (death: TeammateStatus): string =>
  `[team] dead-teammate ${death.name} — no process is running for ${death.agentId} ` +
  `(joined ${new Date(death.joinedAt).toISOString()}), so nothing can arrive from it; its pane ` +
  `may still be open and SendMessage still reports delivery. If you were waiting on its shutdown ` +
  `acknowledgment, the shutdown is complete — nothing else needed. If you have already ` +
  `replaced it, start nothing new. Otherwise, if its work is unfinished, respawn it, and brief ` +
  `the respawn only after Team Dispatch's process check (step 9) — if the respawn dies too, ` +
  `the client needs a restart (usually after an update).`

// Which of this session's teammates have a running process but no recorded turn, and are not yet
// reported (FLOW-468). A teammate's turn start or end writes its pid into the turn list of the
// `--parent-session-id` it was spawned with (teammate-turns.ts), which a new session id for the
// lead does not change; a process without that flag is looked up in this session's list. So a
// member past the spawn grace whose pid is missing there has recorded no turn. That is weaker than
// never having started: a started teammate also lacks an entry when its write is dropped (that
// list's lock is not claimed within its wait) or when resolveTeammateIdentity returns null because
// `ps` failed. A member whose turn list cannot be read is not reported: whether it recorded a turn
// is then unknown.
export const scanTeammatesNeverStarted = (
  rawSessionId: string,
  now: number = Date.now(),
  processes: RunningAgent[] | null = runningAgents(),
  claudeProcess?: ClaudeProcess | null
): TeammateDeathScan => {
  const scan = scanTeammates(rawSessionId, processes, claudeProcess)
  if (scan === null) {
    return { all: [], unreported: [] }
  }

  const all = scan.members.filter((m) => {
    // Not `<`: a missing or ISO-date `joinedAt` gives a NaN age, which must not be reported.
    if (m.pid === null || !(now - m.joinedAt >= SPAWN_GRACE_MS)) {
      return false
    }

    const parentSessionId = processes?.find((p) => p.pid === m.pid)?.parentSessionId
    const started = startedTeammatePids(parentSessionId ?? rawSessionId)
    return started !== null && !started.has(m.pid)
  })
  const reported = new Set(loadKeys(neverStartedLedgerPath(rawSessionId)))
  return { all, unreported: all.filter((m) => !reported.has(deathKey(m))) }
}

// Rewrite the ledger to exactly `all`, as recordTeammateDeathsReported does: a teammate that has
// since had a turn recorded, or left the roster, drops out.
export const recordTeammatesNeverStartedReported = (
  all: TeammateStatus[],
  rawSessionId: string
): void => {
  atomicWrite(neverStartedLedgerPath(rawSessionId), JSON.stringify(all.map(deathKey), null, 2))
}

export const formatTeammateNeverStarted = (member: TeammateStatus): string =>
  `[team] teammate-never-started ${member.name} — ${member.agentId} has a running process ` +
  `(pid ${member.pid}, joined ${new Date(member.joinedAt).toISOString()}) but has recorded no ` +
  `turn since it joined. If you have had any message from it since you spawned it, it did start ` +
  `and this report is a missed write — ignore it. Otherwise end its process with ` +
  `\`kill ${member.pid}\`, then confirm it exited: \`kill -0 ${member.pid}\` fails once it is gone, ` +
  `so re-check for up to 10 seconds, since a process handling SIGTERM can linger. If it is still ` +
  `running after that, post a board blocker naming the pid. Once it is confirmed gone: if you ` +
  `were waiting on its shutdown acknowledgment, the shutdown is complete — nothing else ` +
  `needed; if you have already replaced it, start nothing new; otherwise, if its work is ` +
  `unfinished, respawn it with the same instructions, and brief the respawn only after Team ` +
  `Dispatch's process check (step 9) — if the respawn is reported teammate-never-started ` +
  `too, the client needs a restart.`

// Exported for the argv test.
export const parseAgentProcesses = (psOutput: string): RunningAgent[] =>
  psOutput.split('\n').flatMap((line) => {
    const pidMatch = /^\s*(\d+)\s+(.*)$/.exec(line)
    if (!pidMatch) {
      return []
    }

    const [, pid, command] = pidMatch
    const teammate = parseTeammateArgv(command)
    if (teammate === undefined) {
      return []
    }

    const { agentId, teamName, parentSessionId } = teammate
    return [
      {
        pid: Number(pid),
        agentId,
        teamName,
        ...(parentSessionId !== undefined ? { parentSessionId } : {}),
      },
    ]
  })

const runningAgents = (): RunningAgent[] | null => {
  const psOutput = readPsOutput('pid=,command=')
  return psOutput === null ? null : parseAgentProcesses(psOutput)
}

interface TeamConfig {
  name: string
  leadSessionId: string
  createdAt?: number
  // Written by Claude Code. Without it the team is found by session id only.
  leadProcess?: { pid: number }
  members: { name: string; agentId: string; joinedAt: number; backendType?: string }[]
}

interface FoundTeam {
  directory: string
  config: TeamConfig
}

// Which process led the saved team, kept so that the team is still known to be this session's
// once its directory is gone.
interface RosterLead {
  pid: number
  createdAt: number
  directory: string
}

interface Roster {
  name: string
  members: { name: string; agentId: string; joinedAt: number }[]
  lead?: RosterLead
}

// After some `claude --resume` starts the live team has an id other than the session's, while the
// team from before the resume can still sit under the session's id (FLOW-477). So the team is the
// one naming this session's Claude process as its lead. With no such team, a roster saved from a
// team this process led settles it: that team is gone, or its config cannot be used right now,
// and no other team is taken in its place. With neither, the session id is used only if
// `teamsLedBy` is complete and the saved roster could be read, since an unjudged team or an unread
// roster may be, or name, this process's team. Without a Claude process (none above this one, or the
// scan is another session's), the session id is used, unless the saved roster could not be read.
const findTeamConfig = (
  rawSessionId: string,
  claudeProcess: ClaudeProcess | undefined,
  saved: Roster | 'absent' | 'unusable',
  teams: LedTeams | undefined
): FoundTeam | 'absent' | 'unusable' | 'multiple' => {
  if (claudeProcess !== undefined && teams !== undefined) {
    const { led, complete } = teams
    if (led.length > 1) {
      return 'multiple'
    }

    if (led[0] !== undefined) {
      return led[0]
    }

    const savedLead = typeof saved === 'object' ? saved.lead : undefined
    if (savedLead && isLedBy(claudeProcess, savedLead.pid, savedLead.createdAt)) {
      return readTeamConfig(savedLead.directory) === 'absent' ? 'absent' : 'unusable'
    }

    if (!complete) {
      return 'unusable'
    }
  }

  // The roster could name this session's team, so the session id's team may be an old one.
  if (saved === 'unusable') {
    return 'absent'
  }

  const directory = `session-${rawSessionId.slice(0, 8)}`
  const config = readTeamConfig(directory)
  if (typeof config === 'string') {
    return config
  }

  return config.leadSessionId === rawSessionId ? { directory, config } : 'unusable'
}

interface LedTeams {
  led: FoundTeam[]
  complete: boolean
}

// `complete` is false when the folder or any team config in it could not be used, or a config
// names this process with a `createdAt` that is present but not a finite number: a team this
// process leads may then be missing from `led`.
const teamsLedBy = (claudeProcess: ClaudeProcess): LedTeams => {
  const directories = teamDirectories()
  const teams = (directories ?? []).map((directory) => ({
    directory,
    config: readTeamConfig(directory),
  }))

  return {
    led: teams.filter(
      (team): team is FoundTeam =>
        typeof team.config === 'object' &&
        isLedBy(claudeProcess, team.config.leadProcess?.pid, team.config.createdAt)
    ),
    complete:
      directories !== null &&
      teams.every(
        ({ config }) =>
          config !== 'unusable' &&
          (config === 'absent' ||
            config.leadProcess?.pid !== claudeProcess.pid ||
            config.createdAt === undefined ||
            Number.isFinite(config.createdAt))
      ),
  }
}

// Process ids are reused, so a team created before this process started was led by another one.
const isLedBy = (
  claudeProcess: ClaudeProcess,
  pid: number | undefined,
  createdAt: number | undefined
): boolean =>
  pid === claudeProcess.pid &&
  createdAt !== undefined &&
  Number.isFinite(createdAt) &&
  createdAt >= claudeProcess.startedAt

// A missing folder means there are no teams. null when the folder cannot be listed.
const teamDirectories = (): string[] | null => {
  try {
    return readdirSync(teamsDir(), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : null
  }
}

const teamsDir = (): string =>
  join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'teams')

// Absent means no config is there, as after the harness removes the team directory. Unreadable,
// unparseable (a torn read mid-rewrite) or malformed is 'unusable', which is never evidence
// that the team dissolved.
const readTeamConfig = (directory: string): TeamConfig | 'absent' | 'unusable' => {
  const read = readClassified(join(teamsDir(), directory, 'config.json'))
  if (read.kind === 'absent') {
    return 'absent'
  }

  if (read.kind === 'unreadable') {
    return 'unusable'
  }

  try {
    const parsed = JSON.parse(read.content) as TeamConfig | null
    return parsed !== null && Array.isArray(parsed.members) ? parsed : 'unusable'
  } catch {
    return 'unusable'
  }
}

// The members a pid can be read for: the team lead and an in-process member share the lead's own
// process, so neither is scanned (see the top-of-file comment).
const rosterOf = ({ directory, config }: FoundTeam): Roster => ({
  name: config.name,
  members: config.members
    .filter(isPaneMember)
    .map((m) => ({ name: m.name, agentId: m.agentId, joinedAt: m.joinedAt })),
  ...(config.leadProcess?.pid !== undefined &&
  Number.isFinite(config.leadProcess.pid) &&
  config.createdAt !== undefined &&
  Number.isFinite(config.createdAt)
    ? { lead: { pid: config.leadProcess.pid, createdAt: config.createdAt, directory } }
    : {}),
})

const scanRoster = (
  roster: Roster,
  processes: RunningAgent[],
  dissolved: boolean,
  inProcess: InProcessRow[]
): TeammateScan => {
  const pidByAgentId = new Map(processes.map((p) => [p.agentId, p.pid]))
  const memberIds = new Set(roster.members.map((m) => m.agentId))
  return {
    team: roster.name,
    emptyReason: null,
    dissolved,
    members: roster.members.map((m) => ({ ...m, pid: pidByAgentId.get(m.agentId) ?? null })),
    inProcess,
    orphans: processes.filter((p) => p.teamName === roster.name && !memberIds.has(p.agentId)),
  }
}

// One row per member. A member the config lists is known only when the live snapshot has it: once
// the snapshot's owner is gone, a configured member may still be running under a new Claude process
// with no wake mod, so its status is unknown and it is `unsynced`, carrying the stale snapshot's
// agent id and role when it has them. Only a stale-snapshot member the config no longer lists is
// `lost`. The config records `name@team`, which the snapshot carries as `teammateId`. A teammate the
// config records as a pane is no row, even where the snapshot lists it: a snapshot with no
// `paneAgentIds` field was saved with no pane filter and lists them. With no team config there is no
// pane to name, so the snapshot's members stand; the sync saves none then unless `teamsLedBy` was
// complete (the teams folder can be listed, every team config in it is usable, and no config naming
// this process has a `createdAt` that is present but not a finite number).
const inProcessRows = (
  rawSessionId: string,
  configured: { name: string; agentId: string }[],
  panes: PaneRef[] = []
): InProcessRow[] => {
  const snapshot = readInProcessTeam(rawSessionId)
  const live = snapshot !== undefined && isTeamLive(snapshot) ? snapshot : undefined
  const liveMembers = withoutPanes(live?.members ?? [], panes)
  const stale = live === undefined ? withoutPanes(snapshot?.members ?? [], panes) : []
  const rows: InProcessRow[] = [
    ...liveMembers.map((m) => row(m, m.status)),
    ...stale.filter((m) => !configured.some((c) => isConfigured(m, c))).map((m) => row(m, 'lost')),
  ]
  const unsynced: InProcessRow[] = configured
    .filter((c) => !liveMembers.some((m) => isConfigured(m, c)))
    .map((m) => {
      const known = stale.find((s) => isConfigured(s, m))
      return {
        name: m.name,
        teammateId: m.agentId,
        agentId: known?.agentId ?? null,
        role: known?.role ?? null,
        status: 'unsynced',
      }
    })
  return [...rows, ...unsynced]
}

/**
 * The members this session's team config records with any backend but `in-process`: they run as
 * processes of their own and the scan above judges them, but the wake mod's agent list can show them
 * as in-process teammates too. An absent or unrecognized backend counts as a pane member, as in the
 * scan. It maps the scan's own answer (`judgeTeam`): the team's panes when it has a team, empty when
 * it has none (nothing saved, or the team dissolved while `teamsLedBy` is complete), and
 * undefined for every other answer: the team config could not be judged, so which members are panes
 * cannot be told. Those are the scan's `emptyReason`s `config-unusable`, `multiple-teams` and
 * `roster-unusable`, and a dissolved team while `teamsLedBy` is incomplete (the teams folder cannot
 * be listed, a team config in it is unusable, or a config naming this process has a `createdAt`
 * that is present but not a finite number), since the team that replaced it may be one of those.
 */
export const paneMembers = (
  rawSessionId: string,
  claudeProcess: ClaudeProcess
): PaneRef[] | undefined => {
  const judged = judgeTeam(rawSessionId, claudeProcess)
  if (judged.kind === 'team') {
    return panesOf(judged.config.config.members)
  }

  if (judged.kind === 'dissolved') {
    return judged.complete ? [] : undefined
  }

  return judged.reason === 'no-config-no-roster' ? [] : undefined
}

// The members a pid can be read for: every member but the team lead, and any marked in-process.
const isPaneMember = (m: { name: string; backendType?: string }): boolean =>
  m.name !== 'team-lead' && m.backendType !== 'in-process'

const panesOf = (members: { name: string; agentId: string; backendType?: string }[]): PaneRef[] =>
  members.filter(isPaneMember).map((m) => ({ name: m.name, agentId: m.agentId }))

const row = (m: InProcessMember, status: InProcessRow['status']): InProcessRow => ({
  name: m.name,
  teammateId: m.teammateId ?? null,
  agentId: m.agentId,
  role: m.role,
  status,
})

// Written only when it changed, so a poll that finds the same team costs a read, not a write. A
// failed write is warned about and does not fail the live scan it rides on.
const saveRoster = (roster: Roster, rawSessionId: string): void => {
  const content = JSON.stringify(roster, null, 2)
  const existing = readClassified(rosterPath(rawSessionId))
  if (existing.kind === 'content' && existing.content === content) {
    return
  }

  try {
    atomicWrite(rosterPath(rawSessionId), content)
  } catch (error) {
    const reason =
      (error as NodeJS.ErrnoException).code ??
      (error instanceof Error ? error.message : String(error))
    console.error(
      `mailbox: could not save the teammate roster to ${rosterPath(rawSessionId)}: ${reason}`
    )
  }
}

// A failed removal is warned about, like a failed write, and leaves the earlier roster to be reported.
const forgetRoster = (rawSessionId: string): void => {
  try {
    rmSync(rosterPath(rawSessionId), { force: true })
  } catch (error) {
    const reason =
      (error as NodeJS.ErrnoException).code ??
      (error instanceof Error ? error.message : String(error))
    console.error(
      `mailbox: could not remove the earlier teammate roster at ${rosterPath(rawSessionId)}: ${reason}`
    )
  }
}

// Absent means nothing was saved. A read that fails for any other reason, or content that is
// unparseable or not a roster, is 'unusable' — a saved roster that cannot be read is not evidence
// that no team existed.
const loadRoster = (rawSessionId: string): Roster | 'absent' | 'unusable' => {
  const read = readClassified(rosterPath(rawSessionId))
  if (read.kind === 'absent') {
    return 'absent'
  }

  if (read.kind === 'unreadable') {
    return 'unusable'
  }

  try {
    const parsed = JSON.parse(read.content) as unknown
    return isRoster(parsed) ? parsed : 'unusable'
  } catch {
    return 'unusable'
  }
}

// `joinedAt` must be finite: JSON stores Infinity and -Infinity as null, so a roster holding either
// would not load again, and a roster file holding 1e999 by hand loads as unusable. JSON.parse never
// yields NaN.
const isRosterMember = (value: unknown): value is Roster['members'][number] =>
  typeof value === 'object' &&
  value !== null &&
  'name' in value &&
  typeof value.name === 'string' &&
  'agentId' in value &&
  typeof value.agentId === 'string' &&
  'joinedAt' in value &&
  Number.isFinite(value.joinedAt)

const isRosterLead = (value: unknown): value is RosterLead =>
  typeof value === 'object' &&
  value !== null &&
  'pid' in value &&
  Number.isFinite(value.pid) &&
  'createdAt' in value &&
  Number.isFinite(value.createdAt) &&
  'directory' in value &&
  typeof value.directory === 'string'

const isRoster = (value: unknown): value is Roster =>
  typeof value === 'object' &&
  value !== null &&
  'name' in value &&
  typeof value.name === 'string' &&
  'members' in value &&
  Array.isArray(value.members) &&
  value.members.every(isRosterMember) &&
  (!('lead' in value) || isRosterLead(value.lead))

const rosterPath = (rawSessionId: string): string =>
  storePath(sessionGlobalScope(rawSessionId), ROSTER_FILENAME)

// A respawn under the same name has a new joinedAt, so its death reports again.
const deathKey = (death: TeammateStatus): string => `${death.agentId}:${death.joinedAt}`

const ledgerPath = (rawSessionId: string): string =>
  storePath(sessionGlobalScope(rawSessionId), LEDGER_FILENAME)

const neverStartedLedgerPath = (rawSessionId: string): string =>
  storePath(sessionGlobalScope(rawSessionId), NEVER_STARTED_LEDGER_FILENAME)

// Absent or torn ledger = nothing reported yet: a duplicate wake costs one look, a lost wake is
// the indefinite stall this file exists to end.
const loadKeys = (path: string): string[] => {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
    return Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === 'string') : []
  } catch {
    return []
  }
}
