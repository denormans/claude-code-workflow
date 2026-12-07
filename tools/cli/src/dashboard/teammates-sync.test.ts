import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  busyInProcessLabels,
  deliveredReportIds,
  readInProcessTeam,
  takeInProcessReports,
  writeInProcessTeam,
  type InProcessMember,
  type InProcessReport,
  type InProcessStatus,
  type PaneRef,
} from './in-process-team.ts'
import { runTeammatesSync, syncInProcessTeam } from './teammates-sync.ts'
import { busyTeammateLabels, leadStopped, leadTurnFinished } from './teammate-turns.ts'
import { upsertRegistryNode } from './registry.ts'
import { readProcessStart } from '../process-table.ts'
import { claimLockWithin, releaseLockAt } from '../pr-monitor/lock.ts'
import { sessionGlobalScope, storePath } from '../workflow-store/store.ts'

let tmpDir: string
let homeDir: string
let leadId: string
const saved: Record<string, string | undefined> = {}
const ENV_KEYS = ['AI_WORKFLOW_APP_BIN', 'HOME'] as const
const SHELL = { type: 'shell', label: 'pnpm test' }
const OWNER = { pid: process.pid, startedAt: readProcessStart(process.pid)! }
const DEAD_OWNER = { pid: process.pid, startedAt: OWNER.startedAt - 1000 }
const FINISHED_CALL = 'session turn --id lead-leaf --outcome finished --message=done'

beforeEach(() => {
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k]
  }

  tmpDir = mkdtempSync(join(tmpdir(), 'teammates-sync-test-'))
  homeDir = mkdtempSync(join(tmpdir(), 'teammates-sync-test-home-'))
  process.env.HOME = homeDir
  process.env.AI_WORKFLOW_APP_BIN = writeLoggingStub()
  leadId = `lead-session-${Math.floor(Math.random() * 1e9)}`
  upsertRegistryNode(leadId, {
    internalId: 'lead-leaf',
    externalId: `${leadId}_0123abcd`,
    key: null,
    parentId: null,
  })
})

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) {
      delete process.env[k]
    } else {
      process.env[k] = saved[k]
    }
  }

  rmSync(tmpDir, { recursive: true, force: true })
  rmSync(homeDir, { recursive: true, force: true })
})

test('a running in-process member withholds the lead’s wait and its idle sync restores it', () => {
  leadStopped(leadId, [SHELL])

  sync(1, [member('mate', 'running')])
  sync(2, [member('mate', 'idle')])

  const wait = `session wait --id lead-leaf --tasks ${JSON.stringify([SHELL])}`
  assert.deepEqual(readCalls(), [wait, 'session wait --id lead-leaf --clear', wait])
})

test('a running in-process member keeps the finished outcome withheld until it goes idle', () => {
  sync(1, [member('mate', 'running')])
  leadTurnFinished(leadId, 'done')

  assert.deepEqual(readCalls(), [])

  sync(2, [member('mate', 'idle')])

  assert.deepEqual(readCalls(), [FINISHED_CALL])
})

test('busyTeammateLabels lists a running in-process member', () => {
  sync(1, [member('mate', 'running'), member('other', 'idle')])

  assert.deepEqual(busyTeammateLabels(leadId), ['mate'])
})

test('a snapshot whose owner start time differs counts no one busy', () => {
  sync(1, [member('mate', 'running')], DEAD_OWNER)

  assert.deepEqual(busyTeammateLabels(leadId), [])
})

test('an older or equal seq from the same owner changes nothing', () => {
  sync(5, [member('mate', 'running')])
  sync(5, [member('mate', 'idle')])
  sync(4, [member('mate', 'idle')])

  assert.deepEqual(busyTeammateLabels(leadId), ['mate'])
  assert.equal(readInProcessTeam(leadId)?.seq, 5)
  assert.equal(readInProcessTeam(leadId)?.members[0]?.status, 'running')
})

test('a sync from a new owner replaces the snapshot whatever its seq', () => {
  sync(9, [member('mate', 'running')], DEAD_OWNER)
  sync(1, [member('mate', 'idle')])

  assert.deepEqual(busyTeammateLabels(leadId), [])
  assert.deepEqual(takeReports(), [])
  assert.deepEqual(readInProcessTeam(leadId)?.owner, OWNER)
  assert.equal(readInProcessTeam(leadId)?.seq, 1)
})

