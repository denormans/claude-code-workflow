import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registryFilePath, upsertRegistryNode } from './registry.ts'

// Drives the real bin/dashboard with the argv shapes bin/test-lock's watcher sends.
const BIN = join(import.meta.dirname, '../../../../bin')
const DASHBOARD = join(BIN, 'dashboard')
const MAILBOX = join(BIN, 'mailbox')
const SESSION = 'session-test-run-cli'
const JOINED = '2026-12-24T10:00:00Z'
const STARTED = '2026-12-24T10:01:00Z'
const TIMEOUT_MS = 60_000

let tmpDir: string
let homeDir: string
let origHome: string | undefined

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'test-run-cli-test-'))
  homeDir = mkdtempSync(join(tmpdir(), 'test-run-cli-test-home-'))
  origHome = process.env.HOME
  process.env.HOME = homeDir
})

afterEach(() => {
  if (origHome === undefined) {
    delete process.env.HOME
  } else {
    process.env.HOME = origHome
  }

  rmSync(tmpDir, { recursive: true, force: true })
  rmSync(homeDir, { recursive: true, force: true })
})

test('join sends the node and the saved title beside the command', () => {
  register(SESSION, 'node-1')
  const saved = run(
    MAILBOX,
    ['run-title'],
    {},
    JSON.stringify({
      session_id: SESSION,
      tool_input: { command: 'test-lock -- pnpm test', description: 'Running the item tests' },
    })
  )
  assert.equal(saved.status, 0)

  const joined = joinRun(['--run=run-1', '--command=pnpm test', `--started-at=${STARTED}`])

  assert.deepEqual([joined.status, joined.stdout, joined.stderr], [0, '', ''])
  assert.deepEqual(boardCalls(), [
    [
      'test-run',
      'join',
      '--session=node-1',
      '--run=run-1',
      '--title=Running the item tests',
      '--command=pnpm test',
      `--joined-at=${JOINED}`,
      `--started-at=${STARTED}`,
    ],
  ])
})

test('join with no saved title sends the command as the title, one starting with -- whole', () => {
  register(SESSION, 'node-1')

  assert.equal(joinRun(['--run=run-1', '--command=--check all']).status, 0)

  assert.deepEqual(boardCalls()[0]?.slice(3, 6), [
    '--run=run-1',
    '--title=--check all',
    '--command=--check all',
  ])
})

test('join takes the root when the session has several leaves', () => {
  register(SESSION, 'root')
  register(SESSION, 'leaf-a', 'A', 'root')
  register(SESSION, 'leaf-b', 'B', 'root')

  assert.equal(joinRun(['--run=run-1', '--command=pnpm test']).status, 0)

  assert.equal(boardCalls()[0]?.[2], '--session=root')
})

test('a teammate with no node of its own joins on its lead’s', () => {
  register('lead-session-1', 'lead-node')
  // A parent process whose command line reads as a teammate of lead-session-1.
  const wrapper = join(tmpDir, 'teammate.sh')
  writeFileSync(wrapper, '#!/usr/bin/env bash\nshift 8\n"$@"\nexit $?\n')
  chmodSync(wrapper, 0o755)

  const joined = run(wrapper, [
    '--agent-id',
    'impl@team-x',
    '--agent-name',
    'impl',
    '--team-name',
    'team-x',
    '--parent-session-id',
    'lead-session-1',
    DASHBOARD,
    'test-run',
    'join',
    '--run=run-1',
    '--command=pnpm test',
    `--joined-at=${JOINED}`,
  ])

  assert.equal(joined.status, 0)
  assert.equal(boardCalls()[0]?.[2], '--session=lead-node')
})

test('start, seen and finish reach the board with their run', () => {
  const statuses = [
    ['start', '--run=run-1', `--started-at=${STARTED}`],
    ['seen', '--run=run-1'],
    ['finish', '--run=run-1'],
  ].map((args) => run(DASHBOARD, ['test-run', ...args]).status)

  assert.deepEqual(statuses, [0, 0, 0])
  assert.deepEqual(boardCalls(), [
    ['test-run', 'start', '--run=run-1', `--started-at=${STARTED}`],
    ['test-run', 'seen', '--run=run-1'],
    ['test-run', 'finish', '--run=run-1'],
  ])
})

test('join exits 3 with no node, and makes no call', () => {
  const joined = joinRun(['--run=run-1', '--command=pnpm test'])

  assert.deepEqual([joined.status, joined.stdout, joined.stderr], [3, '', ''])
  assert.deepEqual(boardCalls(), [])
})

test('join exits 3 with no board', () => {
  register(SESSION, 'node-1')

  const joined = joinRun(['--run=run-1', '--command=pnpm test'], {
    AI_WORKFLOW_APP_BIN: join(tmpDir, 'absent'),
  })

  assert.deepEqual([joined.status, joined.stdout, joined.stderr], [3, '', ''])
})

