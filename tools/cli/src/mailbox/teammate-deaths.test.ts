import { test, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  chmodSync,
  existsSync,
  symlinkSync,
} from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { spawn, spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sessionGlobalScope, storePath } from '../workflow-store/store.ts'
import type { ClaudeProcess } from '../dashboard/lead.ts'
import { writeInProcessTeam } from '../dashboard/in-process-team.ts'
import { readProcessStart } from '../process-table.ts'
import {
  scanTeammates,
  scanTeammateDeaths,
  recordTeammateDeathsReported,
  formatTeammateDeath,
  scanTeammatesNeverStarted,
  recordTeammatesNeverStartedReported,
  formatTeammateNeverStarted,
  paneMembers,
  parseAgentProcesses,
  SPAWN_GRACE_MS,
  type RunningAgent,
} from './teammate-deaths.ts'

const mainTsPath = fileURLToPath(new URL('../main.ts', import.meta.url))

// storeRoot() is homedir()-relative — override HOME so the ledger never touches a real operator's
// state. The team config lookup separately reads CLAUDE_CONFIG_DIR (or homedir()) — override both
// to the same temp dir and restore both, matching monitor-deaths.test.ts's own per-file fixture
// shape.
let tmpDir: string
let origHome: string | undefined
let origConfigDir: string | undefined

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'teammate-deaths-test-'))
  origHome = process.env.HOME
  process.env.HOME = tmpDir
  origConfigDir = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = tmpDir
})

