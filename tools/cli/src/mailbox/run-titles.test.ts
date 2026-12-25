import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { findRunTitle } from './run-titles.ts'
import { appendLine, sessionGlobalScope, storePath } from '../workflow-store/store.ts'

// Saves through the real bin/mailbox, with the payload shape hooks/run-title.sh pipes to it.
const MAILBOX = join(import.meta.dirname, '../../../../bin/mailbox')
const SESSION = 'lead-session-titles-test'
const AGENT = 'aimpl-0123456789abcdef'
const MAILBOX_TIMEOUT_MS = 60_000

let homeDir: string
let savedHome: string | undefined

beforeEach(() => {
  savedHome = process.env.HOME
  homeDir = mkdtempSync(join(tmpdir(), 'run-titles-test-home-'))
  process.env.HOME = homeDir
})

afterEach(() => {
  if (savedHome === undefined) {
    delete process.env.HOME
  } else {
    process.env.HOME = savedHome
  }

  rmSync(homeDir, { recursive: true, force: true })
})

test('finds the title of a quoted command from the unquoted one its run sees', () => {
  save(AGENT, `test-lock --agent ${AGENT} -- bash -c 'cd /x && pnpm test'`, ' Running the tests ')

  assert.equal(findRunTitle(SESSION, AGENT, 'bash -c cd /x && pnpm test'), 'Running the tests')
})

test('takes the newest of two calls with the same command', () => {
  save(null, 'agent-run -- pnpm build', 'First build')
  save(null, 'agent-run -- pnpm build', 'Second build')

  assert.equal(findRunTitle(SESSION, null, 'pnpm build'), 'Second build')
})

test('gives no title when the newest matching call had no description', () => {
  save(AGENT, 'agent-run -- pnpm dev:web', 'Serving the web app')
  save(AGENT, 'agent-run -- pnpm dev')

  assert.equal(findRunTitle(SESSION, AGENT, 'pnpm dev'), undefined)
})

test('does not give one agent another agent’s title', () => {
  save(AGENT, 'agent-run -- pnpm build', 'Building')

  assert.equal(findRunTitle(SESSION, 'aimpl-other', 'pnpm build'), undefined)
  assert.equal(findRunTitle(SESSION, null, 'pnpm build'), undefined)
  assert.equal(findRunTitle(SESSION, AGENT, 'pnpm build'), 'Building')
})

test('finds nothing for a call that names neither script, a blank description or an unsaved command', () => {
  save(AGENT, 'pnpm lint', 'Linting')
  save(AGENT, 'test-lock -- pnpm test', '  ')
  save(AGENT, 'test-lock -- pnpm typecheck', 'Typechecking')

  assert.deepEqual(
    ['pnpm lint', 'pnpm test', 'pnpm build', 'pnpm typecheck'].map((command) =>
      findRunTitle(SESSION, AGENT, command)
    ),
    [undefined, undefined, undefined, 'Typechecking']
  )
})

test('a malformed line costs only itself', () => {
  save(AGENT, 'test-lock -- pnpm test', 'Testing')
  appendLine(storePath(sessionGlobalScope(SESSION), 'run-titles.jsonl'), '{"agentId":')
  save(AGENT, 'test-lock -- pnpm lint', 'Linting')

  assert.deepEqual(
    [findRunTitle(SESSION, AGENT, 'pnpm test'), findRunTitle(SESSION, AGENT, 'pnpm lint')],
    ['Testing', 'Linting']
  )
})

const save = (agentId: string | null, command: string, description?: string): void => {
  const result = spawnSync(MAILBOX, ['run-title'], {
    encoding: 'utf8',
    timeout: MAILBOX_TIMEOUT_MS,
    env: { ...process.env, HOME: homeDir, NODE_NO_WARNINGS: '1' },
    input: JSON.stringify({
      session_id: SESSION,
      ...(agentId === null ? {} : { agent_id: agentId }),
      tool_input: { command, description },
    }),
  })
  assert.deepEqual(
    [result.error, result.status, result.stdout, result.stderr],
    [undefined, 0, '', '']
  )
}
