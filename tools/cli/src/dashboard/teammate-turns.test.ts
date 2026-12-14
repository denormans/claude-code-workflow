import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  watch,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'

import {
  busyTeammateLabels,
  forgetLeadStopTasks,
  leadStopped,
  leadTurnFailed,
  leadTurnFinished,
  teammateTurnEnded,
  teammateTurnStarted,
} from './teammate-turns.ts'
import { upsertRegistryNode } from './registry.ts'
import type { TeammateIdentity } from './lead.ts'
import { sessionGlobalScope, storePath } from '../workflow-store/store.ts'

let tmpDir: string
let homeDir: string
let leadId: string
const saved: Record<string, string | undefined> = {}
const ENV_KEYS = ['AI_WORKFLOW_APP_BIN', 'HOME'] as const
const SHELL = { type: 'shell', label: 'pnpm test' }
const STARTED = '2026-11-24T10:00:00.000Z'
const LATER_THAN_ANY_END = '2999-01-01T00:00:00.000Z'

beforeEach(() => {
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k]
  }

  tmpDir = mkdtempSync(join(tmpdir(), 'teammate-turns-test-'))
  homeDir = mkdtempSync(join(tmpdir(), 'teammate-turns-test-home-'))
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

test('a lead at rest has its wait cleared while a teammate is busy and recorded again when it ends', () => {
  leadStopped(leadId, [SHELL])

  teammateTurnStarted(leadId, 'mate-1', aliveIdentity(), STARTED)
  teammateTurnEnded(leadId, 'mate-1', aliveIdentity())

  assert.deepEqual(readCalls(), [
    `session wait --id lead-leaf --tasks ${JSON.stringify([SHELL])}`,
    'session wait --id lead-leaf --clear',
    `session wait --id lead-leaf --tasks ${JSON.stringify([SHELL])}`,
  ])
})

test('a longer DASHBOARD_INVOKE_TIMEOUT_MS does not lengthen a board call under the lock', () => {
  const hung = join(tmpDir, 'hung-app')
  writeFileSync(hung, '#!/usr/bin/env bash\nsleep 30\n')
  chmodSync(hung, 0o755)
  process.env.AI_WORKFLOW_APP_BIN = hung
  const savedTimeout = process.env.DASHBOARD_INVOKE_TIMEOUT_MS
  const savedLockedTimeout = process.env.DASHBOARD_LOCKED_INVOKE_TIMEOUT_MS
  process.env.DASHBOARD_INVOKE_TIMEOUT_MS = '60000'
  delete process.env.DASHBOARD_LOCKED_INVOKE_TIMEOUT_MS

  try {
    const startedAt = Date.now()
    leadStopped(leadId, [SHELL])
    const elapsedMs = Date.now() - startedAt

    assert.ok(elapsedMs >= 5_000, `waited the 5 s limit out (${elapsedMs} ms)`)
    assert.ok(elapsedMs < 20_000, `gave up at the 5 s limit, not the 60 s one (${elapsedMs} ms)`)
  } finally {
    if (savedTimeout === undefined) {
      delete process.env.DASHBOARD_INVOKE_TIMEOUT_MS
    } else {
      process.env.DASHBOARD_INVOKE_TIMEOUT_MS = savedTimeout
    }

    if (savedLockedTimeout !== undefined) {
      process.env.DASHBOARD_LOCKED_INVOKE_TIMEOUT_MS = savedLockedTimeout
    }
  }
})

test('a lead at rest with no stop tasks is cleared when the last busy teammate ends', () => {
  leadStopped(leadId, [])

  teammateTurnStarted(leadId, 'mate-1', aliveIdentity(), STARTED)
  teammateTurnEnded(leadId, 'mate-1', aliveIdentity())

  assert.deepEqual(readCalls(), [
    'session wait --id lead-leaf --clear',
    'session wait --id lead-leaf --clear',
    'session wait --id lead-leaf --clear',
  ])
})

test('a lead mid-turn (no stop tasks) is not re-recorded; the busy file still tracks the teammate', () => {
  teammateTurnStarted(leadId, 'mate-1', aliveIdentity(), STARTED)
  const busy = readBusyFile()
  assert.deepEqual(Object.keys(busy), ['mate-1'])
  assert.equal(busy['mate-1']?.label, 'impl')
  assert.equal(busy['mate-1']?.pid, process.pid)
  assert.equal(busy['mate-1']?.startedAt, STARTED)
  assert.equal(busy['mate-1']?.endedAt, undefined)

  teammateTurnEnded(leadId, 'mate-1', aliveIdentity())

  assert.equal(typeof readBusyFile()['mate-1']?.endedAt, 'string')
  assert.deepEqual(readCalls(), [])
})