test('a member that leaves unplanned is reported stopped, once', () => {
  sync(1, [member('mate', 'idle')])
  sync(2, [])

  const reports = takeReports()
  assert.equal(reports.length, 1)
  assert.equal(reports[0]?.kind, 'stopped')
  assert.equal(reports[0]?.name, 'mate')
  assert.deepEqual(takeReports(), [])
})

test('a member with a shutdown request that leaves is reported shutdown, once', () => {
  sync(1, [{ ...member('mate', 'idle'), shutdownRequested: true }])
  sync(2, [member('mate', 'idle')])
  sync(3, [])

  const reports = takeReports()
  assert.equal(reports.length, 1)
  assert.equal(reports[0]?.kind, 'shutdown')
  assert.equal(reports[0]?.name, 'mate')
  assert.deepEqual(takeReports(), [])
  assert.deepEqual(readInProcessTeam(leadId)?.members, [])
  assert.equal(readInProcessTeam(leadId)?.seq, 3)
})

test('a departure saved while the reports lock is held is delivered once, after the lock is free', () => {
  sync(1, [member('mate', 'idle')])
  const lockPath = storePath(sessionGlobalScope(leadId), 'in-process-reports.lock')
  assert.equal(claimLockWithin(lockPath, 'test holder', 1_000, 20), true)
  const silenced = process.stderr.write
  process.stderr.write = () => true
  try {
    assert.equal(sync(2, []), 'saved')
  } finally {
    process.stderr.write = silenced
    releaseLockAt(lockPath)
  }

  const first = takeReports()
  assert.equal(first.length, 1)
  assert.equal(first[0]?.kind, 'stopped')
  assert.equal(first[0]?.name, 'mate')
  assert.deepEqual(takeReports(), [])
})

test('an undelivered report survives a sync from a new owner, and a delivered one is dropped', () => {
  sync(1, [member('mate', 'idle')])
  sync(2, [])
  sync(3, [member('other', 'idle')], DEAD_OWNER)

  assert.deepEqual(
    readInProcessTeam(leadId)?.reports.map((entry) => entry.id),
    [`2:${member('mate', 'idle').agentId}:stopped`]
  )
  assert.equal(takeReports().length, 1)

  sync(4, [member('other', 'idle')])
  assert.deepEqual(readInProcessTeam(leadId)?.reports, [])
  assert.deepEqual(takeReports(), [])
})

test('a pane member the sync is told about is never saved or reported, and an in-process one is', () => {
  const pane = { ...member('pane', 'idle'), teammateId: 'pane@session-x' }
  const mate = { ...member('mate', 'idle'), teammateId: 'mate@session-x' }
  const panes = [{ name: 'pane', agentId: 'pane@session-x' }]
  const run = (seq: number, members: InProcessMember[]): string =>
    syncInProcessTeam(
      leadId,
      OWNER,
      { seq, members, shutdownRequested: [pane.agentId, mate.agentId], shutdownWithdrawn: [] },
      undefined,
      panes
    )

  run(1, [pane, mate])

  assert.deepEqual(
    readInProcessTeam(leadId)?.members.map((m) => m.name),
    ['mate']
  )

  run(2, [])

  const reports = takeReports()
  assert.equal(reports.length, 1)
  assert.equal(reports[0]?.name, 'mate')
  assert.equal(reports[0]?.kind, 'shutdown')
})

test('a pane the saved snapshot still lists is dropped, not reported as having left', () => {
  const pane = { ...member('pane', 'idle'), teammateId: 'pane@session-x' }
  const mate = { ...member('mate', 'idle'), teammateId: 'mate@session-x' }
  writeInProcessTeam(leadId, { owner: OWNER, seq: 1, members: [pane, mate], reports: [] })

  const result = syncInProcessTeam(
    leadId,
    OWNER,
    { seq: 2, members: [mate], shutdownRequested: [], shutdownWithdrawn: [] },
    undefined,
    [{ name: 'pane', agentId: 'pane@session-x' }]
  )

  assert.equal(result, 'saved')
  assert.deepEqual(
    readInProcessTeam(leadId)?.members.map((m) => m.name),
    ['mate']
  )
  assert.deepEqual(takeReports(), [])
})

