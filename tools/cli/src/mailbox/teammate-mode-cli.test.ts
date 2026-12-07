import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Drives the real bin/mailbox under a stand-in Claude process: a bash started with `exec -a`, so the
// `ps` command line of the process the mailbox command walks up to begins with a `claude` path.
const MAILBOX = join(import.meta.dirname, '../../../../bin/mailbox')
const SESSION = 'teammate-mode-cli-test'

let tmpDir: string
let homeDir: string
let configDir: string
let script: string

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'teammate-mode-cli-test-'))
  homeDir = mkdtempSync(join(tmpdir(), 'teammate-mode-cli-test-home-'))
  configDir = mkdtempSync(join(tmpdir(), 'teammate-mode-cli-test-config-'))
  script = join(tmpDir, 'run.sh')
  writeFileSync(
    script,
    [
      '#!/usr/bin/env bash',
      'if [ -n "$RECORD_NULL" ]; then',
      '  printf \'{"teammateMode":null}\' | "$MAILBOX" teammate-mode --record --session "$SESSION" || exit 9',
      'fi',
      '"$MAILBOX" teammate-mode --session "$SESSION"',
      '',
    ].join('\n')
  )
})

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true })
  rmSync(homeDir, { recursive: true, force: true })
  rmSync(configDir, { recursive: true, force: true })
})

test('the flag on the Claude process command line is the mode, with source flag', () => {
  const run = underClaude(['--teammate-mode', 'tmux'], {})
  assert.equal(run.stdout, '{"mode":"tmux","source":"flag"}\n')
  assert.equal(run.stderr, '')
  assert.equal(run.status, 0)
})

test('with no flag and no recorded settings it exits 3 naming the settings source', () => {
  const run = underClaude([], {})
  assert.equal(
    run.stdout,
    '{"source":"settings","error":"the wake mod has not recorded this session\'s settings (is the plugin\'s mod loaded?)"}\n'
  )
  assert.equal(
    run.stderr,
    "mailbox teammate-mode: the settings source could not be read: the wake mod has not recorded this session's settings (is the plugin's mod loaded?)\n"
  )
  assert.equal(run.status, 3)
})

test('a recorded null setting falls through to the legacy file in the config directory', () => {
  writeFileSync(join(configDir, '.claude.json'), '{"teammateMode":"auto"}')
  const run = underClaude([], { RECORD_NULL: '1' })
  assert.equal(run.stdout, '{"mode":"auto","source":"legacy"}\n')
  assert.equal(run.stderr, '')
  assert.equal(run.status, 0)
})

const underClaude = (claudeArgs: string[], extraEnv: Record<string, string>) => {
  const result = spawnSync(
    'bash',
    ['-c', 'exec -a "$FAKE_CLAUDE" bash "$@"', 'bash', script, ...claudeArgs],
    {
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        ...process.env,
        HOME: homeDir,
        NODE_NO_WARNINGS: '1',
        CLAUDE_CONFIG_DIR: configDir,
        FAKE_CLAUDE: join(tmpDir, 'claude'),
        MAILBOX,
        SESSION,
        ...extraEnv,
      },
    }
  )
  assert.equal(result.error, undefined, `stand-in claude failed to run: ${result.error?.message}`)
  return result
}
