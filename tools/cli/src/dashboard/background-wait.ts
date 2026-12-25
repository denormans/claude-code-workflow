import { readFileSync } from 'node:fs'
import { resolveDashboardBin } from './invoke.ts'
import { resolveRawSessionId } from './session-id.ts'
import { clearLeadWait, leadStopped } from './teammate-turns.ts'
import { loadWatchedFor } from '../pr-monitor/state.ts'
import { setRequestedExitCode } from '../runtime-exit-code.ts'

/** One piece of background work in the board's shape. */
export interface BackgroundTask {
  type: string
  label: string
  // Left out when there is no command, or when the label already is the command.
  command?: string
}

const LABEL_MAX = 120
const COMMAND_MAX = 500
const TEAMMATE_TYPE = 'teammate'
const WATCHED_PR_TASK_TYPE = 'pr-monitor'
// A call to either recorder with --agent: by bare name or path, quoted or not, behind a prefix such
// as `cd /x && ` or `CI=1 `. It is an in-process teammate's run, whose own record says when it ends
// (mailbox/agent-runs.ts). This matches the command's text, so it can be wrong both ways. A
// recorded run it does not match, such as one with a redirection before `--agent` or one started
// through a variable or a script, keeps its payload copy in the stop tasks beside the recorded run
// until the lead's next turn. A command it does match is dropped even when no record lists it, such
// as a run that could not be recorded or a command of the session's own that quotes the form.
const TEAMMATE_RUN =
  /(?:^|[^A-Za-z0-9_.-])(?:test-lock|agent-run)["']?(?:\s|\\\n)+--agent(?:\s|\\\n)/
const LABEL_FIELDS = ['command', 'tool', 'name', 'description'] as const
const DESCRIBED_LABEL_FIELDS = ['description', 'command', 'tool', 'name'] as const
const SUBAGENT_LABEL_FIELDS = ['description', 'agent_type'] as const

/**
 * Records the caller's background wait on its own board leaves, or clears it.
 *
 * `payload` is the Stop hook's JSON text; null means clear; a payload with `recordedBefore` (an
 * ISO instant) is refused. A payload is recorded through `leadStopped`, under the lead's lock: its
 * tasks and any background work the lead's teammates have, or a clear while a teammate is in the
 * middle of a turn or when there is nothing to list, and nothing at all when the lock cannot be
 * claimed in time. An in-process teammate's `test-lock --agent` and `agent-run --agent`
 * commands are dropped from the payload's tasks when `TEAMMATE_RUN` matches them: the payload lists
 * them as they were when the lead stopped, and `leadStopped` lists the ones still running. A clear
 * is `clearLeadWait`, one locked step: it removes a recorded Stop older than `recordedBefore` (any
 * Stop when there is none), so a later teammate turn change does not restore the cleared tasks, and
 * clears every own leaf without the bound, which includes a teammate re-record written after the
 * bound on top of that older Stop. With no such Stop it clears each own leaf, limited to a wait
 * recorded before `recordedBefore` when one is given. A lock that cannot be claimed in time changes
 * nothing. Only the session's own leaves are touched, so a caller with no leaf of its own records
 * nothing. A teammate has one only once the board holds a node it owns (permission-hold.sh nests
 * one under its lead when it first asks for a permission); until then its Stop records nothing. It
 * deliberately omits the lead's leaves, unlike a heartbeat: a teammate's wait on the lead's node
 * would collide with the lead's own record and clear. A teammate's busy turns reach its lead's
 * record through `teammate-turns.ts`, not through the payload. Every board call is quiet, because
 * a failed record must never fail the stop or the turn that triggered it.
 */
export const runWait = (
  session: string | undefined,
  payload: string | null,
  recordedBefore?: string
): void => {
  if (payload !== null && recordedBefore !== undefined) {
    process.stderr.write('--recorded-before needs --clear\n')
    setRequestedExitCode(1)
    return
  }

  const bin = resolveDashboardBin()
  if (bin === null) {
    return
  }

  try {
    const rawId = resolveRawSessionId(session)
    if (payload !== null) {
      leadStopped(rawId, [
        ...backgroundTasksFromStopPayload(withoutTeammateRuns(JSON.parse(payload))),
        ...watchedPrTasks(rawId),
      ])
      return
    }

    clearLeadWait(rawId, recordedBefore)
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
    setRequestedExitCode(1)
  }
}

/** Reads the whole of stdin, where the Stop hook pipes its payload. */
export const readStdin = (): string => readFileSync(0, 'utf8')

/**
 * Maps the Stop payload's `background_tasks` to board tasks, leaving teammates out: the engine
 * reports an idle teammate as running, so a teammate entry cannot tell a busy teammate from an idle
 * one. The label of a shell task or a Monitor is its description, the words the agent gave for it,
 * and its command goes in `command`; with no description the label is the command. Any other task's
 * label is the most specific text the engine gives for its type, falling back to its description
 * and then the type itself (a subagent's is its description, then its agent type). Both are clipped
 * so a long command cannot flood the card. A payload with no list, or entries that are not objects,
 * yields no tasks: the engine's contract may grow, and an unknown shape must read as "not waiting"
 * rather than fail the stop.
 */
export const backgroundTasksFromStopPayload = (payload: unknown): BackgroundTask[] => {
  if (!isObject(payload) || !Array.isArray(payload.background_tasks)) {
    return []
  }

  return payload.background_tasks
    .filter(isObject)
    .filter((task) => task.type !== TEAMMATE_TYPE)
    .map((task) => {
      const type = typeof task.type === 'string' && task.type !== '' ? task.type : 'task'
      return toBackgroundTask(
        type,
        firstText(task, labelFields(task.type)) ?? type,
        firstText(task, ['command'])
      )
    })
}

/**
 * The PRs this session watches that owe the user no item, as board tasks: such a PR is a wait the
 * wake mod answers, so a session parked on one is waiting on it, not idle. The label names the PR
 * as `owner/repo#N`.
 */
export const watchedPrTasks = (rawSessionId: string): BackgroundTask[] =>
  loadWatchedFor(rawSessionId)
    .filter(({ owedItem }) => owedItem === null)
    .map((pr) => toBackgroundTask(WATCHED_PR_TASK_TYPE, `Watching ${pr.repo}#${pr.prNumber}`))

// The payload without the shell tasks whose raw command is a teammate's recorded run, tested before
// any label is clipped to LABEL_MAX.
const withoutTeammateRuns = (payload: unknown): unknown => {
  if (!isObject(payload) || !Array.isArray(payload.background_tasks)) {
    return payload
  }

  return {
    ...payload,
    background_tasks: payload.background_tasks.filter(
      (task) =>
        !(isObject(task) && typeof task.command === 'string' && TEAMMATE_RUN.test(task.command))
    ),
  }
}

/**
 * A teammate's background task as its lead's card shows it: the teammate's name, then the task. A
 * shell task with no `command` has its whole command as its label, so when the name pushes that past
 * the clip the command is carried apart.
 */
export const teammateTask = (name: string, task: BackgroundTask): BackgroundTask => {
  const text = `${name}: ${task.label}`
  const label = clip(text, LABEL_MAX)

  if (task.type === 'shell' && task.command === undefined && label !== text) {
    return { type: task.type, label, command: task.label }
  }

  return { ...task, label }
}

/** A task in the board's shape, both texts clipped, without a command the label already gives in full. */
export const toBackgroundTask = (type: string, text: string, command?: string): BackgroundTask => {
  const label = clip(text, LABEL_MAX)

  return command === undefined || command === label
    ? { type, label }
    : { type, label, command: clip(command, COMMAND_MAX) }
}

const labelFields = (type: unknown): readonly string[] => {
  if (type === 'subagent') {
    return SUBAGENT_LABEL_FIELDS
  }

  return type === 'shell' || type === 'monitor' ? DESCRIBED_LABEL_FIELDS : LABEL_FIELDS
}

const firstText = (
  task: Record<string, unknown>,
  fields: readonly string[]
): string | undefined => {
  for (const field of fields) {
    const value = task[field]
    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim()
    }
  }

  return undefined
}

const clip = (text: string, max: number): string => {
  const characters = Array.from(text)

  return characters.length > max ? `${characters.slice(0, max - 1).join('')}…` : text
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
