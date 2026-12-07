import { readFileSync } from 'node:fs'
import {
  resolveClaudeCommand,
  resolveClaudeProcess,
  type ClaudeCommand,
} from '../dashboard/lead.ts'
import { atomicWrite, sessionGlobalScope, storePath } from '../workflow-store/store.ts'
import { globalConfigPath } from '../workspace-trust/main.ts'

// The teammate mode a session runs under, and where it came from (FLOW-487). Claude Code takes the
// `--teammate-mode` flag first, then the `teammateMode` setting, and also reads a value older
// versions left in ~/.claude.json; the default is in-process. A mod can read the merged settings
// but never launch flags or ~/.claude.json, so the wake mod records the setting (`--record`) and
// this command reads the flag off the Claude process's command line and ~/.claude.json itself. A
// source that can't be read stops the resolution with its reason: a guess could ignore the user's
// choice.

export const TEAMMATE_MODES = ['in-process', 'auto', 'tmux', 'iterm2'] as const
export type TeammateMode = (typeof TEAMMATE_MODES)[number]
export type ModeSource = 'flag' | 'settings' | 'legacy' | 'default'

export type SourceRead = { ok: true; value: unknown } | { ok: false; reason: string }

export type ModeResult =
  | { ok: true; mode: TeammateMode; source: ModeSource }
  | { ok: false; source: ModeSource; reason: string }

// Each source is read only if every source before it holds no value, so a session started with the
// flag needs neither the record nor ~/.claude.json.
export interface ModeSources {
  flag: () => SourceRead
  settings: () => SourceRead
  legacy: () => SourceRead
}

const SETTINGS_FILE = 'teammate-settings.json'

export const runTeammateMode = (session: string | undefined): void => {
  const sessionId = session ?? process.env.CLAUDE_CODE_SESSION_ID
  let claude: ClaudeCommand | undefined | null | false = false
  const claudeCommand = (): ClaudeCommand | undefined | null => {
    if (claude === false) {
      claude = resolveClaudeCommand()
    }

    return claude
  }

  const result = resolveTeammateMode({
    flag: () => readFlag(claudeCommand()),
    settings: () => readRecordedSettings(sessionId, claudeCommand()),
    legacy: () => readLegacy(globalConfigPath()),
  })
  if (result.ok) {
    process.stdout.write(`${JSON.stringify({ mode: result.mode, source: result.source })}\n`)
    return
  }

  process.stdout.write(`${JSON.stringify({ source: result.source, error: result.reason })}\n`)
  process.stderr.write(
    `mailbox teammate-mode: the ${result.source} source could not be read: ${result.reason}\n`
  )
  process.exitCode = 3
}

// Called by the wake mod with `{ "teammateMode": <the merged setting, or null> }` on stdin.
export const runRecordTeammateSettings = (session: string | undefined, stdin: string): void => {
  const sessionId = session ?? process.env.CLAUDE_CODE_SESSION_ID
  if (sessionId === undefined || sessionId === '') {
    process.stderr.write('mailbox teammate-mode --record: no session id\n')
    process.exitCode = 2
    return
  }

  let value: unknown
  try {
    const parsed = JSON.parse(stdin) as unknown
    if (typeof parsed !== 'object' || parsed === null || !('teammateMode' in parsed)) {
      throw new Error('expected { "teammateMode": <value or null> }')
    }
    value = (parsed as { teammateMode: unknown }).teammateMode
  } catch (error) {
    process.stderr.write(`mailbox teammate-mode --record: ${(error as Error).message}\n`)
    process.exitCode = 2
    return
  }

  const owner = resolveClaudeProcess()
  if (owner === undefined || owner === null) {
    process.stderr.write(
      `mailbox teammate-mode --record: ${owner === null ? 'the process table could not be read' : 'no Claude process found above this command'}\n`
    )
    process.exitCode = 3
    return
  }

  atomicWrite(
    storePath(sessionGlobalScope(sessionId), SETTINGS_FILE),
    `${JSON.stringify({ owner, teammateMode: value ?? null })}\n`
  )
}