test('a start processed after its own turn’s end leaves the teammate unlisted; a later turn lists it', () => {
  leadStopped(leadId, [SHELL])

  teammateTurnEnded(leadId, 'mate-1', aliveIdentity())
  teammateTurnStarted(leadId, 'mate-1', aliveIdentity(), STARTED)

  assert.deepEqual(readCalls(), [
    `session wait --id lead-leaf --tasks ${JSON.stringify([SHELL])}`,
    `session wait --id lead-leaf --tasks ${JSON.stringify([SHELL])}`,
  ])

  teammateTurnStarted(leadId, 'mate-1', aliveIdentity(), LATER_THAN_ANY_END)

  assert.deepEqual(readCalls().at(-1), 'session wait --id lead-leaf --clear')
})

test('a teammate turn start released while the lead’s Stop is recording leaves the lead’s final record cleared', async () => {
  const releaseBoard = join(tmpDir, 'release-board')
  assert.equal(spawnSync('mkfifo', [releaseBoard], { timeout: 5_000 }).status, 0)
  const stub = join(tmpDir, 'blocking-app')
  const log = join(tmpDir, 'blocking-calls.log')
  writeFileSync(
    stub,
    [
      '#!/usr/bin/env bash',
      `exec 3<> ${JSON.stringify(releaseBoard)}`,
      `if mkdir ${JSON.stringify(join(tmpDir, 'first-call'))} 2>/dev/null; then`,
      `  : > ${JSON.stringify(join(tmpDir, 'lead-in-board'))}`,
      '  read -r _ <&3',
      `  echo "$*" >> ${JSON.stringify(log)}`,
      'else',
      `  echo "$*" >> ${JSON.stringify(log)}`,
      `  : > ${JSON.stringify(join(tmpDir, 'second-board-call'))}`,
      'fi',
      'exit 0',
      '',
    ].join('\n')
  )
  chmodSync(stub, 0o755)
  const env = {
    ...process.env,
    HOME: homeDir,
    AI_WORKFLOW_APP_BIN: stub,
    DASHBOARD_LOCKED_INVOKE_TIMEOUT_MS: '60000',
  }
  const module = new URL('./teammate-turns.ts', import.meta.url).href
  const run = (code: string, ...args: string[]) =>
    runChild(['--experimental-transform-types', '--input-type=module', '-e', code, ...args], env)

  const lead = run(
    `import { leadStopped } from '${module}'
     leadStopped(process.argv[1], [{ type: 'shell', label: 'pnpm test' }])`,
    leadId
  )
  await expectFileFrom(
    join(tmpDir, 'lead-in-board'),
    CHILD_START_DEADLINE_MS,
    'board call from the lead',
    lead
  )

  const teammate = run(
    `import { writeFileSync } from 'node:fs'
     import { teammateTurnStarted } from '${module}'
     writeFileSync(process.argv[2], 'ready')
     teammateTurnStarted(process.argv[1], 'mate-1',
       { leadSessionId: process.argv[1], label: 'impl', pid: process.pid }, process.argv[3])`,
    leadId,
    join(tmpDir, 'teammate-ready'),
    STARTED
  )
  await expectFileFrom(
    join(tmpDir, 'teammate-ready'),
    TEAMMATE_READY_DEADLINE_MS,
    'readiness from the teammate',
    lead,
    teammate
  )

  // A teammate that reaches the board while the lead is still inside its call shows the lead's
  // record is not under the lock. Under the lock it can only arrive after the release, so the wait
  // for it ends at the settle deadline instead.
  await fileAppearsWithin(join(tmpDir, 'second-board-call'), SETTLE_DEADLINE_MS)
  const release = openSync(releaseBoard, constants.O_WRONLY | constants.O_NONBLOCK)
  writeSync(release, 'go\n')
  closeSync(release)

  await Promise.all([
    exitsCleanlyWithin(lead, CHILD_EXIT_DEADLINE_MS),
    exitsCleanlyWithin(teammate, CHILD_EXIT_DEADLINE_MS),
  ])

  assert.deepEqual(readFileSync(log, 'utf-8').split('\n').filter(Boolean), [
    `session wait --id lead-leaf --tasks ${JSON.stringify([SHELL])}`,
    'session wait --id lead-leaf --clear',
  ])
})

