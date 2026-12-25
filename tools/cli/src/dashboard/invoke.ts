import { existsSync } from 'node:fs'
import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { homedir } from 'node:os'
import { setRequestedExitCode } from '../runtime-exit-code.ts'
import { resolveStartDirectory } from './return-link.ts'
import { tryResolveRawSessionId } from './session-id.ts'

// Every spawn below pins an explicit cwd rather than inheriting the caller's (FLOW-233): a
// long-lived process can be launched from a worktree that is later removed out from under it,
// and a child that reads cwd at startup (as ai-workflow-app does) then crashes before running.
// homedir() is a directory that cannot be removed out from under a session, and is already
// storeRoot()'s own anchor, so it introduces no new concept.

// Resolve the external ai-workflow-app binary: explicit env var, else PATH. null = unavailable.
export const resolveDashboardBin = (): string | null => lookUpDashboardBin().bin

export interface DashboardLookup {
  bin: string | null
  // The PATH search did not run to an end, so a null `bin` does not say the app is missing.
  hasFailed: boolean
}

export const lookUpDashboardBin = (): DashboardLookup => {
  const explicit = process.env.AI_WORKFLOW_APP_BIN
  if (explicit) {
    return { bin: existsSync(explicit) ? explicit : null, hasFailed: false }
  }

  const probe = spawnSync('command', ['-v', 'ai-workflow-app'], {
    encoding: 'utf8',
    shell: true,
    timeout: 2000,
    cwd: homedir(),
  })

  const found = probe.stdout?.trim()

  return { bin: found ? found : null, hasFailed: probe.error !== undefined }
}

// Longer than the 60 s the board app follows one workflow run of a hosted write, so for a write that
// is a single run the app gets to say whether it landed. A post with references makes a run for the
// item and one per reference, and can outlast this.
const INVOKE_TIMEOUT_MS = 75_000

// For a call made under a lock other processes wait on.
const LOCKED_INVOKE_TIMEOUT_MS = 5_000

// DASHBOARD_INVOKE_TIMEOUT_MS replaces the default; a value that is not digits making a positive
// safe integer leaves it.
const invokeTimeoutMs = (): number =>
  wholeMilliseconds(process.env.DASHBOARD_INVOKE_TIMEOUT_MS) ?? INVOKE_TIMEOUT_MS

// The limit for a board call made under the teammate-turns lock. DASHBOARD_LOCKED_INVOKE_TIMEOUT_MS
// replaces it, and only tests set that; DASHBOARD_INVOKE_TIMEOUT_MS has no effect on it.
export const lockedInvokeTimeoutMs = (): number =>
  wholeMilliseconds(process.env.DASHBOARD_LOCKED_INVOKE_TIMEOUT_MS) ?? LOCKED_INVOKE_TIMEOUT_MS

const wholeMilliseconds = (value: string | undefined): number | undefined => {
  if (value === undefined || !/^\d+$/.test(value)) {
    return undefined
  }

  const milliseconds = Number(value)

  return Number.isSafeInteger(milliseconds) && milliseconds > 0 ? milliseconds : undefined
}

const SINGLE_LINE = /^[^\n\r\u2028\u2029]+$/

// argv for a flag whose value is free text. Stricli reads a separate value token as a flag when it
// matches FLAG_NAME_VALUE_PATTERN, ALIAS_VALUE_PATTERN, FLAG_SHORTHAND_PATTERN or FLAG_NAME_PATTERN,
// so a value like `--help` must travel inside one `--flag=value` token. FLAG_NAME_VALUE_PATTERN only
// reads that form when the value is non-empty and has no line terminator; any other value would land
// as a stray positional, and no pattern can match such a value as its own token, so it goes separate.
export const flagValueArgs = (flag: string, value: string): string[] =>
  SINGLE_LINE.test(value) ? [`${flag}=${value}`] : [flag, value]

// Availability-gated, loud on error. Returns stdout on success, null when unavailable.
// On an available-but-failing call (including timeout): writes stderr + requests non-zero exit.
// Resolves the binary itself on every call — fine for callers that only need one outcome
// ("did it run"), but a caller that must tell "unavailable" apart from "failed" should not call
// this: two calls in the same request (e.g. an availability check followed by this) each resolve
// independently and can disagree if the binary's availability changes in between. Such a caller
// should resolve once via resolveDashboardBin() and call invokeDashboardBin directly (status.ts
// does this) — that removes the second resolve, and with it the race, entirely.
export const invokeDashboard = (args: string[]): string | null => {
  const bin = resolveDashboardBin()
  if (!bin) return null
  return invokeDashboardBin(bin, args)
}