afterEach(() => {
  if (origHome === undefined) {
    delete process.env.HOME
  } else {
    process.env.HOME = origHome
  }

  if (origConfigDir === undefined) {
    delete process.env.CLAUDE_CONFIG_DIR
  } else {
    process.env.CLAUDE_CONFIG_DIR = origConfigDir
  }

  try {
    rmSync(tmpDir, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
})

const RAW = 'abcdef12-0000-4000-8000-000000000000'
const NOW = 10 * 60_000 + 1_000_000

// Members default to `iterm2` (pane-backed, scannable) unless a test overrides `backendType` to
// exercise an in-process one, an absent one, or an unrecognized one instead. team-lead's own entry
// hardcodes `in-process` here for brevity; real configs often omit it, and the exclusion below
// matches team-lead by name regardless of its backendType.
const writeTeam = (
  rawId: string,
  members: { name: string; agentId: string; joinedAt?: unknown; backendType?: string }[],
  leadSessionId: string = rawId
): void => {
  const dir = join(tmpDir, 'teams', `session-${rawId.slice(0, 8)}`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'config.json'),
    JSON.stringify({
      name: `session-${rawId.slice(0, 8)}`,
      leadSessionId,
      members: [
        {
          name: 'team-lead',
          agentId: `team-lead@session-${rawId.slice(0, 8)}`,
          backendType: 'in-process',
        },
        ...members.map((m) => ({ backendType: 'iterm2', ...m })),
      ],
    })
  )
}

// What the harness does once a team's last teammate exits: the whole team directory goes.
const removeTeam = (rawId: string): void => {
  rmSync(join(tmpDir, 'teams', `session-${rawId.slice(0, 8)}`), { recursive: true, force: true })
}

test('dead: member with no process past the grace window is reported', () => {
  writeTeam(RAW, [{ name: 'impl', agentId: 'impl@session-abcdef12', joinedAt: NOW - 6 * 60_000 }])

  const scan = scanTeammateDeaths(RAW, NOW, [])

  assert.equal(scan.unreported.length, 1)
  assert.equal(scan.unreported[0]!.name, 'impl')
  const message = formatTeammateDeath(scan.unreported[0]!)
  assert.equal(
    message,
    '[team] dead-teammate impl — no process is running for impl@session-abcdef12 ' +
      `(joined ${new Date(NOW - 6 * 60_000).toISOString()}), so nothing can arrive from it; its pane ` +
      'may still be open and SendMessage still reports delivery. If you were waiting on its shutdown ' +
      'acknowledgment, the shutdown is complete — nothing else needed. If you have already ' +
      'replaced it, start nothing new. Otherwise, if its work is unfinished, respawn it, and brief ' +
      "the respawn only after Team Dispatch's process check (step 9) — if the respawn dies too, " +
      'the client needs a restart (usually after an update).'
  )
})

test('in-process: a member past the grace window is not reported dead', () => {
  writeTeam(RAW, [
    {
      name: 'impl',
      agentId: 'impl@session-abcdef12',
      joinedAt: NOW - 6 * 60_000,
      backendType: 'in-process',
    },
    { name: 'other', agentId: 'other@session-abcdef12', joinedAt: NOW - 6 * 60_000 },
  ])

  assert.deepEqual(
    scanTeammates(RAW, [])?.members.map((m) => m.name),
    ['other']
  )
  assert.deepEqual(
    scanTeammateDeaths(RAW, NOW, []).all.map((m) => m.name),
    ['other']
  )
})

test('unknown backendType: absent or unrecognized backendType past the grace window is reported dead', () => {
  writeTeam(RAW, [
    {
      name: 'impl',
      agentId: 'impl@session-abcdef12',
      joinedAt: NOW - 6 * 60_000,
      backendType: undefined,
    },
    {
      name: 'other',
      agentId: 'other@session-abcdef12',
      joinedAt: NOW - 6 * 60_000,
      backendType: 'some-future-backend',
    },
  ])

  const scan = scanTeammateDeaths(RAW, NOW, [])

  assert.equal(scan.unreported.length, 2)
  assert.deepEqual(scan.unreported.map((m) => m.name).sort(), ['impl', 'other'])
})

test('grace: member with no process inside the grace window is not dead', () => {
  writeTeam(RAW, [{ name: 'impl', agentId: 'impl@session-abcdef12', joinedAt: NOW - 60_000 }])

  const scan = scanTeammateDeaths(RAW, NOW, [])

  assert.deepEqual(scan.all, [])
  assert.equal(scanTeammateDeaths(RAW, NOW + 6 * 60_000, []).all.length, 1)
})

test('alive: member with a running process is not dead', () => {
  writeTeam(RAW, [{ name: 'impl', agentId: 'impl@session-abcdef12', joinedAt: NOW - 6 * 60_000 }])
  const processes: RunningAgent[] = [
    { pid: 42, agentId: 'impl@session-abcdef12', teamName: 'session-abcdef12' },
  ]

  const scan = scanTeammateDeaths(RAW, NOW, processes)

  assert.deepEqual(scan.all, [])
  assert.equal(scanTeammates(RAW, processes)?.members[0]?.pid, 42)
})

test('ledger: a reported death is silent; a respawn reports again', () => {
  writeTeam(RAW, [{ name: 'impl', agentId: 'impl@session-abcdef12', joinedAt: NOW - 6 * 60_000 }])
  const first = scanTeammateDeaths(RAW, NOW, [])
  recordTeammateDeathsReported(first.all, RAW)

  const second = scanTeammateDeaths(RAW, NOW, [])
  assert.deepEqual(second.unreported, [])

  writeTeam(RAW, [{ name: 'impl', agentId: 'impl@session-abcdef12', joinedAt: NOW - 7 * 60_000 }])
  const third = scanTeammateDeaths(RAW, NOW, [])
  assert.equal(third.unreported.length, 1)
})

test('orphan: a running process of this team missing from members', () => {
  writeTeam(RAW, [{ name: 'impl', agentId: 'impl@session-abcdef12', joinedAt: NOW - 6 * 60_000 }])
  const processes: RunningAgent[] = [
    { pid: 42, agentId: 'impl@session-abcdef12', teamName: 'session-abcdef12' },
    { pid: 43, agentId: 'ghost@session-abcdef12', teamName: 'session-abcdef12' },
    { pid: 44, agentId: 'other@session-99999999', teamName: 'session-99999999' },
  ]

  const scan = scanTeammates(RAW, processes)

  assert.deepEqual(scan?.orphans, [
    { pid: 43, agentId: 'ghost@session-abcdef12', teamName: 'session-abcdef12' },
  ])
})

test('foreign team: config whose leadSessionId differs is ignored', () => {
  writeTeam(
    RAW,
    [{ name: 'impl', agentId: 'impl@session-abcdef12', joinedAt: NOW - 6 * 60_000 }],
    'someone-else'
  )

  assert.equal(scanTeammates(RAW, [])?.team, null)
  assert.equal(scanTeammates(RAW, [])?.emptyReason, 'config-unusable')
  assert.deepEqual(scanTeammateDeaths(RAW, NOW, []).all, [])
})

test('ps failure: unreadable process table reports nothing', () => {
  writeTeam(RAW, [{ name: 'impl', agentId: 'impl@session-abcdef12', joinedAt: NOW - 6 * 60_000 }])

  const scan = scanTeammateDeaths(RAW, NOW, null)

  assert.deepEqual(scan.all, [])
  assert.equal(scanTeammates(RAW, null), null)
})

test('dissolved: a removed team reports the roster last seen, each member with its process state', () => {
  writeTeam(RAW, [{ name: 'impl', agentId: 'impl@session-abcdef12', joinedAt: NOW - 6 * 60_000 }])
  const live = scanTeammates(RAW, [
    { pid: 42, agentId: 'impl@session-abcdef12', teamName: 'session-abcdef12' },
  ])
  assert.equal(live?.dissolved, false)

  removeTeam(RAW)
  const scan = scanTeammates(RAW, [])

  assert.equal(scan?.team, 'session-abcdef12')
  assert.equal(scan?.dissolved, true)
  assert.deepEqual(scan?.members, [
    { name: 'impl', agentId: 'impl@session-abcdef12', joinedAt: NOW - 6 * 60_000, pid: null },
  ])
})

test('dissolved: the saved roster follows the config as members leave it', () => {
  writeTeam(RAW, [
    { name: 'impl', agentId: 'impl@session-abcdef12', joinedAt: NOW - 6 * 60_000 },
    { name: 'senior', agentId: 'senior@session-abcdef12', joinedAt: NOW - 6 * 60_000 },
  ])
  scanTeammates(RAW, [])
  const saved = JSON.parse(readFileSync(rosterPath(), 'utf8')) as { members: { name: string }[] }
  assert.deepEqual(
    saved.members.map((m) => m.name),
    ['impl', 'senior']
  )
  writeTeam(RAW, [{ name: 'impl', agentId: 'impl@session-abcdef12', joinedAt: NOW - 6 * 60_000 }])
  scanTeammates(RAW, [])

  removeTeam(RAW)

  const scan = scanTeammates(RAW, [])

  assert.equal(scan?.dissolved, true)
  assert.deepEqual(
    scan?.members.map((m) => m.name),
    ['impl']
  )
})

test('dissolved: a member with no process is dead at once, inside the grace window too', () => {
  writeTeam(RAW, [{ name: 'impl', agentId: 'impl@session-abcdef12', joinedAt: NOW - 60_000 }])
  scanTeammates(RAW, [])
  removeTeam(RAW)

  const scan = scanTeammateDeaths(RAW, NOW, [])

  assert.deepEqual(
    scan.unreported.map((m) => m.name),
    ['impl']
  )
})

test('dissolved: a member still running is alive, and a stray process of the team is an orphan', () => {
  writeTeam(RAW, [{ name: 'impl', agentId: 'impl@session-abcdef12', joinedAt: NOW - 6 * 60_000 }])
  scanTeammates(RAW, [])
  removeTeam(RAW)
  const processes: RunningAgent[] = [
    { pid: 42, agentId: 'impl@session-abcdef12', teamName: 'session-abcdef12' },
    { pid: 43, agentId: 'ghost@session-abcdef12', teamName: 'session-abcdef12' },
  ]

  const scan = scanTeammates(RAW, processes)

  assert.equal(scan?.dissolved, true)
  assert.equal(scan?.members[0]?.pid, 42)
  assert.deepEqual(scan?.orphans, [
    { pid: 43, agentId: 'ghost@session-abcdef12', teamName: 'session-abcdef12' },
  ])
  assert.deepEqual(scanTeammateDeaths(RAW, NOW, processes).all, [])
})

test('torn config: a config that fails to parse is not a dissolved team, and no grace-free death follows', () => {
  writeTeam(RAW, [{ name: 'impl', agentId: 'impl@session-abcdef12', joinedAt: NOW - 60_000 }])
  scanTeammates(RAW, [])
  assert.equal(existsSync(rosterPath()), true)
  writeFileSync(join(tmpDir, 'teams', 'session-abcdef12', 'config.json'), '{"name": "sess')

  const scan = scanTeammates(RAW, [])

  assert.equal(scan?.dissolved, false)
  assert.equal(scan?.team, null)
  assert.deepEqual(scanTeammateDeaths(RAW, NOW, []).unreported, [])
})

test('malformed roster: a saved member missing its fields reports no team instead of throwing', () => {
  writeTeam(RAW, [{ name: 'impl', agentId: 'impl@session-abcdef12', joinedAt: NOW - 6 * 60_000 }])
  scanTeammates(RAW, [])
  const rosterFile = storePath(sessionGlobalScope(RAW), 'teammate-roster.json')
  assert.ok(existsSync(rosterFile), rosterFile)
  writeFileSync(
    rosterFile,
    JSON.stringify({ name: 'session-abcdef12', members: [{ name: 'impl' }] })
  )
  removeTeam(RAW)

  const scan = scanTeammates(RAW, [])

  assert.equal(scan?.team, null)
  assert.equal(scan?.emptyReason, 'roster-unusable')
})

test('unloadable roster: a team whose member has an ISO-date joinedAt is found again on the next scan', () => {
  const dated = {
    name: 'dated',
    agentId: 'dated@session-abcdef12',
    joinedAt: new Date(NOW - 60_000).toISOString(),
  }
  writeTeam(RAW, [dated])
  const expected = {
    team: 'session-abcdef12',
    emptyReason: null,
    dissolved: false,
    members: [{ ...dated, pid: null }],
    inProcess: [],
    orphans: [],
  }

  assert.deepEqual(scanTeammates(RAW, []), expected)
  assert.deepEqual(scanTeammates(RAW, []), expected)
})

test('unloadable roster: a team whose member has an overflowing joinedAt is found again on the next scan', () => {
  writeTeam(RAW, [{ name: 'huge', agentId: 'huge@session-abcdef12', joinedAt: 'overflow' }])
  const path = join(tmpDir, 'teams', 'session-abcdef12', 'config.json')
  writeFileSync(path, readFileSync(path, 'utf8').replace('"overflow"', '1e999'))
  const expected = {
    team: 'session-abcdef12',
    emptyReason: null,
    dissolved: false,
    members: [{ name: 'huge', agentId: 'huge@session-abcdef12', joinedAt: Infinity, pid: null }],
    inProcess: [],
    orphans: [],
  }

  assert.deepEqual(scanTeammates(RAW, []), expected)
  assert.deepEqual(scanTeammates(RAW, []), expected)
})

test('unloadable roster: a team whose member has a negatively overflowing joinedAt is found again on the next scan', () => {
  writeTeam(RAW, [{ name: 'tiny', agentId: 'tiny@session-abcdef12', joinedAt: 'overflow' }])
  const path = join(tmpDir, 'teams', 'session-abcdef12', 'config.json')
  writeFileSync(path, readFileSync(path, 'utf8').replace('"overflow"', '-1e999'))
  const expected = {
    team: 'session-abcdef12',
    emptyReason: null,
    dissolved: false,
    members: [{ name: 'tiny', agentId: 'tiny@session-abcdef12', joinedAt: -Infinity, pid: null }],
    inProcess: [],
    orphans: [],
  }

  assert.deepEqual(scanTeammates(RAW, []), expected)
  assert.deepEqual(scanTeammates(RAW, []), expected)
})

test('unusable roster: a saved member whose joinedAt was edited to overflow reports roster-unusable once the team is removed', () => {
  writeTeam(RAW, [{ name: 'impl', agentId: 'impl@session-abcdef12', joinedAt: NOW - 6 * 60_000 }])
  scanTeammates(RAW, [])
  writeFileSync(
    rosterPath(),
    readFileSync(rosterPath(), 'utf8').replace(String(NOW - 6 * 60_000), '1e999')
  )
  removeTeam(RAW)

  const scan = scanTeammates(RAW, [])

  assert.equal(scan?.team, null)
  assert.equal(scan?.emptyReason, 'roster-unusable')
})

test('unsaved roster: a removed team whose roster could not be saved does not report the team saved before it', () => {
  writeTeam(RAW, [{ name: 'impl', agentId: 'impl@session-abcdef12', joinedAt: NOW - 6 * 60_000 }])
  scanTeammates(RAW, [])
  removeTeam(RAW)
  writeTeam(RAW, [
    {
      name: 'dated',
      agentId: 'dated@session-abcdef12',
      joinedAt: new Date(NOW - 60_000).toISOString(),
    },
  ])
  assert.equal(scanTeammates(RAW, [])?.team, 'session-abcdef12')
  removeTeam(RAW)

  const scan = scanTeammates(RAW, [])

  assert.equal(scan?.team, null)
  assert.equal(scan?.emptyReason, 'no-config-no-roster')
})

test('no saved roster: a session that never saw its team still reports no team', () => {
  assert.equal(scanTeammates(RAW, [])?.team, null)
  assert.equal(scanTeammates(RAW, [])?.dissolved, false)
})

// What a teammate's own turn start writes into its lead's turn list (teammate-turns.ts).
const writeStartedTurns = (rawId: string, pids: number[]): void => {
  const path = storePath(sessionGlobalScope(rawId), 'teammate-turns.json')
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(
    path,
    JSON.stringify(
      Object.fromEntries(
        pids.map((pid, i) => [
          `teammate-session-${i}`,
          { label: `t${i}`, pid, startedAt: '2026-11-25T00:00:00.000Z' },
        ])
      )
    )
  )
}

const runningImpl: RunningAgent[] = [
  { pid: 42, agentId: 'impl@session-abcdef12', teamName: 'session-abcdef12' },
]

test('never started: a running member past the grace with no turn is reported once', () => {
  writeTeam(RAW, [{ name: 'impl', agentId: 'impl@session-abcdef12', joinedAt: NOW - 6 * 60_000 }])

  const scan = scanTeammatesNeverStarted(RAW, NOW, runningImpl)

  assert.equal(scan.unreported.length, 1)
  assert.equal(
    formatTeammateNeverStarted(scan.unreported[0]!),
    '[team] teammate-never-started impl — impl@session-abcdef12 has a running process ' +
      `(pid 42, joined ${new Date(NOW - 6 * 60_000).toISOString()}) but has recorded no turn ` +
      'since it joined. If you have had any message from it since you spawned it, it did start ' +
      'and this report is a missed write — ignore it. Otherwise end its process with ' +
      '`kill 42`, then confirm it exited: `kill -0 42` fails once it is gone, so re-check for up ' +
      'to 10 seconds, since a process handling SIGTERM can linger. If it is still running after ' +
      'that, post a board blocker naming the pid. Once it is confirmed gone: if you were ' +
      'waiting on its shutdown acknowledgment, the shutdown is complete — nothing else ' +
      'needed; if you have already replaced it, start nothing new; otherwise, if its work is ' +
      'unfinished, respawn it with the same instructions, and brief the respawn only after Team ' +
      "Dispatch's process check (step 9) — if the respawn is reported teammate-never-started " +
      'too, the client needs a restart.'
  )

  recordTeammatesNeverStartedReported(scan.all, RAW)
  assert.deepEqual(scanTeammatesNeverStarted(RAW, NOW, runningImpl), {
    all: scan.all,
    unreported: [],
  })
})

test('never started: a respawn under the same name reports again', () => {
  writeTeam(RAW, [{ name: 'impl', agentId: 'impl@session-abcdef12', joinedAt: NOW - 6 * 60_000 }])
  recordTeammatesNeverStartedReported(scanTeammatesNeverStarted(RAW, NOW, runningImpl).all, RAW)
  assert.deepEqual(scanTeammatesNeverStarted(RAW, NOW, runningImpl).unreported, [])

  writeTeam(RAW, [{ name: 'impl', agentId: 'impl@session-abcdef12', joinedAt: NOW - 5 * 60_000 }])

  assert.equal(scanTeammatesNeverStarted(RAW, NOW, runningImpl).unreported.length, 1)
})

test('recorded: a running member whose pid has a turn entry is not reported', () => {
  writeTeam(RAW, [{ name: 'impl', agentId: 'impl@session-abcdef12', joinedAt: NOW - 6 * 60_000 }])
  assert.equal(scanTeammatesNeverStarted(RAW, NOW, runningImpl).all.length, 1)
  writeStartedTurns(RAW, [42])

  assert.deepEqual(scanTeammatesNeverStarted(RAW, NOW, runningImpl).all, [])
})

test('recorded: a turn entry for another pid does not count for this member', () => {
  writeTeam(RAW, [{ name: 'impl', agentId: 'impl@session-abcdef12', joinedAt: NOW - 6 * 60_000 }])
  writeStartedTurns(RAW, [41])

  assert.equal(scanTeammatesNeverStarted(RAW, NOW, runningImpl).all.length, 1)
  assert.deepEqual(scanTeammatesNeverStarted(RAW, NOW, [{ ...runningImpl[0]!, pid: 41 }]).all, [])
})

test('never started: inside the grace window is not reported', () => {
  writeTeam(RAW, [
    { name: 'impl', agentId: 'impl@session-abcdef12', joinedAt: NOW - SPAWN_GRACE_MS + 1 },
  ])

  assert.deepEqual(scanTeammatesNeverStarted(RAW, NOW, runningImpl).all, [])
  assert.equal(scanTeammatesNeverStarted(RAW, NOW + 1, runningImpl).all.length, 1)
})

test('never started: exactly at the grace boundary is reported', () => {
  writeTeam(RAW, [
    { name: 'impl', agentId: 'impl@session-abcdef12', joinedAt: NOW - SPAWN_GRACE_MS },
  ])

  assert.equal(scanTeammatesNeverStarted(RAW, NOW, runningImpl).all.length, 1)
})

test('never started: a member with a missing or ISO-date joinedAt is not reported', () => {
  const members = [
    { name: 'impl', agentId: 'impl@session-abcdef12', joinedAt: NOW - 6 * 60_000 },
    {
      name: 'dated',
      agentId: 'dated@session-abcdef12',
      joinedAt: new Date(NOW - 60_000).toISOString(),
    },
    { name: 'undated', agentId: 'undated@session-abcdef12' },
  ]
  writeTeam(RAW, members)
  const running = members.map(({ agentId }, i) => ({
    pid: 42 + i,
    agentId,
    teamName: 'session-abcdef12',
  }))

  const reported = scanTeammatesNeverStarted(RAW, NOW, running).all

  assert.deepEqual(
    reported.map((m) => m.name),
    ['impl']
  )
})

test('never started: a member with no process is left to the dead-teammate report', () => {
  writeTeam(RAW, [{ name: 'impl', agentId: 'impl@session-abcdef12', joinedAt: NOW - 6 * 60_000 }])

  assert.deepEqual(scanTeammatesNeverStarted(RAW, NOW, []).all, [])
  assert.equal(scanTeammatesNeverStarted(RAW, NOW, runningImpl).all.length, 1)
})

test('never started: an unreadable turn list reports nothing', () => {
  writeTeam(RAW, [{ name: 'impl', agentId: 'impl@session-abcdef12', joinedAt: NOW - 6 * 60_000 }])
  assert.equal(scanTeammatesNeverStarted(RAW, NOW, runningImpl).all.length, 1)
  mkdirSync(storePath(sessionGlobalScope(RAW), 'teammate-turns.json'), { recursive: true })

  assert.deepEqual(scanTeammatesNeverStarted(RAW, NOW, runningImpl).all, [])
})

test('never started: a malformed turn list reports nothing', () => {
  writeTeam(RAW, [{ name: 'impl', agentId: 'impl@session-abcdef12', joinedAt: NOW - 6 * 60_000 }])
  assert.equal(scanTeammatesNeverStarted(RAW, NOW, runningImpl).all.length, 1)
  const path = storePath(sessionGlobalScope(RAW), 'teammate-turns.json')
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify({ 'teammate-session-0': { label: 't0' } }))

  assert.deepEqual(scanTeammatesNeverStarted(RAW, NOW, runningImpl).all, [])
})