test('an entry whose process has exited is not counted and is dropped on the next write', () => {
  leadStopped(leadId, [SHELL])
  const exited = spawnSync(process.execPath, ['-e', ''])
  assert.equal(exited.status, 0)
  assert.ok(exited.pid !== undefined)

  teammateTurnStarted(
    leadId,
    'gone',
    { ...aliveIdentity(), pid: exited.pid, label: 'gone' },
    STARTED
  )
  teammateTurnStarted(leadId, 'mate-1', aliveIdentity(), STARTED)

  assert.deepEqual(Object.keys(readBusyFile()), ['mate-1'])
  assert.deepEqual(readCalls().at(-1), 'session wait --id lead-leaf --clear')
})

test('forgetLeadStopTasks deletes stop tasks older than the turn start and keeps newer ones', () => {
  leadStopped(leadId, [SHELL])
  const stopFile = storePath(sessionGlobalScope(leadId), 'stop-tasks.json')

  forgetLeadStopTasks(leadId, '2000-01-01T00:00:00.000Z')
  assert.ok(existsSync(stopFile))

  forgetLeadStopTasks(leadId, '2999-01-01T00:00:00.000Z')
  assert.equal(existsSync(stopFile), false)
})

test('a turn start that removes the stop tasks clears the lead’s wait outright, including a re-record made after the start', () => {
  leadStopped(leadId, [SHELL])
  teammateTurnStarted(leadId, 'mate-1', aliveIdentity(), STARTED)

  forgetLeadStopTasks(leadId, '2999-01-01T00:00:00.000Z')
  teammateTurnEnded(leadId, 'mate-1', aliveIdentity())

  assert.deepEqual(readCalls(), [
    `session wait --id lead-leaf --tasks ${JSON.stringify([SHELL])}`,
    'session wait --id lead-leaf --clear',
    'session wait --id lead-leaf --clear',
  ])
})

test('a teammate whose turn ends with background work stays busy until a turn of its own ends without any', () => {
  leadStopped(leadId, [SHELL])
  teammateTurnStarted(leadId, 'mate-1', aliveIdentity(), STARTED)
  teammateTurnEnded(leadId, 'mate-1', aliveIdentity(), [SHELL])

  assert.deepEqual(busyTeammateLabels(leadId), ['impl'])
  assert.equal(
    readCalls().at(-1),
    `session wait --id lead-leaf --tasks ${JSON.stringify([{ type: 'shell', label: 'impl: pnpm test' }, SHELL])}`
  )

  teammateTurnStarted(leadId, 'mate-1', aliveIdentity(), LATER_THAN_ANY_END)
  teammateTurnEnded(leadId, 'mate-1', aliveIdentity())

  assert.deepEqual(busyTeammateLabels(leadId), [])
  assert.equal(readCalls().at(-1), SHELL_WAIT)
})

test('busyTeammateLabels returns [] for an unparseable list', () => {
  teammateTurnStarted(leadId, 'mate-1', aliveIdentity(), STARTED)
  assert.deepEqual(busyTeammateLabels(leadId), ['impl'])

  writeFileSync(storePath(sessionGlobalScope(leadId), 'teammate-turns.json'), '{')

  assert.deepEqual(busyTeammateLabels(leadId), [])
})

test('unparseable busy or stop files read as empty: the lead’s Stop still records and a turn start still runs', () => {
  leadStopped(leadId, [])
  const scope = sessionGlobalScope(leadId)

  writeFileSync(storePath(scope, 'teammate-turns.json'), 'not json')
  leadStopped(leadId, [SHELL])
  assert.deepEqual(
    readCalls().at(-1),
    `session wait --id lead-leaf --tasks ${JSON.stringify([SHELL])}`
  )

  writeFileSync(storePath(scope, 'stop-tasks.json'), '{{')
  forgetLeadStopTasks(leadId, '2999-01-01T00:00:00.000Z')
  teammateTurnStarted(leadId, 'mate-1', aliveIdentity(), STARTED)

  assert.deepEqual(Object.keys(readBusyFile()), ['mate-1'])
})