export const resolveTeammateMode = (sources: ModeSources): ModeResult => {
  const order: [Exclude<ModeSource, 'default'>, () => SourceRead][] = [
    ['flag', sources.flag],
    ['settings', sources.settings],
    ['legacy', sources.legacy],
  ]
  for (const [source, read] of order) {
    const got = read()
    if (!got.ok) {
      return { ok: false, source, reason: got.reason }
    }
    if (got.value === undefined) {
      continue
    }
    if (!isTeammateMode(got.value)) {
      return {
        ok: false,
        source,
        reason: `${JSON.stringify(got.value)} is not a teammate mode (${TEAMMATE_MODES.join(', ')})`,
      }
    }
    return { ok: true, mode: got.value, source }
  }

  return { ok: true, mode: 'in-process', source: 'default' }
}

// The flag's value on a `ps` command line, '' when the flag is given with none, undefined when it is
// absent. `ps` prints argv unquoted, so a value never holds a space.
export const parseTeammateModeFlag = (command: string): string | undefined => {
  const match = /(?:^|\s)--teammate-mode(?:=(\S*)|\s+(?!-)(\S+)|(?=\s|$))/.exec(command)
  return match === null ? undefined : (match[1] ?? match[2] ?? '')
}

export const readFlag = (claude: ClaudeCommand | undefined | null): SourceRead => {
  if (claude === null) {
    return { ok: false, reason: 'the process table could not be read' }
  }
  if (claude === undefined) {
    return { ok: false, reason: 'no Claude process found above this command' }
  }

  return { ok: true, value: parseTeammateModeFlag(claude.command) }
}

export const readRecordedSettings = (
  sessionId: string | undefined,
  claude: ClaudeCommand | undefined | null
): SourceRead => {
  if (sessionId === undefined || sessionId === '') {
    return { ok: false, reason: 'no session id to find the recorded settings by' }
  }
  // The owner check needs the resolved process, so with none this fails with the flag's reason.
  if (claude === null || claude === undefined) {
    return readFlag(claude)
  }

  const path = storePath(sessionGlobalScope(sessionId), SETTINGS_FILE)
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    return {
      ok: false,
      reason:
        (error as NodeJS.ErrnoException).code === 'ENOENT'
          ? "the wake mod has not recorded this session's settings (is the plugin's mod loaded?)"
          : `${path}: ${(error as Error).message}`,
    }
  }

  let record: { owner?: { pid?: unknown; startedAt?: unknown }; teammateMode?: unknown }
  try {
    record = JSON.parse(raw) as typeof record
  } catch {
    return { ok: false, reason: `${path} is not valid JSON` }
  }
  if (typeof record !== 'object' || record === null || !('teammateMode' in record)) {
    return { ok: false, reason: `${path} holds no teammateMode` }
  }
  if (record.owner?.pid !== claude.pid || record.owner?.startedAt !== claude.startedAt) {
    return {
      ok: false,
      reason: `the recorded settings came from another Claude process; the wake mod has not recorded this one (pid ${claude.pid})`,
    }
  }

  return { ok: true, value: record.teammateMode ?? undefined }
}

export const readLegacy = (path: string): SourceRead => {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { ok: true, value: undefined }
      : { ok: false, reason: `${path}: ${(error as Error).message}` }
  }

  let config: unknown
  try {
    config = JSON.parse(raw)
  } catch {
    return { ok: false, reason: `${path} is not valid JSON` }
  }
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    return { ok: false, reason: `${path} does not hold a JSON object` }
  }

  return { ok: true, value: (config as Record<string, unknown>).teammateMode }
}

const isTeammateMode = (value: unknown): value is TeammateMode =>
  typeof value === 'string' && (TEAMMATE_MODES as readonly string[]).includes(value)