test('argv: only the full teammate flag triple parses', () => {
  const psOutput = [
    '  101 /Users/x/.local/share/claude/versions/2.1.282 --agent-id impl-375@session-4a6e3605 --agent-name impl-375 --team-name session-4a6e3605 --agent-color blue',
    '  102 node tools/cli/src/main.ts review-ledger senior shutdown --ticket FLOW-1 --round 2 --agent-id impl-375@session-4a6e3605',
  ].join('\n')

  assert.deepEqual(parseAgentProcesses(psOutput), [
    { pid: 101, agentId: 'impl-375@session-4a6e3605', teamName: 'session-4a6e3605' },
  ])
})

test('argv: flag order does not matter', () => {
  const psOutput =
    '  101 /path/claude --team-name session-4a6e3605 --agent-name impl-375 --agent-id impl-375@session-4a6e3605'

  assert.deepEqual(parseAgentProcesses(psOutput), [
    { pid: 101, agentId: 'impl-375@session-4a6e3605', teamName: 'session-4a6e3605' },
  ])
})

const runTeammatesCli = (
  envOverrides: Record<string, string | undefined>
): { stdout: string; stderr: string; status: number | null } => {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) {
      delete env[key]
    } else {
      env[key] = value
    }
  }

  const result = spawnSync(
    process.execPath,
    ['--experimental-transform-types', mainTsPath, 'mailbox', 'teammates'],
    { encoding: 'utf8', env, timeout: 30_000 }
  )
  return { stdout: result.stdout, stderr: result.stderr, status: result.status }
}

test('CLI: mailbox teammates prints JSON and exits 0 for a matching team', () => {
  writeTeam(RAW, [implMember])

  assert.deepEqual(runTeammatesCli(cliEnv()), { stdout: scanJson(false), stderr: '', status: 0 })
})

const cliEnv = (): Record<string, string> => ({
  HOME: tmpDir,
  CLAUDE_CONFIG_DIR: tmpDir,
  CLAUDE_CODE_SESSION_ID: RAW,
  NODE_NO_WARNINGS: '1',
})

const implMember = { name: 'impl', agentId: 'impl@session-abcdef12', joinedAt: NOW - 6 * 60_000 }