test('leadStopped clears the wait while a live teammate is busy', () => {
  teammateTurnStarted(leadId, 'mate-1', aliveIdentity(), STARTED)

  leadStopped(leadId, [SHELL])

  assert.deepEqual(readCalls(), ['session wait --id lead-leaf --clear'])
})

const FINISHED_CALL = 'session turn --id lead-leaf --outcome finished --message=done'
const SHELL_WAIT = `session wait --id lead-leaf --tasks ${JSON.stringify([SHELL])}`

test('a finished turn with no busy teammate records the outcome and its message', () => {
  leadTurnFinished(leadId, 'done')

  assert.deepEqual(readCalls(), [FINISHED_CALL])
})

test('a finished turn while a teammate is busy records nothing, and the teammate’s end records the wait and the outcome', () => {
  teammateTurnStarted(leadId, 'mate-1', aliveIdentity(), STARTED)
  leadTurnFinished(leadId, 'done')
  leadStopped(leadId, [SHELL])
  teammateTurnEnded(leadId, 'mate-1', aliveIdentity())

  assert.deepEqual(readCalls(), ['session wait --id lead-leaf --clear', SHELL_WAIT, FINISHED_CALL])
})

test('a finished turn while a teammate only has background work records the outcome', () => {
  teammateTurnStarted(leadId, 'mate-1', aliveIdentity(), STARTED)
  teammateTurnEnded(leadId, 'mate-1', aliveIdentity(), [SHELL])

  leadTurnFinished(leadId, 'done')

  assert.deepEqual(readCalls(), [FINISHED_CALL])
})

test('a teammate that starts after the lead finished clears the wait and the outcome, and its end restores both', () => {
  leadTurnFinished(leadId, 'done')
  const { boardAt } = readFinishedFile()
  leadStopped(leadId, [SHELL])
  teammateTurnStarted(leadId, 'mate-1', aliveIdentity(), STARTED)
  teammateTurnEnded(leadId, 'mate-1', aliveIdentity())

  assert.deepEqual(readCalls(), [
    FINISHED_CALL,
    SHELL_WAIT,
    'session wait --id lead-leaf --clear',
    clearCall(boardAt),
    SHELL_WAIT,
    FINISHED_CALL,
  ])
})

test('a teammate start after a turn that recorded no finished outcome clears no outcome', () => {
  leadStopped(leadId, [SHELL])
  teammateTurnStarted(leadId, 'mate-1', aliveIdentity(), STARTED)
  teammateTurnEnded(leadId, 'mate-1', aliveIdentity())

  assert.deepEqual(readCalls(), [SHELL_WAIT, 'session wait --id lead-leaf --clear', SHELL_WAIT])
})

test('a second busy teammate keeps the outcome withheld until the last one ends', () => {
  const mate2: TeammateIdentity = { ...aliveIdentity(), label: 'impl-2' }
  leadTurnFinished(leadId, 'done')
  const { boardAt } = readFinishedFile()
  teammateTurnStarted(leadId, 'mate-1', aliveIdentity(), STARTED)
  teammateTurnStarted(leadId, 'mate-2', mate2, STARTED)

  teammateTurnEnded(leadId, 'mate-1', aliveIdentity())
  assert.deepEqual(readCalls(), [FINISHED_CALL, clearCall(boardAt)])

  teammateTurnEnded(leadId, 'mate-2', mate2)
  assert.deepEqual(readCalls().slice(2), [FINISHED_CALL])
})

test('a restored outcome the board did not take is written again on the next teammate turn end', () => {
  teammateTurnStarted(leadId, 'mate-1', aliveIdentity(), STARTED)
  leadTurnFinished(leadId, 'done')
  process.env.AI_WORKFLOW_APP_BIN = writeFailFirstTurnStub()

  teammateTurnEnded(leadId, 'mate-1', aliveIdentity())
  teammateTurnEnded(leadId, 'mate-1', aliveIdentity())

  assert.deepEqual(readCalls(), [`failed: ${FINISHED_CALL}`, FINISHED_CALL])
})

