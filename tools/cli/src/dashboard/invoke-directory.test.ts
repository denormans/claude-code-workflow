import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, chmodSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { invokeDashboardBin, invokeDashboardRaw } from './invoke.ts'
import { saveLaunchDir } from './return-link.ts'

// The stub prints the AI_WORKFLOW_APP_DIRECTORY it was given, or `<none>`.

const ENV_KEYS = [
  'AI_WORKFLOW_APP_BIN',
  'AI_WORKFLOW_APP_DIRECTORY',
  'CLAUDE_CODE_SESSION_ID',
  'HOME',
] as const

let saved: Map<string, string | undefined>
let originalCwd: string
let tempDirs: string[]

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const writeDirectoryStub = (dir: string): string => {
  const path = join(dir, 'ai-workflow-app')
  writeFileSync(
    path,
    "#!/usr/bin/env node\nconsole.log(process.env.AI_WORKFLOW_APP_DIRECTORY ?? '<none>')\n"
  )
  chmodSync(path, 0o755)
  return path
}

beforeEach(() => {
  originalCwd = process.cwd()
  saved = new Map(ENV_KEYS.map((key) => [key, process.env[key]]))
  tempDirs = []
  process.env.HOME = makeTempDir('rev-156-home-')
  delete process.env.AI_WORKFLOW_APP_DIRECTORY
  // Never the real installed ai-workflow-app; wired tests overwrite this.
  process.env.AI_WORKFLOW_APP_BIN = join(tmpdir(), 'rev-156-no-such-ai-workflow-app')
})

afterEach(() => {
  process.chdir(originalCwd)
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true })
  }
  for (const [key, value] of saved) {
    if (value === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = value
    }
  }
})

test('invokeDashboardBin: names the session start directory, not the current one', () => {
  const stub = writeDirectoryStub(makeTempDir('rev-156-stub-'))
  const startDir = makeTempDir('rev-156-start-')
  process.env.CLAUDE_CODE_SESSION_ID = 'rev-156-session'
  saveLaunchDir('rev-156-session', startDir)
  process.chdir(makeTempDir('rev-156-elsewhere-'))

  const result = invokeDashboardBin(stub, ['session', 'list'])

  assert.equal(result?.trim(), startDir)
})

test('invokeDashboardRaw: names the current directory when there is no session', () => {
  process.env.AI_WORKFLOW_APP_BIN = writeDirectoryStub(makeTempDir('rev-156-stub-'))
  delete process.env.CLAUDE_CODE_SESSION_ID
  const caller = makeTempDir('rev-156-caller-')
  process.chdir(caller)

  const result = invokeDashboardRaw(['item', 'show', '--item', 'item-1'])

  assert.notEqual(result, null, 'the stub resolved, so this is a real spawn')
  assert.equal(result!.stdout.trim(), realpathSync(caller))
})

// Guard, not a regression test: the call must still run (FLOW-233) when the directory can't be read.
test('invokeDashboardBin: names no directory, and still runs, when the current one was removed', () => {
  const stub = writeDirectoryStub(makeTempDir('rev-156-stub-'))
  delete process.env.CLAUDE_CODE_SESSION_ID
  const victim = mkdtempSync(join(tmpdir(), 'rev-156-victim-'))
  process.chdir(victim)
  rmSync(victim, { recursive: true, force: true })

  const result = invokeDashboardBin(stub, ['session', 'list'])

  assert.equal(result?.trim(), '<none>')
})