test('CLI: mailbox check reports a running teammate with no recorded turn, then prints nothing on the next run', async () => {
  const child = spawn(
    process.execPath,
    [
      '-e',
      'setInterval(() => {}, 1000)',
      '--',
      '--agent-id',
      'impl@session-abcdef12',
      '--agent-name',
      'impl',
      '--team-name',
      'session-abcdef12',
    ],
    { stdio: 'ignore' }
  )
  try {
    const member = {
      name: 'impl',
      agentId: 'impl@session-abcdef12',
      joinedAt: Date.now() - 6 * 60_000,
    }
    writeTeam(RAW, [member])
    const runCheck = () => {
      const result = spawnSync(
        process.execPath,
        ['--experimental-transform-types', mainTsPath, 'mailbox', 'check', '--session', RAW],
        { encoding: 'utf8', env: { ...process.env, ...cliEnv() }, timeout: 30_000 }
      )
      return { stdout: result.stdout, stderr: result.stderr, status: result.status }
    }
    const reportedKeys = (): unknown =>
      JSON.parse(
        readFileSync(
          storePath(sessionGlobalScope(RAW), 'teammate-never-started-reported.json'),
          'utf8'
        )
      )

    assert.deepEqual(runCheck(), {
      stdout: `${formatTeammateNeverStarted({ ...member, pid: child.pid! })}\n`,
      stderr: '',
      status: 0,
    })
    assert.deepEqual(reportedKeys(), [`${member.agentId}:${member.joinedAt}`])

    assert.deepEqual(runCheck(), { stdout: '', stderr: '', status: 0 })
  } finally {
    child.kill()
  }
})

const scanJson = (dissolved: boolean): string =>
  `${JSON.stringify(
    {
      team: 'session-abcdef12',
      emptyReason: null,
      dissolved,
      members: [{ ...implMember, pid: null }],
      inProcess: [],
      orphans: [],
    },
    null,
    2
  )}\n`

test('CLI: mailbox teammates exits 0 with dissolved true once the team directory is gone', () => {
  writeTeam(RAW, [implMember])
  const first = runTeammatesCli(cliEnv())
  assert.deepEqual(first, { stdout: scanJson(false), stderr: '', status: 0 })

  removeTeam(RAW)

  assert.deepEqual(runTeammatesCli(cliEnv()), { stdout: scanJson(true), stderr: '', status: 0 })
})

test('CLI: mailbox teammates warns on stderr naming the roster path when the roster cannot be saved, and still exits 0', () => {
  writeTeam(RAW, [implMember])
  assert.deepEqual(runTeammatesCli(cliEnv()), { stdout: scanJson(false), stderr: '', status: 0 })
  const savedAt = storePath(sessionGlobalScope(RAW), 'teammate-roster.json')
  // A link to a missing target reads as no saved roster, and its directory cannot be made.
  rmSync(dirname(savedAt), { recursive: true })
  symlinkSync(join(tmpDir, 'missing'), dirname(savedAt))

  assert.deepEqual(runTeammatesCli(cliEnv()), {
    stdout: scanJson(false),
    stderr: `mailbox: could not save the teammate roster to ${savedAt}: ENOENT\n`,
    status: 0,
  })
})

test(
  'CLI: mailbox teammates warns on stderr naming the roster path when an earlier roster cannot be removed, and still exits 0',
  {
    skip:
      process.getuid?.() === 0 && 'root ignores directory permissions, so the removal cannot fail',
  },
  () => {
    writeTeam(RAW, [implMember])
    assert.deepEqual(runTeammatesCli(cliEnv()), { stdout: scanJson(false), stderr: '', status: 0 })
    const savedAt = storePath(sessionGlobalScope(RAW), 'teammate-roster.json')
    removeTeam(RAW)
    const dated = {
      name: 'dated',
      agentId: 'dated@session-abcdef12',
      joinedAt: new Date(NOW - 60_000).toISOString(),
    }
    writeTeam(RAW, [dated])
    chmodSync(dirname(savedAt), 0o500)
    try {
      assert.deepEqual(runTeammatesCli(cliEnv()), {
        stdout: `${JSON.stringify(
          {
            team: 'session-abcdef12',
            emptyReason: null,
            dissolved: false,
            members: [{ ...dated, pid: null }],
            inProcess: [],
            orphans: [],
          },
          null,
          2
        )}\n`,
        stderr: `mailbox: could not remove the earlier teammate roster at ${savedAt}: EACCES\n`,
        status: 0,
      })
    } finally {
      chmodSync(dirname(savedAt), 0o700)
    }
  }
)

test('CLI: mailbox teammates exits 1 naming the unusable config when a saved roster exists beside a torn config', () => {
  writeTeam(RAW, [implMember])
  assert.deepEqual(runTeammatesCli(cliEnv()), { stdout: scanJson(false), stderr: '', status: 0 })
  assert.equal(existsSync(rosterPath()), true)
  writeFileSync(join(tmpDir, 'teams', 'session-abcdef12', 'config.json'), '{"name": "sess')

  assert.deepEqual(runTeammatesCli(cliEnv()), {
    stdout: '',
    stderr:
      "mailbox teammates: the teams folder or a team config could not be read or is malformed, or this session's team config is another session's, or this session's saved team still has a config but this session's Claude process is not known to lead it\n",
    status: 1,
  })
})

const rosterUnusableStderr =
  'mailbox teammates: no team could be identified for this session, and its saved roster is unreadable or malformed\n'

test('CLI: mailbox teammates exits 1 naming the unusable roster when the saved roster cannot be read', () => {
  writeTeam(RAW, [implMember])
  assert.deepEqual(runTeammatesCli(cliEnv()), { stdout: scanJson(false), stderr: '', status: 0 })
  const savedAt = storePath(sessionGlobalScope(RAW), 'teammate-roster.json')
  rmSync(savedAt)
  mkdirSync(savedAt)
  removeTeam(RAW)

  assert.deepEqual(runTeammatesCli(cliEnv()), {
    stdout: '',
    stderr: rosterUnusableStderr,
    status: 1,
  })
})

test('CLI: mailbox teammates exits 1 naming the unusable roster when the saved roster parses but is malformed', () => {
  writeTeam(RAW, [implMember])
  assert.deepEqual(runTeammatesCli(cliEnv()), { stdout: scanJson(false), stderr: '', status: 0 })
  writeFileSync(
    storePath(sessionGlobalScope(RAW), 'teammate-roster.json'),
    JSON.stringify({ name: 'session-abcdef12', members: [{ name: 'impl' }] })
  )
  removeTeam(RAW)

  assert.deepEqual(runTeammatesCli(cliEnv()), {
    stdout: '',
    stderr: rosterUnusableStderr,
    status: 1,
  })
})

test('CLI: mailbox teammates exits 2 with no session id', () => {
  assert.deepEqual(runTeammatesCli({ ...cliEnv(), CLAUDE_CODE_SESSION_ID: undefined }), {
    stdout: '',
    stderr: 'mailbox teammates: no session id: pass --session or set CLAUDE_CODE_SESSION_ID\n',
    status: 2,
  })
})

test('CLI: mailbox teammates exits 1 with no team config and no saved roster', () => {
  assert.deepEqual(runTeammatesCli(cliEnv()), {
    stdout: '',
    stderr: 'mailbox teammates: no team config for this session, and no roster saved from one\n',
    status: 1,
  })
})

test('CLI: mailbox teammates exits 1 when the process table cannot be read', () => {
  writeTeam(RAW, [{ name: 'impl', agentId: 'impl@session-abcdef12', joinedAt: NOW - 6 * 60_000 }])
  const fakeBinDir = mkdtempSync(join(tmpdir(), 'teammate-deaths-fakebin-'))
  writeFileSync(join(fakeBinDir, 'ps'), '#!/bin/sh\nexit 1\n')
  chmodSync(join(fakeBinDir, 'ps'), 0o755)

  const result = runTeammatesCli({
    ...cliEnv(),
    PATH: `${fakeBinDir}:${process.env.PATH ?? ''}`,
  })

  assert.deepEqual(result, {
    stdout: '',
    stderr: unreadableProcessStderr,
    status: 1,
  })
})

const unreadableProcessStderr =
  'mailbox teammates: could not read the process table or the start time of the Claude process above this command\n'

for (const [outcome, startRead] of [
  ['fails', 'exit 1'],
  ['gives no valid date', 'echo "not a date"'],
]) {
  test(`CLI: mailbox teammates exits 1 when the start-time read ${outcome}`, () => {
    writeTeam(RAW, [implMember])
    const fakeBinDir = mkdtempSync(join(tmpdir(), 'teammate-deaths-fakebin-'))
    const startReads = join(fakeBinDir, 'start-reads')
    // Its parent is the CLI, so the first table makes the CLI its own Claude process. The scan's
    // table is read and empty.
    writeFileSync(
      join(fakeBinDir, 'ps'),
      `#!/bin/sh
case "$*" in
  *lstart=*) echo "$*" >> "${startReads}"; ${startRead} ;;
  *ppid=*) echo "$PPID 1 claude" ;;
esac
`
    )
    chmodSync(join(fakeBinDir, 'ps'), 0o755)

    const result = runTeammatesCli({
      ...cliEnv(),
      PATH: `${fakeBinDir}:${process.env.PATH ?? ''}`,
    })

    assert.deepEqual(result, { stdout: '', stderr: unreadableProcessStderr, status: 1 })
    assert.match(readFileSync(startReads, 'utf8'), /^-o lstart= -p \d+\n$/)
  })
}

const staleMember = {
  name: 'stale',
  agentId: 'stale@session-abcdef12',
  joinedAt: NOW - 6 * 60_000,
}