test('a withholding clear the board did not take is sent again on the next busy re-record', () => {
  const mate2: TeammateIdentity = { ...aliveIdentity(), label: 'impl-2' }
  leadTurnFinished(leadId, 'done')
  const { boardAt } = readFinishedFile()
  process.env.AI_WORKFLOW_APP_BIN = writeFailFirstTurnStub()

  teammateTurnStarted(leadId, 'mate-1', aliveIdentity(), STARTED)
  const { boardAt: retryBoardAt } = readFinishedFile()
  teammateTurnStarted(leadId, 'mate-2', mate2, STARTED)

  assert.deepEqual(readCalls(), [
    FINISHED_CALL,
    `failed: ${clearCall(boardAt)}`,
    clearCall(retryBoardAt),
  ])
})

const LEAF_2 = 'lead-leaf-2'

const addSecondLeaf = (): void =>
  upsertRegistryNode(leadId, {
    internalId: LEAF_2,
    externalId: `${leadId}_4567cdef`,
    key: null,
    parentId: null,
  })

const onLeaf2 = (call: string): string => call.replace('--id lead-leaf ', `--id ${LEAF_2} `)

test('a clear that failed on one leaf is followed by a restore on every leaf when the teammate ends', () => {
  addSecondLeaf()
  leadTurnFinished(leadId, 'done')
  const { boardAt } = readFinishedFile()
  process.env.AI_WORKFLOW_APP_BIN = writeFailFirstTurnStub(LEAF_2)

  teammateTurnStarted(leadId, 'mate-1', aliveIdentity(), STARTED)
  teammateTurnEnded(leadId, 'mate-1', aliveIdentity())

  assert.deepEqual(readCalls(), [
    FINISHED_CALL,
    onLeaf2(FINISHED_CALL),
    clearCall(boardAt),
    `failed: ${onLeaf2(clearCall(boardAt))}`,
    FINISHED_CALL,
    onLeaf2(FINISHED_CALL),
  ])
})

test('a restore that failed on one leaf is followed by a clear on every leaf when a teammate starts', () => {
  addSecondLeaf()
  teammateTurnStarted(leadId, 'mate-1', aliveIdentity(), STARTED)
  leadTurnFinished(leadId, 'done')
  process.env.AI_WORKFLOW_APP_BIN = writeFailFirstTurnStub(LEAF_2)

  teammateTurnEnded(leadId, 'mate-1', aliveIdentity())
  const { boardAt } = readFinishedFile()
  teammateTurnStarted(leadId, 'mate-1', aliveIdentity(), LATER_THAN_ANY_END)

  assert.deepEqual(readCalls(), [
    FINISHED_CALL,
    `failed: ${onLeaf2(FINISHED_CALL)}`,
    clearCall(boardAt),
    onLeaf2(clearCall(boardAt)),
  ])
})

test('a finished outcome that failed on one leaf at rest is cleared on every leaf when a teammate starts', () => {
  addSecondLeaf()
  process.env.AI_WORKFLOW_APP_BIN = writeFailFirstTurnStub(LEAF_2)

  leadTurnFinished(leadId, 'done')
  const { boardAt } = readFinishedFile()
  teammateTurnStarted(leadId, 'mate-1', aliveIdentity(), STARTED)

  assert.deepEqual(readCalls(), [
    FINISHED_CALL,
    `failed: ${onLeaf2(FINISHED_CALL)}`,
    clearCall(boardAt),
    onLeaf2(clearCall(boardAt)),
  ])
})

test('a clear the board did not take stays unsettled when the lead finishes again while the teammate is busy', () => {
  const mate2: TeammateIdentity = { ...aliveIdentity(), label: 'impl-2' }
  leadTurnFinished(leadId, 'done')
  const { boardAt } = readFinishedFile()
  process.env.AI_WORKFLOW_APP_BIN = writeFailFirstTurnStub()

  teammateTurnStarted(leadId, 'mate-1', aliveIdentity(), STARTED)
  leadTurnFinished(leadId, 'again')
  const { boardAt: retryBoardAt } = readFinishedFile()
  teammateTurnStarted(leadId, 'mate-2', mate2, STARTED)

  assert.deepEqual(readCalls(), [
    FINISHED_CALL,
    `failed: ${clearCall(boardAt)}`,
    clearCall(retryBoardAt),
  ])
})

test('a finished outcome the board did not take at rest is written by the next re-record', () => {
  process.env.AI_WORKFLOW_APP_BIN = writeFailFirstTurnStub()

  leadTurnFinished(leadId, 'done')
  teammateTurnEnded(leadId, 'mate-1', aliveIdentity())

  assert.deepEqual(readCalls(), [`failed: ${FINISHED_CALL}`, FINISHED_CALL])
})