// Invoke an already-resolved dashboard binary. Loud on error, same as invokeDashboard: writes
// stderr + requests a non-zero exit on an available-but-failing call (including timeout) — unless
// `quiet` is set, in which case it still warns on stderr but leaves the exit code alone. `quiet` is
// load-bearing for the approval guard (item.ts): that guard reads the board before a mutation it
// then still performs, so poisoning the exit code on a failed read would report a failure for an
// item that was actually posted. (No skill retries a failed dashboard post today, so this isn't
// preventing a refuse→retry→refuse loop — it's simply that a read failure must not misreport a
// mutation that succeeded.)
// The call is given `opts.timeoutMs` as it is, or else INVOKE_TIMEOUT_MS, which DASHBOARD_INVOKE_TIMEOUT_MS
// replaces. The CLI test harness sets DASHBOARD_INVOKE_TIMEOUT_MS and DASHBOARD_LOCKED_INVOKE_TIMEOUT_MS
// to 30000 in package.json's `test` script (FLOW-198); a call made under the teammate-turns lock
// passes its own limit, which only the second of them changes.
export const invokeDashboardBin = (
  bin: string,
  args: string[],
  opts?: { quiet?: boolean; timeoutMs?: number }
): string | null => {
  const timeout = opts?.timeoutMs ?? invokeTimeoutMs()
  const result = spawnSync(bin, args, {
    encoding: 'utf8',
    timeout,
    cwd: homedir(),
    env: childEnv(),
  })
  if (result.status !== 0) {
    process.stderr.write(invocationReport(args, outcomeOf(result)))
    if (!opts?.quiet) setRequestedExitCode(result.status ?? 1)
    return null
  }
  return result.stdout ?? ''
}

export interface InvocationOutcome {
  detail: string
  isUnconfirmed: boolean
}

// What to print for a call that didn't succeed. A call whose result is unconfirmed may still have
// reached the board, so it is never reported as failed.
export const invocationReport = (
  args: string[],
  { detail, isUnconfirmed }: InvocationOutcome
): string =>
  isUnconfirmed
    ? `dashboard: ai-workflow-app ${args.join(' ')} could not confirm the result (${detail}). If it was ` +
      'a change, it may have been saved: check the board before you run it again, and do not post the ' +
      'same item by hand.\n'
    : `dashboard: ai-workflow-app ${args.join(' ')} failed: ${detail}\n`

// A call is unconfirmed when the CLI's own time limit killed it, or when the board app says the
// change may still land; every such message from the app contains MAY_STILL_LAND. The time limit is
// tested first: the status of a killed call can be 143, and its stderr can hold an unrelated
// warning, neither of which says why it stopped.
const MAY_STILL_LAND = 'may still land'

const outcomeOf = (result: SpawnSyncReturns<string>): InvocationOutcome => {
  const isTimedOut =
    result.error !== undefined && 'code' in result.error && result.error.code === 'ETIMEDOUT'
  const stderr = result.stderr?.trim() ?? ''
  const detail = isTimedOut
    ? (result.error?.message ?? 'timed out')
    : stderr || result.error?.message || `exit ${result.status}`
  return { detail, isUnconfirmed: isTimedOut || stderr.includes(MAY_STILL_LAND) }
}

// Distinguish "unavailable" (no-op) from "ran". Used by enter/leave/item to gate work when
// the dashboard is unavailable.
export const dashboardAvailable = (): boolean => resolveDashboardBin() !== null

// Spawn the resolved binary and hand the raw outcome back instead of reporting it. `invokeDashboard`
// decides the message itself, which is right for callers that only need "did it run"; `item show`
// must tell an ai-workflow-app build with no `show` route apart from a genuine unknown id, and the
// two need different advice. Returns null only when the binary is unavailable — the same "no-op"
// signal invokeDashboard uses, kept identical so callers can share one guard.
export interface DashboardInvocation {
  stdout: string
  status: number | null
  detail: string
  isUnconfirmed: boolean
}

export const invokeDashboardRaw = (args: string[]): DashboardInvocation | null => {
  const bin = resolveDashboardBin()

  return bin ? invokeDashboardRawBin(bin, args) : null
}

export const invokeDashboardRawBin = (bin: string, args: string[]): DashboardInvocation => {
  const timeout = invokeTimeoutMs()

  const result = spawnSync(bin, args, {
    encoding: 'utf8',
    timeout,
    cwd: homedir(),
    env: childEnv(),
  })

  return {
    stdout: result.stdout ?? '',
    status: result.status,
    ...outcomeOf(result),
  }
}

const childEnv = (): NodeJS.ProcessEnv => {
  const directory = commandDirectory()
  return directory === undefined
    ? process.env
    : { ...process.env, AI_WORKFLOW_APP_DIRECTORY: directory }
}

// The session's start directory, else the current one with no session; undefined when neither can be read, such as
// when the current directory was removed (FLOW-233), and then the variable is left as the environment has it.
const commandDirectory = (): string | undefined => {
  try {
    const rawId = tryResolveRawSessionId()
    return rawId === null ? process.cwd() : resolveStartDirectory(rawId)
  } catch {
    return undefined
  }
}