const LIVE_LEAD_ID = '99999999-0000-4000-8000-000000000000'
const CLAUDE: ClaudeProcess = { pid: 4242, startedAt: NOW - 60 * 60_000 }

const liveMember = {
  name: 'live',
  agentId: 'live@session-99999999',
  joinedAt: NOW - 6 * 60_000,
}

// A team under `leadSessionId`, by default an id other than the session's, naming CLAUDE as its
// lead process unless `leadPid` names another.
const writeLiveTeam = (
  createdAt: number,
  leadSessionId: string = LIVE_LEAD_ID,
  leadPid: number = CLAUDE.pid
): void => {
  const name = `session-${leadSessionId.slice(0, 8)}`
  const dir = join(tmpDir, 'teams', name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'config.json'),
    JSON.stringify({
      name,
      leadSessionId,
      createdAt,
      leadProcess: { pid: leadPid },
      members: [{ backendType: 'iterm2', ...liveMember }],
    })
  )
}

// The script runs under a process named `claude`: it writes each team naming itself as the lead,
// then runs the real `mailbox` command as its child. `ambient` is that command's
// CLAUDE_CODE_SESSION_ID, null for unset.
const runUnderClaude = (
  command: 'check' | 'teammates',
  teams: { leadSessionId: string; members: object[] }[],
  ambient: string | null = RAW
): { stdout: string; stderr: string; status: number | null } => {
  const env: NodeJS.ProcessEnv = { ...process.env, ...cliEnv() }
  if (ambient === null) {
    delete env.CLAUDE_CODE_SESSION_ID
  } else {
    env.CLAUDE_CODE_SESSION_ID = ambient
  }

  const script = `
    const { mkdirSync, writeFileSync } = require('node:fs')
    const { spawnSync } = require('node:child_process')
    for (const team of ${JSON.stringify(teams)}) {
      const name = 'session-' + team.leadSessionId.slice(0, 8)
      const dir = process.env.CLAUDE_CONFIG_DIR + '/teams/' + name
      mkdirSync(dir, { recursive: true })
      writeFileSync(dir + '/config.json', JSON.stringify({
        ...team,
        name,
        createdAt: Date.now(),
        leadProcess: { pid: process.pid },
      }))
    }
    const run = spawnSync(
      process.execPath,
      ['--experimental-transform-types', ${JSON.stringify(mainTsPath)}, 'mailbox', '${command}', '--session', '${RAW}'],
      { encoding: 'utf8', timeout: 20000 }
    )
    process.stdout.write(run.stdout)
    process.stderr.write(run.stderr)
    process.exitCode = run.status ?? 1
  `

  const result = spawnSync(process.execPath, ['-e', script], {
    argv0: 'claude',
    encoding: 'utf8',
    env,
    timeout: 30_000,
  })
  return { stdout: result.stdout, stderr: result.stderr, status: result.status }
}

test('resumed session: mailbox check reports the dead teammate of the team its claude process leads', () => {
  writeTeam(RAW, [{ ...staleMember, joinedAt: Date.now() - 6 * 60_000 }])
  const member = { ...liveMember, joinedAt: Date.now() - 6 * 60_000 }

  const result = runUnderClaude('check', [
    { leadSessionId: LIVE_LEAD_ID, members: [{ backendType: 'iterm2', ...member }] },
  ])

  assert.deepEqual(result, {
    stdout: `${formatTeammateDeath({ ...member, pid: null })}\n`,
    stderr: '',
    status: 0,
  })
})

test('resumed session: mailbox teammates prints why two led teams stop the check', () => {
  const result = runUnderClaude('teammates', [
    { leadSessionId: LIVE_LEAD_ID, members: [] },
    { leadSessionId: '88888888-0000-4000-8000-000000000000', members: [] },
  ])

  assert.deepEqual(result, {
    stdout: '',
    stderr:
      "mailbox teammates: more than one team names this session's Claude process as its lead\n",
    status: 1,
  })
})

test('resumed session: a removed live team reports its saved roster, not the stale team', () => {
  writeTeam(RAW, [staleMember])
  writeLiveTeam(CLAUDE.startedAt)
  scanTeammates(RAW, [], CLAUDE)
  removeTeam(LIVE_LEAD_ID)

  assert.deepEqual(scanTeammates(RAW, [], CLAUDE), {
    team: 'session-99999999',
    emptyReason: null,
    dissolved: true,
    members: [{ ...liveMember, pid: null }],
    inProcess: [],
    orphans: [],
  })
})

test('resumed session: a torn live config is unusable until it reads again', () => {
  writeTeam(RAW, [staleMember])
  writeLiveTeam(CLAUDE.startedAt)
  scanTeammates(RAW, [], CLAUDE)
  assert.equal(existsSync(rosterPath()), true)
  writeFileSync(join(tmpDir, 'teams', 'session-99999999', 'config.json'), '{"name": "sess')

  const torn = scanTeammates(RAW, [], CLAUDE)

  assert.equal(torn?.emptyReason, 'config-unusable')
  assert.equal(torn?.dissolved, false)
  writeLiveTeam(CLAUDE.startedAt)
  assert.equal(scanTeammates(RAW, [], CLAUDE)?.team, 'session-99999999')
})

test('resumed session: a team created before this claude process started is not its own', () => {
  writeTeam(RAW, [staleMember])
  writeLiveTeam(CLAUDE.startedAt - 1)

  assert.equal(scanTeammates(RAW, [], CLAUDE)?.team, 'session-abcdef12')
})

test('resumed session: two teams naming this claude process report no team and save no roster', () => {
  writeTeam(RAW, [staleMember])
  writeLiveTeam(CLAUDE.startedAt)
  writeLiveTeam(CLAUDE.startedAt, '88888888-0000-4000-8000-000000000000')

  assert.equal(scanTeammates(RAW, [], CLAUDE)?.emptyReason, 'multiple-teams')
  assert.equal(existsSync(storePath(sessionGlobalScope(RAW), 'teammate-roster.json')), false)
})

test('null lead: a team config whose leadProcess is null is read by session id', () => {
  writeTeam(RAW, [staleMember])
  const path = join(tmpDir, 'teams', 'session-abcdef12', 'config.json')
  const config = JSON.parse(readFileSync(path, 'utf8')) as object
  writeFileSync(path, JSON.stringify({ ...config, createdAt: NOW, leadProcess: null }))

  assert.deepEqual(scanTeammates(RAW, [], CLAUDE), {
    team: 'session-abcdef12',
    emptyReason: null,
    dissolved: false,
    members: [{ ...staleMember, pid: null }],
    inProcess: [],
    orphans: [],
  })
})

const rosterPath = (): string => storePath(sessionGlobalScope(RAW), 'teammate-roster.json')

const writeTornLiveTeam = (): void => {
  writeLiveTeam(CLAUDE.startedAt)
  writeFileSync(join(tmpDir, 'teams', 'session-99999999', 'config.json'), '{"name": "sess')
}

const assertUnusable = (): void => {
  const scan = scanTeammates(RAW, [], CLAUDE)

  assert.deepEqual(
    { emptyReason: scan?.emptyReason, dissolved: scan?.dissolved },
    { emptyReason: 'config-unusable', dissolved: false }
  )
}

test('torn config, no saved roster: the readable stale team is not used', () => {
  writeTeam(RAW, [staleMember])
  writeTornLiveTeam()

  assertUnusable()
  assert.equal(existsSync(rosterPath()), false)
})

test('torn config, stale saved roster: the stale team is not used again', () => {
  writeTeam(RAW, [staleMember])
  scanTeammates(RAW, [], CLAUDE)
  const savedRoster = readFileSync(rosterPath(), 'utf8')
  writeTornLiveTeam()

  assertUnusable()
  assert.equal(readFileSync(rosterPath(), 'utf8'), savedRoster)
})

test('torn config, stale team removed: the old roster is not reported as dissolved', () => {
  writeTeam(RAW, [staleMember])
  scanTeammates(RAW, [], CLAUDE)
  const savedRoster = readFileSync(rosterPath(), 'utf8')
  writeTornLiveTeam()
  removeTeam(RAW)

  assertUnusable()
  assert.equal(readFileSync(rosterPath(), 'utf8'), savedRoster)
})

test('stray file in the teams folder: the session id team is still read', () => {
  writeTeam(RAW, [staleMember])
  writeFileSync(join(tmpDir, 'teams', '.DS_Store'), 'stray')

  assert.equal(scanTeammates(RAW, [], CLAUDE)?.team, 'session-abcdef12')
})

const writeUnrelatedTornTeam = (): void => {
  const dir = join(tmpDir, 'teams', 'session-77777777')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'config.json'), '{"name": "sess')
}

test('unrelated torn config: a led team that is gone still reports its saved roster', () => {
  writeLiveTeam(CLAUDE.startedAt)
  scanTeammates(RAW, [], CLAUDE)
  removeTeam(LIVE_LEAD_ID)
  writeUnrelatedTornTeam()

  assert.deepEqual(scanTeammates(RAW, [], CLAUDE), {
    team: 'session-99999999',
    emptyReason: null,
    dissolved: true,
    members: [{ ...liveMember, pid: null }],
    inProcess: [],
    orphans: [],
  })
})