test('a turn start forgets an older finished outcome, so a later teammate start clears nothing', () => {
  leadTurnFinished(leadId, 'done')
  forgetLeadStopTasks(leadId, LATER_THAN_ANY_END)
  teammateTurnStarted(leadId, 'mate-1', aliveIdentity(), STARTED)

  assert.deepEqual(readCalls(), [FINISHED_CALL])
  assert.equal(existsSync(storePath(sessionGlobalScope(leadId), 'finished-outcome.json')), false)
  assert.deepEqual(Object.keys(readBusyFile()), ['mate-1'])
})

test('an unparseable finished-outcome file reads as absent and clears no outcome', () => {
  leadStopped(leadId, [])
  writeFileSync(storePath(sessionGlobalScope(leadId), 'finished-outcome.json'), '{')

  leadStopped(leadId, [SHELL])
  teammateTurnStarted(leadId, 'mate-1', aliveIdentity(), STARTED)

  assert.deepEqual(readCalls(), [
    'session wait --id lead-leaf --clear',
    SHELL_WAIT,
    'session wait --id lead-leaf --clear',
  ])
})

const FAILED_CALL = 'session turn --id lead-leaf --outcome failed --message=boom'

test('a turn start forgets an older failed marker and a later finished turn removes it', () => {
  const scope = sessionGlobalScope(leadId)
  const failedFile = storePath(scope, 'failed-outcome.json')

  leadTurnFailed(leadId, 'boom')
  assert.equal(JSON.parse(readFileSync(failedFile, 'utf8')).message, 'boom')
  forgetLeadStopTasks(leadId, LATER_THAN_ANY_END)
  assert.equal(existsSync(failedFile), false)

  leadTurnFailed(leadId, 'boom')
  leadTurnFinished(leadId, 'done')
  assert.equal(existsSync(failedFile), false)
  assert.deepEqual(readCalls(), [FAILED_CALL, FAILED_CALL, FINISHED_CALL])
})

test('a failed turn end that cannot claim the lock still ends as the last write when a held restore finishes after it', async () => {
  leadTurnFinished(leadId, 'done')
  teammateTurnStarted(leadId, 'mate-1', aliveIdentity(), STARTED)

  const log = await failedTurnEndWhileHolderBlocked(
    `import { teammateTurnEnded } from '${teammateTurnsModule}'
     teammateTurnEnded(process.argv[1], 'mate-1',
       { leadSessionId: process.argv[1], label: 'impl', pid: Number(process.argv[2]) })`
  )

  assert.deepEqual(log, [FAILED_CALL, FINISHED_CALL, FAILED_CALL])
})

test('a failed turn end that cannot claim the lock still ends as the last write when a held clear finishes after it', async () => {
  leadTurnFinished(leadId, 'done')
  const { boardAt } = readFinishedFile()

  const log = await failedTurnEndWhileHolderBlocked(
    `import { teammateTurnStarted } from '${teammateTurnsModule}'
     teammateTurnStarted(process.argv[1], 'mate-1',
       { leadSessionId: process.argv[1], label: 'impl', pid: Number(process.argv[2]) }, '${STARTED}')`
  )

  assert.deepEqual(log, [FAILED_CALL, clearCall(boardAt), FAILED_CALL])
})

test('a failed turn end that cannot claim the lock leaves its marker when a held retry of an older marker finishes after it', async () => {
  teammateTurnStarted(leadId, 'mate-1', aliveIdentity(), STARTED)
  const failedFile = storePath(sessionGlobalScope(leadId), 'failed-outcome.json')
  writeFileSync(
    failedFile,
    `${JSON.stringify({ at: '2026-11-24T09:00:00.000Z', message: 'older', unsettled: true })}\n`
  )

  const log = await failedTurnEndWhileHolderBlocked(
    `import { teammateTurnEnded } from '${teammateTurnsModule}'
     teammateTurnEnded(process.argv[1], 'mate-1',
       { leadSessionId: process.argv[1], label: 'impl', pid: Number(process.argv[2]) })`
  )

  const { message, unsettled } = JSON.parse(readFileSync(failedFile, 'utf8'))
  assert.deepEqual({ message, unsettled }, { message: 'boom', unsettled: true })
  assert.deepEqual(log, [
    FAILED_CALL,
    'session turn --id lead-leaf --outcome failed --message=older',
  ])
})

