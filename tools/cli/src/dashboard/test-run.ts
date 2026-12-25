import { findRunTitle } from '../mailbox/run-titles.ts'
import { setRequestedExitCode } from '../runtime-exit-code.ts'
import { toBackgroundTask } from './background-wait.ts'
import { flagValueArgs, invokeDashboardRawBin, lookUpDashboardBin } from './invoke.ts'
import { resolveLeadSessionId } from './lead.ts'
import { loadRegistry, registryLeaves, registryRoot } from './registry.ts'
import { tryResolveRawSessionId } from './session-id.ts'

// bin/test-lock's watcher stops for good on this exit: no board, no node for this session, or a
// board that has no `test-run` command. Any other failure exits 1, and the watcher tries again.
const NOT_TRACKED = 3
const UNKNOWN_COMMAND = 'No command registered'

export interface TestRunJoin {
  run: string
  command: string
  joinedAt: string
  startedAt?: string
  agent?: string
  // The test-lock that runs it, where a lead lookup starts.
  runPid?: number
}

/**
 * Puts a run in the test line of the board node this session is on, or its lead's when it has none.
 * With neither, nothing is recorded and no node is opened.
 */
export const runTestRunJoin = ({
  run,
  command,
  joinedAt,
  startedAt,
  agent,
  runPid,
}: TestRunJoin): void => {
  const rawId = tryResolveRawSessionId()
  const node = rawId === null ? undefined : (nodeOf(rawId) ?? leadNode(rawId, runPid))

  if (rawId === null || node === undefined) {
    setRequestedExitCode(NOT_TRACKED)
    return
  }

  const title = findRunTitle(rawId, agent ?? null, command) ?? command
  const task = toBackgroundTask('shell', title, command)

  report([
    'join',
    ...flagValueArgs('--session', node),
    ...flagValueArgs('--run', run),
    ...flagValueArgs('--title', task.label),
    ...flagValueArgs('--command', task.command ?? task.label),
    ...flagValueArgs('--joined-at', joinedAt),
    ...(startedAt === undefined ? [] : flagValueArgs('--started-at', startedAt)),
  ])
}

export const runTestRunStart = (run: string, startedAt: string): void => {
  report(['start', ...flagValueArgs('--run', run), ...flagValueArgs('--started-at', startedAt)])
}

export const runTestRunSeen = (run: string): void => {
  report(['seen', ...flagValueArgs('--run', run)])
}

export const runTestRunFinish = (run: string): void => {
  report(['finish', ...flagValueArgs('--run', run)])
}

// The sole leaf, or the root when there are several.
const nodeOf = (rawId: string): string | undefined => {
  const nodes = loadRegistry(rawId)
  const leaves = registryLeaves(nodes)
  const node = leaves.length > 1 ? (registryRoot(nodes) ?? leaves.at(0)) : leaves.at(0)

  return node?.internalId
}

const leadNode = (rawId: string, runPid: number | undefined): string | undefined => {
  const lead = resolveLeadSessionId(runPid)

  if (lead === null) {
    throw new Error(
      "could not find this session's lead: the process table could not be read, or the run is gone"
    )
  }

  return lead === undefined || lead === rawId ? undefined : nodeOf(lead)
}

const report = (args: string[]): void => {
  const { bin, hasFailed } = lookUpDashboardBin()

  if (bin === null) {
    if (hasFailed) {
      process.stderr.write(`dashboard: test-run ${args[0]} failed: could not look for the board\n`)
    }

    setRequestedExitCode(hasFailed ? 1 : NOT_TRACKED)
    return
  }

  const result = invokeDashboardRawBin(bin, ['test-run', ...args])

  if (result.status === 0) {
    return
  }

  process.stderr.write(`dashboard: test-run ${args[0]} failed: ${result.detail}\n`)
  setRequestedExitCode(result.detail.includes(UNKNOWN_COMMAND) ? NOT_TRACKED : 1)
}
