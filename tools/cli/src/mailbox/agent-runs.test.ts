import { test, before, beforeEach, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  agentsWithRunningRuns,
  finishAgentRun,
  markAgentRunNotified,
  readAgentRuns,
  startAgentRun,
  untoldAgentRuns,
} from './agent-runs.ts'
import { upsertRegistryNode } from '../dashboard/registry.ts'
import { leadStopped } from '../dashboard/teammate-turns.ts'
import { busyInProcessLabels, writeInProcessTeam } from '../dashboard/in-process-team.ts'
import { readProcessStart } from '../process-table.ts'
import { atomicWrite, sessionGlobalScope, storePath } from '../workflow-store/store.ts'

const AGENT = 'aimpl-0123456789abcdef'
const OWNER = { pid: process.pid, startedAt: readProcessStart(process.pid)! }

let tmpDir: string
let homeDir: string
let leadId: string
let savedHome: string | undefined
let savedAppBin: string | undefined
let child: ChildProcess

before(() => {
  child = spawn('sleep', ['30'], { stdio: 'ignore' })
})

after(() => {
  child.kill()
})

beforeEach(() => {
  savedHome = process.env.HOME
  savedAppBin = process.env.AI_WORKFLOW_APP_BIN
  tmpDir = mkdtempSync(join(tmpdir(), 'agent-runs-test-'))
  homeDir = mkdtempSync(join(tmpdir(), 'agent-runs-test-home-'))
  process.env.HOME = homeDir
  process.env.AI_WORKFLOW_APP_BIN = writeStub()
  leadId = `lead-session-${Math.floor(Math.random() * 1e9)}`
  upsertRegistryNode(leadId, {
    internalId: 'lead-leaf',
    externalId: `${leadId}_0123abcd`,
    key: null,
    parentId: null,
  })
})

afterEach(() => {
  restore('HOME', savedHome)
  restore('AI_WORKFLOW_APP_BIN', savedAppBin)
  rmSync(tmpDir, { recursive: true, force: true })
  rmSync(homeDir, { recursive: true, force: true })
})

test('a started then finished run is listed as finished with its exit code, and a run in progress is not', () => {
  const finished = startAgentRun(leadId, AGENT, 'pnpm test', process.pid)
  finishAgentRun(leadId, finished, 3)
  const running = startAgentRun(leadId, 'aother-0123456789abcdef', 'pnpm lint', child.pid!)

  const untold = untoldAgentRuns(leadId)
  assert.equal(untold.length, 1)
  assert.equal(untold[0]!.runId, finished)
  assert.equal(untold[0]!.state, 'finished')
  assert.equal(untold[0]!.exitCode, 3)
  assert.equal(untold[0]!.label, 'pnpm test')
  assert.deepEqual([...agentsWithRunningRuns(leadId)], ['aother-0123456789abcdef'])
  assert.equal(readAgentRuns(leadId).find((run) => run.runId === running)!.exitCode, undefined)
})

test('only a test run keeps its agent busy: a command run never does, and a run with no kind does', () => {
  startAgentRun(leadId, 'acommand-0123456789abcdef', 'pnpm dev', child.pid!, 'command')
  startAgentRun(leadId, 'atest-0123456789abcdef', 'pnpm test', child.pid!)
  const legacy = {
    runId: 'legacy',
    agentId: 'alegacy-0123456789abcdef',
    label: 'pnpm test',
    process: { pid: child.pid!, startedAt: readProcessStart(child.pid!)! },
  }
  atomicWrite(
    storePath(sessionGlobalScope(leadId), 'agent-runs.json'),
    `${JSON.stringify([...readAgentRuns(leadId), legacy])}\n`
  )

  assert.deepEqual([...agentsWithRunningRuns(leadId)].sort(), [
    'alegacy-0123456789abcdef',
    'atest-0123456789abcdef',
  ])
  assert.deepEqual(
    readAgentRuns(leadId).map((run) => [run.label, run.kind]),
    [
      ['pnpm dev', 'command'],
      ['pnpm test', 'test'],
      ['pnpm test', undefined],
    ]
  )
})