const teammateTurnsModule = new URL('./teammate-turns.ts', import.meta.url).href
const turnOutcomeModule = new URL('./turn-outcome.ts', import.meta.url).href

// Runs a teammate turn change (`holderCode`, given the lead id and this process's pid) as its own
// process, blocked inside its first board call with the lead lock held, and then the lead's failed
// turn end as another process with a lock wait too short to claim the lock. Releases the holder once
// the failed outcome has reached the board, and returns the board calls in the order they landed.
const failedTurnEndWhileHolderBlocked = async (holderCode: string): Promise<string[]> => {
  const releaseBoard = join(tmpDir, 'release-board')
  assert.equal(spawnSync('mkfifo', [releaseBoard], { timeout: 5_000 }).status, 0)
  const stub = join(tmpDir, 'blocking-app')
  const log = join(tmpDir, 'blocking-calls.log')
  writeFileSync(
    stub,
    [
      '#!/usr/bin/env bash',
      `exec 3<> ${JSON.stringify(releaseBoard)}`,
      `if mkdir ${JSON.stringify(join(tmpDir, 'first-call'))} 2>/dev/null; then`,
      `  : > ${JSON.stringify(join(tmpDir, 'holder-in-board'))}`,
      '  read -r _ <&3',
      `  echo "$*" >> ${JSON.stringify(log)}`,
      'else',
      `  echo "$*" >> ${JSON.stringify(log)}`,
      `  : > ${JSON.stringify(join(tmpDir, 'second-board-call'))}`,
      'fi',
      'exit 0',
      '',
    ].join('\n')
  )
  chmodSync(stub, 0o755)
  const psDir = join(tmpDir, 'ps-bin')
  mkdirSync(psDir)
  writeFileSync(join(psDir, 'ps'), '#!/usr/bin/env bash\necho "1 0 launchd"\n')
  chmodSync(join(psDir, 'ps'), 0o755)
  const env = {
    ...process.env,
    HOME: homeDir,
    AI_WORKFLOW_APP_BIN: stub,
    CLAUDE_CODE_SESSION_ID: leadId,
    DASHBOARD_LOCKED_INVOKE_TIMEOUT_MS: '60000',
    DASHBOARD_TEAMMATE_TURNS_LOCK_WAIT_MS: '300',
    PATH: `${psDir}:${process.env.PATH ?? ''}`,
  }
  const run = (code: string, ...args: string[]) =>
    runChild(['--experimental-transform-types', '--input-type=module', '-e', code, ...args], env)

  const holder = run(holderCode, leadId, String(process.pid))
  await expectFileFrom(
    join(tmpDir, 'holder-in-board'),
    CHILD_START_DEADLINE_MS,
    'board call from the lock holder',
    holder
  )

  const lead = run(
    `import { runTurnEnd } from '${turnOutcomeModule}'
     runTurnEnd(undefined, 'failed', JSON.stringify({ error: 'boom' }))`
  )
  // The lead exits once its call is made, so its exit is no sign of failure; only the file is.
  assert.ok(
    await fileAppearsWithin(join(tmpDir, 'second-board-call'), TEAMMATE_READY_DEADLINE_MS),
    `no failed outcome from the lead within ${TEAMMATE_READY_DEADLINE_MS}ms; lead output: ${lead.output()}`
  )

  const release = openSync(releaseBoard, constants.O_WRONLY | constants.O_NONBLOCK)
  writeSync(release, 'go\n')
  closeSync(release)
  await Promise.all([
    exitsCleanlyWithin(lead, CHILD_EXIT_DEADLINE_MS),
    exitsCleanlyWithin(holder, CHILD_EXIT_DEADLINE_MS),
  ])

  return readFileSync(log, 'utf-8').split('\n').filter(Boolean)
}

const clearCall = (boardAt: string): string =>
  `session turn --id lead-leaf --clear --recorded-before ${boardAt}`

const readFinishedFile = (): { boardAt: string } =>
  JSON.parse(readFileSync(storePath(sessionGlobalScope(leadId), 'finished-outcome.json'), 'utf8'))

