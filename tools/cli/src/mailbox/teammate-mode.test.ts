import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  parseTeammateModeFlag,
  readLegacy,
  readRecordedSettings,
  resolveTeammateMode,
  type SourceRead,
} from './teammate-mode.ts'
import { sessionGlobalScope, storePath } from '../workflow-store/store.ts'

let tmpDir: string
let savedHome: string | undefined

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'teammate-mode-test-'))
  savedHome = process.env.HOME
  process.env.HOME = tmpDir
})

afterEach(() => {
  if (savedHome === undefined) {
    delete process.env.HOME
  } else {
    process.env.HOME = savedHome
  }
  rmSync(tmpDir, { recursive: true, force: true })
})

const none: SourceRead = { ok: true, value: undefined }
const has = (value: unknown): SourceRead => ({ ok: true, value })
const boom = (): never => {
  throw new Error('read past a source that held a value')
}

test('resolveTeammateMode takes the flag, then settings, then legacy, then the default', () => {
  assert.deepEqual(resolveTeammateMode({ flag: () => has('tmux'), settings: boom, legacy: boom }), {
    ok: true,
    mode: 'tmux',
    source: 'flag',
  })
  assert.deepEqual(
    resolveTeammateMode({ flag: () => none, settings: () => has('auto'), legacy: boom }),
    { ok: true, mode: 'auto', source: 'settings' }
  )
  assert.deepEqual(
    resolveTeammateMode({ flag: () => none, settings: () => none, legacy: () => has('iterm2') }),
    { ok: true, mode: 'iterm2', source: 'legacy' }
  )
  assert.deepEqual(
    resolveTeammateMode({ flag: () => none, settings: () => none, legacy: () => none }),
    { ok: true, mode: 'in-process', source: 'default' }
  )
})

test('resolveTeammateMode stops at the source that failed or held an invalid value', () => {
  assert.deepEqual(
    resolveTeammateMode({
      flag: () => none,
      settings: () => ({ ok: false, reason: 'unreadable' }),
      legacy: boom,
    }),
    { ok: false, source: 'settings', reason: 'unreadable' }
  )
  assert.deepEqual(
    resolveTeammateMode({ flag: () => has('panes'), settings: boom, legacy: boom }),
    {
      ok: false,
      source: 'flag',
      reason: '"panes" is not a teammate mode (in-process, auto, tmux, iterm2)',
    }
  )
})

test('parseTeammateModeFlag reads the flag off a ps command line', () => {
  assert.equal(parseTeammateModeFlag('claude --teammate-mode tmux'), 'tmux')
  assert.equal(parseTeammateModeFlag('claude --teammate-mode=iterm2 --resume x'), 'iterm2')
  assert.equal(parseTeammateModeFlag('claude --teammate-mode'), '')
  assert.equal(parseTeammateModeFlag('claude --teammate-mode --resume'), '')
  assert.equal(parseTeammateModeFlag('claude --resume x'), undefined)
  assert.equal(parseTeammateModeFlag('claude --not-teammate-mode tmux'), undefined)
})

test('readRecordedSettings reads the record only for the Claude process that made it', () => {
  const claude = { pid: 10, startedAt: 1000, command: 'claude' }
  const missing = readRecordedSettings('sess-a', claude)
  assert.equal(missing.ok, false)
  assert.match(missing.ok ? '' : missing.reason, /wake mod/)

  const path = storePath(sessionGlobalScope('sess-a'), 'teammate-settings.json')
  mkdirSync(join(path, '..'), { recursive: true })
  const record = (owner: object, teammateMode: unknown) =>
    writeFileSync(path, JSON.stringify({ owner, teammateMode }))

  record({ pid: 11, startedAt: 1000 }, 'tmux')
  const other = readRecordedSettings('sess-a', claude)
  assert.equal(other.ok, false)
  assert.match(other.ok ? '' : other.reason, /another Claude process/)

  record({ pid: 10, startedAt: 999 }, 'tmux')
  const reused = readRecordedSettings('sess-a', claude)
  assert.equal(reused.ok, false)
  assert.match(reused.ok ? '' : reused.reason, /another Claude process/)

  record({ pid: 10, startedAt: 1000 }, null)
  assert.deepEqual(readRecordedSettings('sess-a', claude), { ok: true, value: undefined })

  record({ pid: 10, startedAt: 1000 }, 'tmux')
  assert.deepEqual(readRecordedSettings('sess-a', claude), { ok: true, value: 'tmux' })
})

test('readLegacy treats a missing file as no value and a malformed one as unreadable', () => {
  const path = join(tmpDir, '.claude.json')
  assert.deepEqual(readLegacy(path), { ok: true, value: undefined })

  writeFileSync(path, '{ nope')
  assert.equal(readLegacy(path).ok, false)

  writeFileSync(path, '[]')
  assert.equal(readLegacy(path).ok, false)

  writeFileSync(path, '{ "teammateMode": "auto" }')
  assert.deepEqual(readLegacy(path), { ok: true, value: 'auto' })
})