test('a teammate that ran as a pane stays out of the view after the config forgets it', () => {
  const pane = { ...member('pane', 'running'), teammateId: 'pane@session-x' }
  const mate = { ...member('mate', 'idle'), teammateId: 'mate@session-x' }
  const run = (seq: number, members: InProcessMember[], panes: PaneRef[]): string =>
    syncInProcessTeam(
      leadId,
      OWNER,
      { seq, members, shutdownRequested: [pane.agentId], shutdownWithdrawn: [] },
      undefined,
      panes
    )

  run(1, [pane, mate], [{ name: 'pane', agentId: 'pane@session-x' }])
  run(2, [pane, mate], [])

  assert.deepEqual(
    readInProcessTeam(leadId)?.members.map((m) => m.name),
    ['mate']
  )
  assert.deepEqual(busyInProcessLabels(leadId), [])

  run(3, [], [])

  assert.deepEqual(
    takeReports().map((report) => report.name),
    ['mate']
  )
})

test('a later teammate that reuses a departed pane’s name is listed, busy and reported', () => {
  const pane = { ...member('impl', 'running'), teammateId: 'impl@session-x' }
  const reused = {
    ...member('impl', 'running'),
    agentId: 'aimpl-second-0123456789abcdef',
    teammateId: 'impl@session-x',
  }
  const run = (seq: number, members: InProcessMember[], panes: PaneRef[]): string =>
    syncInProcessTeam(
      leadId,
      OWNER,
      { seq, members, shutdownRequested: [], shutdownWithdrawn: [] },
      undefined,
      panes
    )

  run(1, [pane], [{ name: 'impl', agentId: 'impl@session-x' }])
  run(2, [pane], [])

  assert.deepEqual(readInProcessTeam(leadId)?.members, [])

  run(3, [reused], [])

  assert.deepEqual(
    readInProcessTeam(leadId)?.members.map((m) => m.agentId),
    [reused.agentId]
  )
  assert.deepEqual(busyInProcessLabels(leadId), ['impl'])

  run(4, [], [])

  assert.deepEqual(
    takeReports().map((report) => [report.name, report.agentId]),
    [['impl', reused.agentId]]
  )
})

test('a member whose agent id is in shutdownRequested is reported shutdown when it leaves, and a new one of the same name does not inherit it', () => {
  const first = member('proof-a', 'idle')
  const second = { ...first, agentId: 'aproof-a-second-0123456789abcdef' }
  sync(1, [first])
  sync(2, [], OWNER, [first.agentId])

  const planned = takeReports()
  assert.equal(planned.length, 1)
  assert.equal(planned[0]?.kind, 'shutdown')
  assert.equal(planned[0]?.agentId, first.agentId)
  assert.deepEqual(readInProcessTeam(leadId)?.members, [])

  sync(3, [second])
  sync(4, [])

  const reports = takeReports()
  assert.equal(reports.length, 1)
  assert.equal(reports[0]?.kind, 'stopped')
  assert.equal(reports[0]?.agentId, second.agentId)
})

test('a withdrawn shutdown request is unmarked, so the member leaving later is reported stopped', () => {
  const planned = { ...member('mate', 'idle'), shutdownRequested: true }
  sync(1, [planned])
  sync(2, [member('mate', 'idle')], OWNER, [], [planned.agentId])
  sync(3, [])

  const reports = takeReports()
  assert.equal(reports.length, 1)
  assert.equal(reports[0]?.kind, 'stopped')
  assert.equal(reports[0]?.agentId, planned.agentId)
})

test('each failure token is reported once, whatever the member status is when it arrives', () => {
  const withTokens = (status: InProcessStatus, failedSeqs?: number[]) => ({
    ...member('mate', status),
    ...(failedSeqs === undefined ? {} : { failedSeqs }),
  })
  sync(1, [withTokens('running')])
  assert.deepEqual(takeReports(), [])

  sync(2, [withTokens('running', [100])])
  const first = takeReports()
  assert.equal(first.length, 1)
  assert.equal(first[0]?.kind, 'failed')
  assert.equal(first[0]?.id, `100:${member('mate', 'idle').agentId}:failed`)

  sync(3, [withTokens('running', [100])])
  assert.deepEqual(takeReports(), [])

  sync(4, [withTokens('failed')])
  assert.deepEqual(takeReports(), [])

  sync(5, [withTokens('failed', [200])])
  const second = takeReports()
  assert.equal(second.length, 1)
  assert.equal(second[0]?.id, `200:${member('mate', 'idle').agentId}:failed`)
})

test('a member that already holds a token reports only the token that is new', () => {
  const withTokens = (name: string, failedSeqs: number[]) => ({
    ...member(name, 'running'),
    failedSeqs,
  })
  const added = withTokens('added', [100])
  const swapped = withTokens('swapped', [100])
  sync(1, [added, swapped])
  assert.equal(takeReports().length, 2)

  sync(2, [
    { ...added, failedSeqs: [100, 200] },
    { ...swapped, failedSeqs: [200] },
  ])
  assert.deepEqual(
    takeReports()
      .map((entry) => entry.id)
      .sort(),
    [`200:${added.agentId}:failed`, `200:${swapped.agentId}:failed`].sort()
  )
})