test('a finished command run is still told, though it never kept its agent busy', () => {
  const runId = startAgentRun(leadId, AGENT, 'pnpm dev', process.pid, 'command')
  assert.equal(agentsWithRunningRuns(leadId).size, 0)

  finishAgentRun(leadId, runId, 0)

  assert.deepEqual(
    untoldAgentRuns(leadId).map((run) => [run.runId, run.state, run.kind]),
    [[runId, 'finished', 'command']]
  )
})

test('a run whose process has been killed is lost and listed', async () => {
  const victim = spawn('sleep', ['30'], { stdio: 'ignore' })
  const runId = startAgentRun(leadId, AGENT, 'pnpm test', victim.pid!)
  assert.deepEqual(untoldAgentRuns(leadId), [])

  victim.kill()
  await once(victim, 'exit')

  const untold = untoldAgentRuns(leadId)
  assert.equal(untold.length, 1)
  assert.equal(untold[0]!.runId, runId)
  assert.equal(untold[0]!.state, 'lost')
  assert.equal(agentsWithRunningRuns(leadId).size, 0)
})

test('a live pid recorded with another start time reads as lost', () => {
  const runs = [
    {
      runId: 'reused',
      agentId: AGENT,
      label: 'pnpm test',
      process: { pid: child.pid!, startedAt: readProcessStart(child.pid!)! - 5000 },
    },
  ]
  atomicWrite(storePath(sessionGlobalScope(leadId), 'agent-runs.json'), `${JSON.stringify(runs)}\n`)

  assert.deepEqual(
    untoldAgentRuns(leadId).map((run) => [run.runId, run.state]),
    [['reused', 'lost']]
  )
})

test('a run is marked told once, only when finished or lost, and is then no longer listed', () => {
  const running = startAgentRun(leadId, AGENT, 'pnpm lint', child.pid!)
  const finished = startAgentRun(leadId, AGENT, 'pnpm test', process.pid)
  finishAgentRun(leadId, finished, 0)

  assert.equal(markAgentRunNotified(leadId, running, 'now'), false)
  assert.equal(
    readAgentRuns(leadId).some((run) => run.runId === running),
    true
  )
  assert.equal(markAgentRunNotified(leadId, finished, 'now'), true)
  assert.deepEqual(untoldAgentRuns(leadId), [])
  assert.equal(markAgentRunNotified(leadId, finished, 'later'), false)
  assert.equal(agentsWithRunningRuns(leadId).has(AGENT), true)
})

test('marking a run told makes no board call, while finishing one re-records the board', () => {
  leadStopped(leadId, [])
  const run = startAgentRun(leadId, AGENT, 'pnpm test', process.pid)
  const afterStart = backendCalls().length
  assert.equal(afterStart > 0, true)

  finishAgentRun(leadId, run, 0)
  const afterFinish = backendCalls().length
  assert.equal(afterFinish > afterStart, true)

  assert.equal(markAgentRunNotified(leadId, run, 'now'), true)
  assert.equal(backendCalls().length, afterFinish)
})

test('finishing an unknown run changes nothing, and a run finishes only once', () => {
  const runId = startAgentRun(leadId, AGENT, 'pnpm test', process.pid)
  const started = readAgentRuns(leadId)

  finishAgentRun(leadId, 'no-such-run', 1)
  assert.deepEqual(readAgentRuns(leadId), started)

  finishAgentRun(leadId, runId, 5)
  finishAgentRun(leadId, runId, 9)
  assert.equal(readAgentRuns(leadId)[0]!.exitCode, 5)
})

test('a malformed runs file reads as no runs', () => {
  atomicWrite(storePath(sessionGlobalScope(leadId), 'agent-runs.json'), '{"not":"an array"}\n')
  assert.deepEqual(readAgentRuns(leadId), [])
  atomicWrite(storePath(sessionGlobalScope(leadId), 'agent-runs.json'), 'not json\n')
  assert.deepEqual(untoldAgentRuns(leadId), [])
})