test('paneMembers judges a gone team from one read of the teams: a config torn on that read leaves it unjudged', () => {
  writeLiveTeam(CLAUDE.startedAt)
  scanTeammates(RAW, [], CLAUDE)
  removeTeam(LIVE_LEAD_ID)
  writeUnrelatedTornTeam()
  const tornPath = join(tmpDir, 'teams', 'session-77777777', 'config.json')
  const nodeFs = createRequire(import.meta.url)('node:fs')
  const realRead = nodeFs.readFileSync
  let reads = 0
  // The config is whole from its second read on, so only a second listing of the teams would see it so.
  mock.method(nodeFs, 'readFileSync', (path: unknown, ...rest: unknown[]) =>
    path === tornPath && ++reads > 1
      ? '{"name":"session-77777777","members":[]}'
      : realRead.call(nodeFs, path, ...rest)
  )
  syncBuiltinESMExports()

  try {
    assert.equal(paneMembers(RAW, CLAUDE), undefined)
  } finally {
    mock.restoreAll()
    syncBuiltinESMExports()
  }
})

test('unrelated torn config: the matching live team is still read', () => {
  writeLiveTeam(CLAUDE.startedAt)
  writeUnrelatedTornTeam()

  assert.deepEqual(scanTeammates(RAW, [], CLAUDE), {
    team: 'session-99999999',
    emptyReason: null,
    dissolved: false,
    members: [{ ...liveMember, pid: null }],
    inProcess: [],
    orphans: [],
  })
})

test(
  'unreadable teams folder: the session id team is not read and no roster is saved',
  { skip: process.getuid?.() === 0 && 'root ignores mode bits, so the folder stays listable' },
  () => {
    writeTeam(RAW, [staleMember])
    const teams = join(tmpDir, 'teams')
    chmodSync(teams, 0o111)

    try {
      assert.equal(scanTeammates(RAW, [], CLAUDE)?.emptyReason, 'config-unusable')
      assert.equal(existsSync(storePath(sessionGlobalScope(RAW), 'teammate-roster.json')), false)
    } finally {
      chmodSync(teams, 0o755)
    }
  }
)

// The live teammate as the process table shows it, spawned while LIVE_LEAD_ID was its lead's id.
const spawnedUnderLiveLead = (): RunningAgent[] =>
  parseAgentProcesses(
    `  42 /path/claude --agent-id ${liveMember.agentId} --agent-name live ` +
      `--team-name session-99999999 --parent-session-id ${LIVE_LEAD_ID}`
  )

test('later session id: a turn recorded under the parent session of a teammate still counts', () => {
  writeLiveTeam(CLAUDE.startedAt)
  assert.deepEqual(scanTeammatesNeverStarted(RAW, NOW, spawnedUnderLiveLead(), CLAUDE).all, [
    { ...liveMember, pid: 42 },
  ])
  writeStartedTurns(LIVE_LEAD_ID, [42])

  assert.deepEqual(scanTeammatesNeverStarted(RAW, NOW, spawnedUnderLiveLead(), CLAUDE).all, [])
})

test('later session id: a pid missing from the parent turn list is reported though this list holds it', () => {
  writeLiveTeam(CLAUDE.startedAt)
  writeStartedTurns(LIVE_LEAD_ID, [41])
  writeStartedTurns(RAW, [42])

  assert.deepEqual(scanTeammatesNeverStarted(RAW, NOW, spawnedUnderLiveLead(), CLAUDE).all, [
    { ...liveMember, pid: 42 },
  ])
  const listed = [{ ...spawnedUnderLiveLead()[0]!, pid: 41 }]
  assert.deepEqual(scanTeammatesNeverStarted(RAW, NOW, listed, CLAUDE).all, [])
})

test('later session id: an unreadable parent turn list reports nothing', () => {
  writeLiveTeam(CLAUDE.startedAt)
  assert.deepEqual(scanTeammatesNeverStarted(RAW, NOW, spawnedUnderLiveLead(), CLAUDE).all, [
    { ...liveMember, pid: 42 },
  ])
  mkdirSync(storePath(sessionGlobalScope(LIVE_LEAD_ID), 'teammate-turns.json'), {
    recursive: true,
  })

  assert.deepEqual(scanTeammatesNeverStarted(RAW, NOW, spawnedUnderLiveLead(), CLAUDE).all, [])
})

// The session id's own team, and the team the calling Claude process leads, each with one member
// that has no process.
const runBesideLedTeam = (
  command: 'check' | 'teammates',
  ambient: string | null
): {
  named: typeof staleMember
  led: typeof liveMember
  result: ReturnType<typeof runUnderClaude>
} => {
  const named = { ...staleMember, joinedAt: Date.now() - 6 * 60_000 }
  const led = { ...liveMember, joinedAt: Date.now() - 6 * 60_000 }
  writeTeam(RAW, [named])
  const result = runUnderClaude(
    command,
    [{ leadSessionId: LIVE_LEAD_ID, members: [{ backendType: 'iterm2', ...led }] }],
    ambient
  )
  return { named, led, result }
}

const deathReport = (member: typeof staleMember): ReturnType<typeof runUnderClaude> => ({
  stdout: `${formatTeammateDeath({ ...member, pid: null })}\n`,
  stderr: '',
  status: 0,
})

const savedRosterTeam = (): string =>
  (JSON.parse(readFileSync(rosterPath(), 'utf8')) as { name: string }).name

const scanOutput = (team: string, member: typeof staleMember): object => ({
  team,
  emptyReason: null,
  dissolved: false,
  members: [{ ...member, pid: null }],
  inProcess: [],
  orphans: [],
})

test('another session: mailbox check --session reads the named session team, not the caller one', () => {
  const { named, result } = runBesideLedTeam('check', LIVE_LEAD_ID)

  assert.deepEqual(result, deathReport(named))
  assert.equal(savedRosterTeam(), 'session-abcdef12')
})

test('another session: mailbox teammates --session reads the named session team, not the caller one', () => {
  const { named, result } = runBesideLedTeam('teammates', LIVE_LEAD_ID)

  assert.deepEqual(result, {
    stdout: `${JSON.stringify(scanOutput('session-abcdef12', named), null, 2)}\n`,
    stderr: '',
    status: 0,
  })
  assert.equal(savedRosterTeam(), 'session-abcdef12')
})

test('wake call: mailbox check with no session variable reads the team its claude process leads', () => {
  const { led, result } = runBesideLedTeam('check', null)

  assert.deepEqual(result, deathReport(led))
})

test('own session: mailbox teammates with the session variable equal to --session reads the led team', () => {
  const { led, result } = runBesideLedTeam('teammates', RAW)

  assert.deepEqual(result, {
    stdout: `${JSON.stringify(scanOutput('session-99999999', led), null, 2)}\n`,
    stderr: '',
    status: 0,
  })
})

test('no Claude process: only a newer team replaces a roster saved from another directory', () => {
  writeTeam(RAW, [staleMember])
  writeLiveTeam(CLAUDE.startedAt)
  scanTeammates(RAW, [], CLAUDE)
  const savedRoster = readFileSync(rosterPath(), 'utf8')

  assert.equal(scanTeammates(RAW, [])?.team, 'session-abcdef12')
  assert.equal(readFileSync(rosterPath(), 'utf8'), savedRoster)

  removeTeam(LIVE_LEAD_ID)
  assert.deepEqual(scanTeammates(RAW, [], CLAUDE), {
    team: 'session-99999999',
    emptyReason: null,
    dissolved: true,
    members: [{ ...liveMember, pid: null }],
    inProcess: [],
    orphans: [],
  })

  writeLiveTeam(CLAUDE.startedAt + 1, RAW)
  scanTeammates(RAW, [])
  assert.equal(savedRosterTeam(), 'session-abcdef12')
})

test('no Claude process: a changed roster of the saved team is still saved', () => {
  writeLiveTeam(CLAUDE.startedAt, RAW)
  scanTeammates(RAW, [], CLAUDE)
  assert.equal(existsSync(rosterPath()), true)
  writeTeam(RAW, [staleMember])
  scanTeammates(RAW, [])

  const saved = JSON.parse(readFileSync(rosterPath(), 'utf8')) as { members: object[] }
  assert.deepEqual(saved.members, [staleMember])
})

test('no Claude process: a team that is not newer leaves a roster saved from another directory', () => {
  writeLiveTeam(CLAUDE.startedAt)
  scanTeammates(RAW, [], CLAUDE)
  const savedRoster = readFileSync(rosterPath(), 'utf8')

  writeLiveTeam(CLAUDE.startedAt - 1, RAW)
  assert.equal(scanTeammates(RAW, [])?.team, 'session-abcdef12')
  assert.equal(readFileSync(rosterPath(), 'utf8'), savedRoster)

  writeLiveTeam(CLAUDE.startedAt, RAW)
  assert.equal(scanTeammates(RAW, [])?.team, 'session-abcdef12')
  assert.equal(readFileSync(rosterPath(), 'utf8'), savedRoster)
})

