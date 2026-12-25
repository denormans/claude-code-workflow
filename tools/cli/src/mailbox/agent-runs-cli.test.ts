import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Drives the real bin/mailbox with the argv shapes bin/test-lock and hooks/wake.ts send.
const MAILBOX = join(import.meta.dirname, '../../../../bin/mailbox')
const SESSION = 'lead-session-cli-test'
const AGENT = 'aimpl-0123456789abcdef'

let tmpDir: string
let homeDir: string

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'agent-runs-cli-test-'))
  homeDir = mkdtempSync(join(tmpdir(), 'agent-runs-cli-test-home-'))
})

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true })
  rmSync(homeDir, { recursive: true, force: true })
})

test('a run is recorded, finished, listed and marked told through the real mailbox command', () => {
  const stub = join(tmpDir, 'ai-workflow-app')
  writeFileSync(stub, '#!/usr/bin/env bash\nexit 0\n')
  chmodSync(stub, 0o755)

  const started = mailbox([
    'agent-run',
    'start',
    '--session',
    SESSION,
    '--agent',
    AGENT,
    '--label',
    'bash -c exit 7',
    '--pid',
    String(process.pid),
  ])
  assert.equal(started.status, 0)
  const runId = started.stdout.trim()
  assert.match(runId, /^[0-9a-f-]{36}$/)

  assert.equal(mailbox(['agent-runs', '--session', SESSION]).stdout, '[]\n')

  const finished = mailbox([
    'agent-run',
    'finish',
    '--session',
    SESSION,
    '--run',
    runId,
    '--exit',
    '7',
  ])
  assert.equal(finished.status, 0)
  assert.equal(finished.stdout, '')

  const listed = mailbox(['agent-runs', '--session', SESSION])
  assert.equal(listed.status, 0)
  const [run] = JSON.parse(listed.stdout) as Record<string, unknown>[]
  assert.equal(run?.runId, runId)
  assert.equal(run?.agentId, AGENT)
  assert.equal(run?.label, 'bash -c exit 7')
  assert.equal(run?.state, 'finished')
  assert.equal(run?.exitCode, 7)

  const marked = mailbox(['agent-runs', '--session', SESSION, '--notified', runId])
  assert.equal(marked.status, 0)
  assert.equal(marked.stdout, '{"marked":true}\n')
  assert.equal(mailbox(['agent-runs', '--session', SESSION]).stdout, '[]\n')
})

test('--kind command is recorded, and an unknown kind is refused with exit 2', () => {
  const stub = join(tmpDir, 'ai-workflow-app')
  writeFileSync(stub, '#!/usr/bin/env bash\nexit 0\n')
  chmodSync(stub, 0o755)
  const start = (kind: string) =>
    mailbox([
      'agent-run',
      'start',
      '--session',
      SESSION,
      '--agent',
      AGENT,
      '--label',
      'pnpm dev',
      '--kind',
      kind,
      '--pid',
      String(process.pid),
    ])

  const refused = start('daemon')
  assert.equal(refused.status, 2)
  assert.equal(refused.stdout, '')

  const started = start('command')
  assert.equal(started.status, 0)
  const runId = started.stdout.trim()
  assert.equal(
    mailbox(['agent-run', 'finish', '--session', SESSION, '--run', runId, '--exit', '0']).status,
    0
  )
  const [run] = JSON.parse(mailbox(['agent-runs', '--session', SESSION]).stdout) as Record<
    string,
    unknown
  >[]
  assert.equal(run?.runId, runId)
  assert.equal(run?.kind, 'command')
})

test('a run started after its call’s title was saved carries the title', () => {
  const stub = join(tmpDir, 'ai-workflow-app')
  writeFileSync(stub, '#!/usr/bin/env bash\nexit 0\n')
  chmodSync(stub, 0o755)
  const command = 'test-lock --agent "aimpl-0123456789abcdef" -- pnpm test'

  const saved = mailbox(
    ['run-title'],
    JSON.stringify({
      session_id: SESSION,
      agent_id: AGENT,
      tool_input: { command, description: 'Running the item tests' },
    })
  )
  assert.deepEqual([saved.status, saved.stdout, saved.stderr], [0, '', ''])
  const started = mailbox([
    'agent-run',
    'start',
    '--session',
    SESSION,
    '--agent',
    AGENT,
    '--label',
    'pnpm test',
    '--pid',
    String(process.pid),
  ])
  assert.equal(started.status, 0)
  const runId = started.stdout.trim()
  mailbox(['agent-run', 'finish', '--session', SESSION, '--run', runId, '--exit', '0'])

  const [run] = JSON.parse(mailbox(['agent-runs', '--session', SESSION]).stdout) as Record<
    string,
    unknown
  >[]
  assert.deepEqual([run?.title, run?.label], ['Running the item tests', 'pnpm test'])
})

test('a start without an agent is refused with exit 2', () => {
  const refused = mailbox([
    'agent-run',
    'start',
    '--session',
    SESSION,
    '--label',
    'x',
    '--pid',
    '1',
  ])
  assert.equal(refused.status, 2)
  assert.equal(refused.stdout, '')
})

// A write can wait 30 s for the lead lock, so the timeout is twice that.
const MAILBOX_TIMEOUT_MS = 60_000

const mailbox = (args: string[], input?: string) => {
  const result = spawnSync(MAILBOX, args, {
    input,
    encoding: 'utf8',
    timeout: MAILBOX_TIMEOUT_MS,
    env: {
      ...process.env,
      HOME: homeDir,
      AI_WORKFLOW_APP_BIN: join(tmpDir, 'ai-workflow-app'),
      NODE_NO_WARNINGS: '1',
    },
  })
  assert.equal(
    result.error,
    undefined,
    `mailbox ${args.join(' ')} failed to run: ${result.error?.message} (signal ${result.signal}, timeout ${MAILBOX_TIMEOUT_MS} ms)`
  )
  return result
}