test('a token a saved sync carried is never reported twice, whatever order the later syncs read it in', () => {
  const withTokens = (failedSeqs?: number[]) => ({
    ...member('mate', 'running'),
    ...(failedSeqs === undefined ? {} : { failedSeqs }),
  })
  const mateId = member('mate', 'running').agentId
  sync(1, [withTokens([100])])
  sync(2, [withTokens()])
  sync(3, [withTokens([100])])
  assert.deepEqual(
    readInProcessTeam(leadId)?.reports.map((entry) => entry.id),
    [`100:${mateId}:failed`]
  )
  assert.equal(takeReports().length, 1)

  sync(4, [withTokens()])
  sync(5, [withTokens([100])])
  assert.deepEqual(takeReports(), [])
  sync(6, [withTokens()])
  assert.deepEqual(takeReports(), [])
  sync(7, [withTokens([100])])
  assert.deepEqual(takeReports(), [])
})

test('a token delivered before a sync that lacks it and a sync that resends it is not reported again', () => {
  const withTokens = (failedSeqs?: number[]) => ({
    ...member('mate', 'running'),
    ...(failedSeqs === undefined ? {} : { failedSeqs }),
  })
  sync(1, [withTokens([100])])
  assert.equal(takeReports().length, 1)

  sync(2, [withTokens()])
  assert.deepEqual(takeReports(), [])
  sync(3, [withTokens([100])])
  assert.deepEqual(readInProcessTeam(leadId)?.reports, [])
  assert.deepEqual(takeReports(), [])
})

test('two copies of one report in the outbox are printed once', () => {
  const entry = {
    id: `100:${member('mate', 'idle').agentId}:failed`,
    agentId: member('mate', 'idle').agentId,
    name: 'mate',
    role: 'workflow:implementer',
    kind: 'failed' as const,
    at: '2026-12-05T00:00:00.000Z',
  }
  sync(1, [member('mate', 'running')])
  const team = readInProcessTeam(leadId)!
  writeInProcessTeam(leadId, { ...team, reports: [entry, entry] })

  assert.equal(takeReports().length, 1)
  assert.deepEqual(takeReports(), [])
})

const SEQ = 1_796_000_000_000
const OLD_TOKEN = SEQ - 1_200_000

const failedWith = (...failedSeqs: number[]) => ({ ...member('mate', 'running'), failedSeqs })
const failedIds = (): string[] =>
  takeReports()
    .filter((entry) => entry.kind === 'failed')
    .map((entry) => entry.id)

test('a token first saved long after its turn ended is not reported again by a stale sync that resends it', () => {
  const id = (token: number) => `${token}:${member('mate', 'running').agentId}:failed`
  sync(SEQ, [failedWith(OLD_TOKEN)])
  assert.deepEqual(failedIds(), [id(OLD_TOKEN)])

  sync(SEQ + 1, [member('mate', 'running')])
  assert.deepEqual(failedIds(), [])
  assert.equal(readInProcessTeam(leadId)?.reports.length, 0)
  assert.deepEqual([...deliveredReportIds(leadId)], [])

  sync(SEQ + 2, [failedWith(OLD_TOKEN)])
  assert.deepEqual(failedIds(), [])

  sync(SEQ + 3, [failedWith(SEQ + 2)])
  assert.deepEqual(failedIds(), [id(SEQ + 2)])
})

test('a failure token reported before its member departed is not reported when a stale sync lists the member again', () => {
  sync(SEQ, [failedWith(OLD_TOKEN)])
  assert.equal(failedIds().length, 1)

  sync(SEQ + 1, [])
  assert.deepEqual(
    takeReports().map((entry) => entry.kind),
    ['stopped']
  )

  sync(SEQ + 2, [failedWith(OLD_TOKEN)])
  assert.deepEqual(failedIds(), [])
})

test('an agent id that names an inherited property has its first failure reported, once', () => {
  for (const [index, agentId] of ['constructor', '__proto__'].entries()) {
    const base = SEQ + index * 10
    const first = { ...failedWith(base - 1_000), agentId }
    sync(base, [first])
    assert.deepEqual(failedIds(), [`${base - 1_000}:${agentId}:failed`])

    sync(base + 1, [first])
    assert.deepEqual(failedIds(), [])

    sync(base + 2, [{ ...first, failedSeqs: [base + 1] }])
    assert.deepEqual(failedIds(), [`${base + 1}:${agentId}:failed`])
  }
})