test('a write never replaces a file it cannot read as a list of runs', () => {
  const path = storePath(sessionGlobalScope(leadId), 'agent-runs.json')
  const owed = JSON.stringify([
    { runId: 'r1', agentId: AGENT, label: 'x', process: { pid: 1, startedAt: 1 }, exitCode: 0 },
    { runId: 'bad' },
  ])
  for (const content of ['not json', '{"not":"an array"}', owed]) {
    atomicWrite(path, `${content}\n`)
    assert.throws(() => startAgentRun(leadId, AGENT, 'pnpm test', process.pid))
    assert.throws(() => finishAgentRun(leadId, 'r1', 1))
    assert.throws(() => markAgentRunNotified(leadId, 'r1', 'now'))
    assert.equal(readFileSync(path, 'utf8'), `${content}\n`)
  }
})

test('a write that cannot claim the lead lock fails within its wait, and the mark within the mod timeout', () => {
  const run = startAgentRun(leadId, AGENT, 'pnpm test', process.pid)
  finishAgentRun(leadId, run, 0)
  const lockPath = storePath(sessionGlobalScope(leadId), 'teammate-turns.lock')
  writeFileSync(
    lockPath,
    JSON.stringify({
      pid: child.pid,
      startedAt: new Date().toISOString(),
      heartbeatAt: new Date().toISOString(),
    })
  )
  const startedAt = Date.now()

  assert.throws(() => markAgentRunNotified(leadId, run, 'now'), /could not claim the lead lock/)

  const waited = Date.now() - startedAt
  assert.equal(waited >= 4_000 && waited < 14_000, true, `waited ${waited} ms`)
  rmSync(lockPath)
})

test('an idle member with a run in progress is busy until the run ends', () => {
  writeInProcessTeam(leadId, {
    owner: OWNER,
    seq: 1,
    members: [{ agentId: AGENT, name: 'mate', role: 'workflow:implementer', status: 'idle' }],
    reports: [],
  })
  assert.deepEqual(busyInProcessLabels(leadId), [])

  const runId = startAgentRun(leadId, AGENT, 'pnpm test', child.pid!)
  assert.deepEqual(busyInProcessLabels(leadId), ['mate'])

  finishAgentRun(leadId, runId, 0)
  assert.deepEqual(busyInProcessLabels(leadId), [])
})

test('a lead at rest waits on an idle member’s runs until they end, and on nothing while a member is mid-turn', () => {
  const own = { type: 'shell', label: 'pnpm build' }
  const suiteTask = { type: 'shell', label: 'mate: Running the item tests', command: 'pnpm test' }
  const serverTask = { type: 'shell', label: 'mate: pnpm dev' }
  const waitOn = (...tasks: object[]): string =>
    `session wait --id lead-leaf --tasks ${JSON.stringify([...tasks, own])}`
  const saveMember = (status: 'idle' | 'running'): void =>
    writeInProcessTeam(leadId, {
      owner: OWNER,
      seq: 1,
      members: [{ agentId: AGENT, name: 'mate', role: 'workflow:implementer', status }],
      reports: [],
    })
  saveMember('idle')
  leadStopped(leadId, [own])

  const suite = startAgentRun(
    leadId,
    AGENT,
    'pnpm test',
    child.pid!,
    'test',
    'Running the item tests'
  )
  assert.equal(backendCalls().at(-1), waitOn(suiteTask))
  const server = startAgentRun(leadId, AGENT, 'pnpm dev', child.pid!, 'command')
  assert.equal(backendCalls().at(-1), waitOn(suiteTask, serverTask))

  saveMember('running')
  leadStopped(leadId, [own])
  assert.equal(backendCalls().at(-1), 'session wait --id lead-leaf --clear')

  saveMember('idle')
  finishAgentRun(leadId, suite, 0)
  assert.equal(backendCalls().at(-1), waitOn(serverTask))
  finishAgentRun(leadId, server, 0)
  assert.equal(backendCalls().at(-1), waitOn())
})

const restore = (key: string, value: string | undefined): void => {
  if (value === undefined) {
    delete process.env[key]
  } else {
    process.env[key] = value
  }
}

const writeStub = (): string => {
  const path = join(tmpDir, 'ai-workflow-app')
  writeFileSync(path, `#!/usr/bin/env bash\necho "$*" >> ${JSON.stringify(callsLog())}\nexit 0\n`)
  chmodSync(path, 0o755)
  return path
}

const callsLog = (): string => join(tmpDir, 'calls.log')

const backendCalls = (): string[] =>
  existsSync(callsLog()) ? readFileSync(callsLog(), 'utf8').split('\n').filter(Boolean) : []