test('a board on PATH is looked for: none exits 3, and a search that times out exits 1', () => {
  register(SESSION, 'node-1')
  // A PATH with node and the system tools and no board, so no installed one can be found.
  const bare = join(tmpDir, 'bin')
  mkdirSync(bare)
  symlinkSync(process.execPath, join(bare, 'node'))
  const env = { AI_WORKFLOW_APP_BIN: '', PATH: `${bare}:/usr/bin:/bin` }

  // Makes the PATH search, and only it, outlast its time limit.
  const slow = join(tmpDir, 'slow-lookup.cjs')
  writeFileSync(
    slow,
    `const childProcess = require('node:child_process')
const spawnSync = childProcess.spawnSync
childProcess.spawnSync = (command, args, options) =>
  command === 'command' ? spawnSync('sleep', ['10'], options) : spawnSync(command, args, options)
require('node:module').syncBuiltinESMExports()
`
  )

  const missing = joinRun(['--run=run-1', '--command=pnpm test'], env)
  const timedOut = joinRun(['--run=run-1', '--command=pnpm test'], {
    ...env,
    NODE_OPTIONS: `--require ${slow}`,
  })

  assert.deepEqual([missing.status, missing.stdout, missing.stderr], [3, '', ''])
  assert.deepEqual(
    [timedOut.status, timedOut.stdout, timedOut.stderr],
    [1, '', 'dashboard: test-run join failed: could not look for the board\n']
  )
})

test('a board with no test-run command exits 3, and any other failure exits 1', () => {
  const unknown = run(DASHBOARD, ['test-run', 'seen', '--run=run-1'], {
    BOARD_EXIT: '1',
    BOARD_STDERR: 'No command registered for `test-run`',
  })
  const refused = run(DASHBOARD, ['test-run', 'seen', '--run=run-1'], {
    BOARD_EXIT: '3',
    BOARD_STDERR: 'Test run not found: run-1',
  })

  assert.deepEqual([unknown.status, unknown.stdout], [3, ''])
  assert.deepEqual(
    [refused.status, refused.stdout, refused.stderr],
    [1, '', 'dashboard: test-run seen failed: Test run not found: run-1\n']
  )
})

test('join exits 1 when the session’s registry cannot be read', () => {
  register(SESSION, 'node-1')
  writeFileSync(registryFilePath(SESSION), 'not json')

  const joined = joinRun(['--run=run-1', '--command=pnpm test'])

  assert.deepEqual([joined.status, joined.stdout], [1, ''])
  assert.deepEqual(boardCalls(), [])
})

test('join exits 1, not 3, when the run its lead lookup starts from is gone', () => {
  const gone = spawnSync('true', { timeout: TIMEOUT_MS }).pid

  const joined = joinRun(['--run=run-1', '--command=pnpm test', `--run-pid=${gone}`])

  assert.deepEqual([joined.status, joined.stdout], [1, ''])
  assert.match(joined.stderr, /could not find this session's lead/)
  assert.deepEqual(boardCalls(), [])
})

const register = (
  sessionId: string,
  internalId: string,
  key: string | null = null,
  parentId: string | null = null
): void => {
  upsertRegistryNode(sessionId, {
    internalId,
    externalId: `${sessionId}:${internalId}`,
    key,
    parentId,
  })
}

const joinRun = (args: string[], env: NodeJS.ProcessEnv = {}) =>
  run(DASHBOARD, ['test-run', 'join', ...args, `--joined-at=${JOINED}`], env)

const boardCalls = (): string[][] => {
  const log = join(tmpDir, 'calls')

  return existsSync(log)
    ? readFileSync(log, 'utf8')
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line) as string[])
    : []
}

const run = (command: string, args: string[], env: NodeJS.ProcessEnv = {}, input?: string) => {
  const result = spawnSync(command, args, {
    input,
    encoding: 'utf8',
    timeout: TIMEOUT_MS,
    env: {
      ...process.env,
      HOME: homeDir,
      CLAUDE_CODE_SESSION_ID: SESSION,
      AI_WORKFLOW_APP_BIN: writeBoard(),
      NODE_NO_WARNINGS: '1',
      ...env,
    },
  })

  assert.equal(result.error, undefined, `${command} ${args.join(' ')}: ${result.error?.message}`)

  return result
}

// A stand-in ai-workflow-app that records each argv, and fails when told to.
const writeBoard = (): string => {
  const path = join(tmpDir, 'ai-workflow-app')
  const log = JSON.stringify(join(tmpDir, 'calls'))

  writeFileSync(
    path,
    `#!/usr/bin/env node
const { appendFileSync } = require('node:fs')
appendFileSync(${log}, JSON.stringify(process.argv.slice(2)) + '\\n')
process.stderr.write(process.env.BOARD_STDERR ?? '')
process.exitCode = Number(process.env.BOARD_EXIT ?? 0)
`
  )
  chmodSync(path, 0o755)

  return path
}