test('an unreadable snapshot leaves the delivered ids alone, so a delivered report is not printed again', () => {
  sync(SEQ, [failedWith(SEQ - 1_000)])
  assert.equal(failedIds().length, 1)
  const team = readInProcessTeam(leadId)!
  assert.equal(team.reports.length, 1)

  writeFileSync(storePath(sessionGlobalScope(leadId), 'in-process-team.json'), '{ not json')
  assert.deepEqual(takeReports(), [])
  assert.equal(deliveredReportIds(leadId).size, 1)

  writeInProcessTeam(leadId, team)
  assert.deepEqual(takeReports(), [])
})

test('the delivered ids are pruned back to the reports still in the snapshot', () => {
  sync(SEQ, [failedWith(SEQ - 1_000)])
  assert.equal(failedIds().length, 1)
  assert.equal(deliveredReportIds(leadId).size, 1)

  sync(SEQ + 1, [member('mate', 'running')])
  assert.deepEqual(takeReports(), [])
  assert.equal(deliveredReportIds(leadId).size, 0)
})

test('a failed member does not count as busy', () => {
  sync(1, [member('mate', 'failed')])

  assert.deepEqual(busyTeammateLabels(leadId), [])
})

test('syncInProcessTeam returns saved, then unchanged for a seq that is not newer', () => {
  const members = [member('mate', 'running')]

  assert.equal(sync(5, members), 'saved')
  assert.equal(sync(5, members), 'unchanged')
  assert.equal(sync(4, members), 'unchanged')
  assert.equal(readInProcessTeam(leadId)?.seq, 5)
})

test('syncInProcessTeam returns locked and saves nothing while the lead lock is held', () => {
  const lockPath = storePath(sessionGlobalScope(leadId), 'teammate-turns.lock')
  const priorWait = process.env.DASHBOARD_TEAMMATE_TURNS_LOCK_WAIT_MS
  process.env.DASHBOARD_TEAMMATE_TURNS_LOCK_WAIT_MS = '50'
  assert.equal(claimLockWithin(lockPath, 'test holder', 1_000, 20), true)
  const silenced = process.stderr.write
  process.stderr.write = () => true
  try {
    assert.equal(sync(1, []), 'locked')
    assert.equal(readInProcessTeam(leadId), undefined)
  } finally {
    process.stderr.write = silenced
    releaseLockAt(lockPath)
    if (priorWait === undefined) {
      delete process.env.DASHBOARD_TEAMMATE_TURNS_LOCK_WAIT_MS
    } else {
      process.env.DASHBOARD_TEAMMATE_TURNS_LOCK_WAIT_MS = priorWait
    }
  }
})

test('runTeammatesSync refuses malformed stdin with exit 2 and saves nothing', () => {
  const prior = process.exitCode
  const silenced = console.error
  console.error = () => {}
  try {
    runTeammatesSync(leadId, '{"seq":"x","members":[]}')

    assert.equal(process.exitCode, 2)
    assert.equal(readInProcessTeam(leadId), undefined)
  } finally {
    console.error = silenced
    process.exitCode = prior
  }
})

const sync = (
  seq: number,
  members: InProcessMember[],
  owner: { pid: number; startedAt: number } = OWNER,
  shutdownRequested: string[] = [],
  shutdownWithdrawn: string[] = []
): string =>
  syncInProcessTeam(leadId, owner, { seq, members, shutdownRequested, shutdownWithdrawn })

const member = (name: string, status: InProcessStatus): InProcessMember => ({
  agentId: `a${name}-0123456789abcdef`,
  name,
  role: 'workflow:implementer',
  status,
})

const takeReports = (): InProcessReport[] => {
  const taken: InProcessReport[] = []
  takeInProcessReports(leadId, (reports) => taken.push(...reports))
  return taken
}

const writeLoggingStub = (): string => {
  const path = join(tmpDir, 'ai-workflow-app')
  writeFileSync(
    path,
    [
      '#!/usr/bin/env bash',
      `echo "$*" >> ${JSON.stringify(join(tmpDir, 'calls.log'))}`,
      'exit 0',
      '',
    ].join('\n')
  )
  chmodSync(path, 0o755)
  return path
}

const readCalls = (): string[] => {
  const log = join(tmpDir, 'calls.log')
  return existsSync(log) ? readFileSync(log, 'utf-8').split('\n').filter(Boolean) : []
}