// Deadlines for the cross-process race. The lead stays inside its board call, holding the lock,
// from CHILD_START until the release, and a teammate waiting on that lock gives up after 55s
// (LOCK_WAIT_MS), so TEAMMATE_READY + SETTLE stay well below it. Each test sets
// DASHBOARD_LOCKED_INVOKE_TIMEOUT_MS to 60s, so that neither the production limit (5s) nor the
// test script's (30s) ends the lead's call before the release. Node start-up under a ~15-way
// concurrent suite takes a few seconds; the settle deadline only has to cover one process spawn.
const CHILD_START_DEADLINE_MS = 20_000
const TEAMMATE_READY_DEADLINE_MS = 8_000
const SETTLE_DEADLINE_MS = 3_000
const CHILD_EXIT_DEADLINE_MS = 20_000

interface Child {
  process: ChildProcess
  exited: Promise<number | null>
  output: () => string
}

// Starts node with `args`, capturing its output so a failure can show what the child reported.
const runChild = (args: string[], env: NodeJS.ProcessEnv): Child => {
  const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout?.on('data', (chunk) => (output += String(chunk)))
  child.stderr?.on('data', (chunk) => (output += String(chunk)))
  const exited = once(child, 'exit').then(([code]) => code as number | null)
  return { process: child, exited, output: () => output.trim() || '(none)' }
}

const fileAppearsWithin = (path: string, deadlineMs: number): Promise<boolean> =>
  new Promise((resolve) => {
    const done = (appeared: boolean) => {
      clearTimeout(timer)
      watcher.close()
      resolve(appeared)
    }
    const watcher = watch(tmpDir, () => existsSync(path) && done(true))
    const timer = setTimeout(() => done(false), deadlineMs)
    if (existsSync(path)) {
      done(true)
    }
  })

// A file a child is meant to produce: fails at the deadline, or as soon as a child exits without
// producing it, with what the children printed; the children are killed on failure.
const expectFileFrom = async (
  path: string,
  deadlineMs: number,
  what: string,
  ...children: Child[]
): Promise<void> => {
  const exitedEarly = Promise.race(children.map((child) => child.exited)).then(() => false)
  if (await Promise.race([fileAppearsWithin(path, deadlineMs), exitedEarly])) {
    return
  }

  for (const child of children) {
    child.process.kill()
  }

  assert.fail(
    `no ${what} within ${deadlineMs}ms or before a child exited; child output: ${children
      .map((child) => child.output())
      .join(' | ')}`
  )
}

const exitsCleanlyWithin = async (child: Child, deadlineMs: number): Promise<void> => {
  const timedOut = Symbol('timed out')
  let timer: NodeJS.Timeout | undefined
  const result = await Promise.race([
    child.exited,
    new Promise<typeof timedOut>((resolve) => {
      timer = setTimeout(() => resolve(timedOut), deadlineMs)
    }),
  ])
  clearTimeout(timer)
  if (result === timedOut) {
    child.process.kill()
  }

  assert.equal(result, 0, `child did not exit 0 within ${deadlineMs}ms; output: ${child.output()}`)
}

const aliveIdentity = (): TeammateIdentity => ({
  leadSessionId: leadId,
  label: 'impl',
  pid: process.pid,
})

interface BusyEntry {
  label: string
  pid: number
  startedAt: string
  endedAt?: string
}

const readBusyFile = (): Record<string, BusyEntry> => {
  const busy: Record<string, BusyEntry> = JSON.parse(
    readFileSync(storePath(sessionGlobalScope(leadId), 'teammate-turns.json'), 'utf8')
  )
  return busy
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

// The logging stub, except that the first `session turn` call it gets fails, or, given `leaf`, the
// first one for that leaf: it is logged with a `failed: ` prefix and exits 1, standing in for a
// board write that did not land.
const writeFailFirstTurnStub = (leaf?: string): string => {
  const path = join(tmpDir, 'ai-workflow-app')
  const log = JSON.stringify(join(tmpDir, 'calls.log'))
  const failedOnce = JSON.stringify(join(tmpDir, 'turn-failed-once'))
  const onLeaf = leaf === undefined ? '' : ` && [[ " $* " == *" --id ${leaf} "* ]]`
  writeFileSync(
    path,
    [
      '#!/usr/bin/env bash',
      `if [ "$1 $2" = "session turn" ]${onLeaf} && [ ! -e ${failedOnce} ]; then`,
      `  : > ${failedOnce}`,
      `  echo "failed: $*" >> ${log}`,
      '  exit 1',
      'fi',
      `echo "$*" >> ${log}`,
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