const savedTeamInUseScan = {
  team: null,
  emptyReason: 'config-unusable',
  dissolved: false,
  members: [],
  inProcess: [],
  orphans: [],
}

const laterClaude = { pid: CLAUDE.pid + 1, startedAt: NOW }

const liveMemberProcess = {
  pid: 51,
  agentId: liveMember.agentId,
  teamName: 'session-99999999',
}

// The roster is saved from the team CLAUDE leads, no team is under the session id, and `next`
// scans: a process that does not lead that team, or none.
const assertUsedOnlyOnceRemoved = (next: ClaudeProcess | undefined): void => {
  writeLiveTeam(CLAUDE.startedAt)
  scanTeammates(RAW, [], CLAUDE)
  assert.equal(savedRosterTeam(), 'session-99999999')
  const savedRoster = readFileSync(rosterPath(), 'utf8')
  const unsaved = { pid: 52, agentId: 'unsaved@session-99999999', teamName: 'session-99999999' }
  const running = [liveMemberProcess, unsaved]
  const dead = { ...liveMember, pid: null }
  const graceEnd = liveMember.joinedAt + SPAWN_GRACE_MS
  const deathsAt = (now: number): ReturnType<typeof scanTeammateDeaths> =>
    scanTeammateDeaths(RAW, now, [], next)

  assert.deepEqual(scanTeammates(RAW, running, next), savedTeamInUseScan)
  assert.deepEqual(deathsAt(graceEnd), { all: [], unreported: [] })
  assert.equal(readFileSync(rosterPath(), 'utf8'), savedRoster)

  removeTeam(LIVE_LEAD_ID)
  assert.deepEqual(scanTeammates(RAW, running, next), {
    team: 'session-99999999',
    emptyReason: null,
    dissolved: true,
    members: [{ ...liveMember, pid: liveMemberProcess.pid }],
    inProcess: [],
    orphans: [unsaved],
  })
  assert.deepEqual(deathsAt(graceEnd - 1), { all: [dead], unreported: [dead] })
}

test('later process: a saved team is used only once its config is gone', () => {
  assertUsedOnlyOnceRemoved(laterClaude)
})

test('no Claude process: a saved team is used only once its config is gone', () => {
  assertUsedOnlyOnceRemoved(undefined)
})

test('no Claude process: a saved team whose config is torn is not used', () => {
  writeLiveTeam(CLAUDE.startedAt)
  scanTeammates(RAW, [], CLAUDE)
  assert.equal(savedRosterTeam(), 'session-99999999')
  writeTornLiveTeam()

  assert.deepEqual(scanTeammates(RAW, []), savedTeamInUseScan)
})

test('later process: a saved team whose folder holds another lead config is not used', () => {
  writeLiveTeam(CLAUDE.startedAt)
  scanTeammates(RAW, [], CLAUDE)
  assert.equal(savedRosterTeam(), 'session-99999999')
  writeLiveTeam(NOW, LIVE_LEAD_ID, laterClaude.pid + 1)

  assert.deepEqual(scanTeammates(RAW, [liveMemberProcess], laterClaude), savedTeamInUseScan)
})

const damagedRoster = '{"name": "sess'

const writeDamagedRoster = (): void => {
  mkdirSync(dirname(rosterPath()), { recursive: true })
  writeFileSync(rosterPath(), damagedRoster)
}

// The live team was scanned and then removed, its saved roster is damaged, and the old team is
// still under the session id.
const assertOldTeamNotUsed = (claudeProcess?: ClaudeProcess): void => {
  writeTeam(RAW, [staleMember])
  writeLiveTeam(CLAUDE.startedAt)
  scanTeammates(RAW, [], CLAUDE)
  removeTeam(LIVE_LEAD_ID)
  writeDamagedRoster()

  assert.deepEqual(scanTeammates(RAW, [], claudeProcess), {
    team: null,
    emptyReason: 'roster-unusable',
    dissolved: false,
    members: [],
    inProcess: [],
    orphans: [],
  })
  assert.equal(readFileSync(rosterPath(), 'utf8'), damagedRoster)
}

test('unusable roster: under a Claude process the old team is not used', () => {
  assertOldTeamNotUsed(CLAUDE)
})

test('unusable roster: without a Claude process the old team is not used', () => {
  assertOldTeamNotUsed()
})

test('unusable roster: under a Claude process a torn team config is reported ahead of it', () => {
  writeTeam(RAW, [staleMember])
  writeTornLiveTeam()
  writeDamagedRoster()

  assertUnusable()
})

// A saved roster that is well formed apart from `lead`.
const writeRosterWithLead = (lead: unknown): void => {
  mkdirSync(dirname(rosterPath()), { recursive: true })
  writeFileSync(
    rosterPath(),
    JSON.stringify({ name: 'session-99999999', members: [liveMember], lead })
  )
}

const savedLead = { pid: CLAUDE.pid, createdAt: CLAUDE.startedAt, directory: 'session-99999999' }

test('malformed lead: a saved lead that is not an object makes the roster unusable', () => {
  writeRosterWithLead(savedLead.directory)

  assert.equal(scanTeammates(RAW, [], CLAUDE)?.emptyReason, 'roster-unusable')
})

test('malformed lead: a pid that is not a number makes the roster unusable', () => {
  writeRosterWithLead({ ...savedLead, pid: String(savedLead.pid) })

  assert.equal(scanTeammates(RAW, [], CLAUDE)?.emptyReason, 'roster-unusable')
})

test('malformed lead: a createdAt that is not a number makes the roster unusable', () => {
  writeRosterWithLead({ ...savedLead, createdAt: String(savedLead.createdAt) })

  assert.equal(scanTeammates(RAW, [], CLAUDE)?.emptyReason, 'roster-unusable')
})

test('malformed lead: a directory that is not a string makes the roster unusable', () => {
  writeRosterWithLead({ ...savedLead, directory: 99999999 })

  assert.equal(scanTeammates(RAW, [], CLAUDE)?.emptyReason, 'roster-unusable')
})

const writeSessionTeamWithLead = (pid: unknown, createdAt: unknown): void => {
  writeTeam(RAW, [staleMember])
  const path = join(tmpDir, 'teams', 'session-abcdef12', 'config.json')
  const config = JSON.parse(readFileSync(path, 'utf8')) as object
  writeFileSync(path, JSON.stringify({ ...config, createdAt, leadProcess: { pid } }))
}

test('unchecked config lead: a text pid in the team config leaves the next scan its team', () => {
  writeSessionTeamWithLead(String(CLAUDE.pid), NOW)
  scanTeammates(RAW, [], CLAUDE)
  assert.equal(existsSync(rosterPath()), true)

  assert.equal(scanTeammates(RAW, [], CLAUDE)?.team, 'session-abcdef12')
})

test('unchecked config lead: a null createdAt in the team config leaves the next scan its team', () => {
  writeSessionTeamWithLead(CLAUDE.pid + 1, null)
  scanTeammates(RAW, [], CLAUDE)
  assert.equal(existsSync(rosterPath()), true)

  assert.equal(scanTeammates(RAW, [], CLAUDE)?.team, 'session-abcdef12')
})

const startedClaude: ClaudeProcess = { pid: CLAUDE.pid, startedAt: NOW - 60_000 }

// The old team under the session id, beside a team naming the Claude process.
const writeTeamsWithCreationTime = (createdAt: unknown): void => {
  writeTeam(RAW, [staleMember])
  writeLiveTeam(startedClaude.startedAt)
  const path = join(tmpDir, 'teams', 'session-99999999', 'config.json')
  const config = JSON.parse(readFileSync(path, 'utf8')) as object
  writeFileSync(path, JSON.stringify({ ...config, createdAt }))
}

test('unreadable creation time: a numeric string createdAt on the team naming this process is unusable', () => {
  writeTeamsWithCreationTime(String(NOW))

  assert.equal(scanTeammates(RAW, [], startedClaude)?.emptyReason, 'config-unusable')
  assert.equal(existsSync(rosterPath()), false)
})

test('unreadable creation time: a null createdAt on the team naming this process is unusable', () => {
  writeTeamsWithCreationTime(null)

  assert.equal(scanTeammates(RAW, [], startedClaude)?.emptyReason, 'config-unusable')
  assert.equal(existsSync(rosterPath()), false)
})

// The numbers are JSON text, since JSON.stringify turns Infinity into null.
const setConfigNumbers = (directory: string, pid: string, createdAt: string): void => {
  const path = join(tmpDir, 'teams', directory, 'config.json')
  const config = JSON.parse(readFileSync(path, 'utf8')) as object
  const text = JSON.stringify({ ...config, createdAt: 'time', leadProcess: { pid: 'process' } })
  writeFileSync(path, text.replace('"time"', createdAt).replace('"process"', pid))
}

test('unreadable creation time: an overflowing createdAt on the team naming this process is unusable', () => {
  writeTeamsWithCreationTime(null)
  setConfigNumbers('session-99999999', String(CLAUDE.pid), '1e999')

  assert.equal(scanTeammates(RAW, [], startedClaude)?.emptyReason, 'config-unusable')
  assert.equal(existsSync(rosterPath()), false)
})

test('unreadable creation time: a negative overflowing createdAt on this process team is unusable', () => {
  writeTeamsWithCreationTime(null)
  setConfigNumbers('session-99999999', String(CLAUDE.pid), '-1e999')

  assert.equal(scanTeammates(RAW, [], startedClaude)?.emptyReason, 'config-unusable')
  assert.equal(existsSync(rosterPath()), false)
})

test('unchecked config lead: an overflowing createdAt in the team config leaves the next scan its team', () => {
  writeTeam(RAW, [staleMember])
  setConfigNumbers('session-abcdef12', String(CLAUDE.pid + 1), '1e999')
  scanTeammates(RAW, [], CLAUDE)
  assert.equal(existsSync(rosterPath()), true)

  assert.equal(scanTeammates(RAW, [], CLAUDE)?.team, 'session-abcdef12')
})

test('unchecked config lead: an overflowing pid in the team config leaves the next scan its team', () => {
  writeTeam(RAW, [staleMember])
  setConfigNumbers('session-abcdef12', '1e999', String(NOW))
  scanTeammates(RAW, [], CLAUDE)
  assert.equal(existsSync(rosterPath()), true)

  assert.equal(scanTeammates(RAW, [], CLAUDE)?.team, 'session-abcdef12')
})

const saveLiveRoster = (): string => {
  writeLiveTeam(CLAUDE.startedAt)
  scanTeammates(RAW, [], CLAUDE)
  return readFileSync(rosterPath(), 'utf8')
}

test('unreadable newer team: a numeric string createdAt leaves a roster saved from another directory', () => {
  const savedRoster = saveLiveRoster()
  writeSessionTeamWithLead(CLAUDE.pid, String(NOW))

  assert.equal(scanTeammates(RAW, [])?.team, 'session-abcdef12')
  assert.equal(readFileSync(rosterPath(), 'utf8'), savedRoster)
})

test('unreadable newer team: an overflowing createdAt leaves a roster saved from another directory', () => {
  const savedRoster = saveLiveRoster()
  writeTeam(RAW, [staleMember])
  setConfigNumbers('session-abcdef12', String(CLAUDE.pid), '1e999')

  assert.equal(scanTeammates(RAW, [])?.team, 'session-abcdef12')
  assert.equal(readFileSync(rosterPath(), 'utf8'), savedRoster)
})

const writeRosterWithLeadNumbers = (pid: string, createdAt: string): string => {
  writeRosterWithLead({ ...savedLead, pid: 'process', createdAt: 'time' })
  const text = readFileSync(rosterPath(), 'utf8')
    .replace('"process"', pid)
    .replace('"time"', createdAt)
  writeFileSync(rosterPath(), text)
  return text
}

const assertUnusableRosterKept = (roster: string): void => {
  writeTeam(RAW, [staleMember])

  assert.equal(scanTeammates(RAW, [], startedClaude)?.emptyReason, 'roster-unusable')
  assert.equal(readFileSync(rosterPath(), 'utf8'), roster)
}

test('overflowing saved lead: a createdAt too large to hold makes the roster unusable', () => {
  assertUnusableRosterKept(writeRosterWithLeadNumbers(String(CLAUDE.pid), '1e999'))
})

test('overflowing saved lead: a pid too large to hold makes the roster unusable', () => {
  assertUnusableRosterKept(writeRosterWithLeadNumbers('1e999', String(NOW)))
})

const snapshotMember = {
  agentId: 'amate-0123456789abcdef',
  teammateId: 'mate@session-abcdef12',
  name: 'mate',
  role: 'workflow:implementer',
  status: 'running' as const,
}

const mateConfigured = {
  name: 'mate',
  agentId: 'mate@session-abcdef12',
  joinedAt: NOW - 6 * 60_000,
  backendType: 'in-process',
}

const liveOwner = (): ClaudeProcess => ({
  pid: process.pid,
  startedAt: readProcessStart(process.pid)!,
})

test('teammates lists a live snapshot’s in-process members with their status', () => {
  writeTeam(RAW, [mateConfigured])
  writeInProcessTeam(RAW, { owner: liveOwner(), seq: 1, members: [snapshotMember], reports: [] })

  const scan = scanTeammates(RAW, [])

  assert.deepEqual(scan?.inProcess, [
    {
      name: 'mate',
      teammateId: 'mate@session-abcdef12',
      agentId: 'amate-0123456789abcdef',
      role: 'workflow:implementer',
      status: 'running',
    },
  ])
  assert.deepEqual(scan?.members, [])
})

test('a pane teammate the wake mod lists gets no in-process row, and an in-process one still does', () => {
  const pane = {
    agentId: 'apane-0123456789abcdef',
    teammateId: 'pane@session-abcdef12',
    name: 'pane',
    role: 'workflow:implementer',
    status: 'running' as const,
  }
  writeTeam(RAW, [
    mateConfigured,
    {
      name: 'pane',
      agentId: 'pane@session-abcdef12',
      joinedAt: NOW - 6 * 60_000,
      backendType: 'tmux',
    },
  ])
  writeInProcessTeam(RAW, {
    owner: liveOwner(),
    seq: 1,
    members: [snapshotMember, pane],
    reports: [],
  })

  assert.deepEqual(
    scanTeammates(RAW, [])?.inProcess.map((r) => r.name),
    ['mate']
  )
})

test('paneMembers names every member the config records with a backend other than in-process', () => {
  writeTeam(RAW, [
    mateConfigured,
    { name: 'a', agentId: 'a@session-abcdef12', joinedAt: NOW, backendType: 'tmux' },
    { name: 'b', agentId: 'b@session-abcdef12', joinedAt: NOW, backendType: 'iterm2' },
    { name: 'c', agentId: 'c@session-abcdef12', joinedAt: NOW, backendType: undefined },
    { name: 'd', agentId: 'd@session-abcdef12', joinedAt: NOW, backendType: 'something-new' },
  ])

  assert.deepEqual(
    paneMembers(RAW, liveOwner())?.map((m) => m.name),
    ['a', 'b', 'c', 'd']
  )
})

test('a live member without a teammateId is the configured member of its name, in one row', () => {
  writeTeam(RAW, [mateConfigured])
  writeInProcessTeam(RAW, {
    owner: liveOwner(),
    seq: 1,
    members: [{ ...snapshotMember, teammateId: undefined }],
    reports: [],
  })

  assert.deepEqual(scanTeammates(RAW, [])?.inProcess, [
    {
      name: 'mate',
      teammateId: null,
      agentId: 'amate-0123456789abcdef',
      role: 'workflow:implementer',
      status: 'running',
    },
  ])
})

const writeGoneOwnerSnapshot = (): void => {
  const owner = liveOwner()
  writeInProcessTeam(RAW, {
    owner: { ...owner, startedAt: owner.startedAt - 1000 },
    seq: 1,
    members: [snapshotMember],
    reports: [],
  })
}

test('a snapshot from a gone owner lists its members as lost', () => {
  writeTeam(RAW, [])
  writeGoneOwnerSnapshot()

  assert.deepEqual(scanTeammates(RAW, [])?.inProcess, [
    {
      name: 'mate',
      teammateId: 'mate@session-abcdef12',
      agentId: 'amate-0123456789abcdef',
      role: 'workflow:implementer',
      status: 'lost',
    },
  ])
})

test('a configured member whose snapshot owner is gone is unsynced, once, with the stale snapshot’s agent id and role', () => {
  writeTeam(RAW, [mateConfigured])
  writeGoneOwnerSnapshot()

  assert.deepEqual(runTeammatesCli(cliEnv()), {
    stdout: `${JSON.stringify(
      {
        team: 'session-abcdef12',
        emptyReason: null,
        dissolved: false,
        members: [],
        inProcess: [
          {
            name: 'mate',
            teammateId: 'mate@session-abcdef12',
            agentId: 'amate-0123456789abcdef',
            role: 'workflow:implementer',
            status: 'unsynced',
          },
        ],
        orphans: [],
      },
      null,
      2
    )}\n`,
    stderr:
      'mailbox teammates: the team config lists in-process members that the wake mod has not reported from this Claude process; their status is unknown\n',
    status: 1,
  })
})

test('an in-process member in the config with no live snapshot row is unsynced, and runTeammates exits 1', () => {
  writeTeam(RAW, [mateConfigured])

  assert.deepEqual(runTeammatesCli(cliEnv()), {
    stdout: `${JSON.stringify(
      {
        team: 'session-abcdef12',
        emptyReason: null,
        dissolved: false,
        members: [],
        inProcess: [
          {
            name: 'mate',
            teammateId: 'mate@session-abcdef12',
            agentId: null,
            role: null,
            status: 'unsynced',
          },
        ],
        orphans: [],
      },
      null,
      2
    )}\n`,
    stderr:
      'mailbox teammates: the team config lists in-process members that the wake mod has not reported from this Claude process; their status is unknown\n',
    status: 1,
  })
})

test('the team-lead entry marked in-process is not listed', () => {
  writeTeam(RAW, [])

  assert.deepEqual(scanTeammates(RAW, [])?.inProcess, [])
})
