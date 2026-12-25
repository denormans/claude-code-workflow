import {
  appendLine,
  readClassified,
  sessionGlobalScope,
  storePath,
} from '../workflow-store/store.ts'

// Each Bash call that names test-lock or agent-run, with the words the agent gave for it, if any.
// Neither script can see its call's description, so a PreToolUse hook (hooks/run-title.sh) saves it
// here before the call runs, and the run looks its own up when it starts. One JSON line for each
// call, only ever appended, because calls made together save at the same time. The file grows by a
// line for each such call for as long as the session lasts, and a lookup reads all of it.

const TITLES_FILE = 'run-titles.jsonl'
const RECORDER = /test-lock|agent-run/

export interface RunTitle {
  // null for the session's main agent.
  agentId: string | null
  command: string
  // Empty when the call had none.
  description: string
}

/** `mailbox run-title`: saves the call in a PreToolUse payload. Exit 3 when it can't be saved. */
export const runSaveRunTitle = (payload: string): void => {
  try {
    saveRunTitle(JSON.parse(payload))
  } catch (err) {
    process.stderr.write(`mailbox run-title: ${(err as Error).message}\n`)
    process.exitCode = 3
  }
}

/**
 * The description of the newest saved call by `agentId` whose command contains `command`; undefined
 * when there is no such call or it had none. Quotes, backslashes and whitespace are ignored, since
 * the shell has already taken them out of the command the run sees. If the shell changed a call's
 * command so that its saved text no longer contains what the run sees, such as by expanding a
 * variable, the run never matches that call: it matches the newest other call that does contain it,
 * if there is one. A newer call with a longer command that contains this one, saved before the run
 * looks itself up, is the one matched. The run shows the matched call's title, or its own command
 * when that call had none or nothing matched.
 */
export const findRunTitle = (
  sessionId: string,
  agentId: string | null,
  command: string
): string | undefined => {
  const read = readClassified(storePath(sessionGlobalScope(sessionId), TITLES_FILE))
  if (read.kind !== 'content') {
    return undefined
  }

  const wanted = bare(command)
  const call = read.content
    .split('\n')
    .flatMap(parseRunTitle)
    .findLast((title) => title.agentId === agentId && bare(title.command).includes(wanted))
  return call?.description || undefined
}

const saveRunTitle = (payload: unknown): void => {
  if (!isObject(payload) || !isObject(payload.tool_input)) {
    return
  }

  const { session_id: sessionId, agent_id: agentId } = payload
  const { command, description } = payload.tool_input
  if (
    typeof sessionId !== 'string' ||
    sessionId === '' ||
    typeof command !== 'string' ||
    !RECORDER.test(command)
  ) {
    return
  }

  const title: RunTitle = {
    agentId: typeof agentId === 'string' ? agentId : null,
    command,
    description: typeof description === 'string' ? description.trim() : '',
  }
  appendLine(storePath(sessionGlobalScope(sessionId), TITLES_FILE), JSON.stringify(title))
}

// A line that isn't a title is skipped, so one bad line costs one title.
const parseRunTitle = (line: string): RunTitle[] => {
  try {
    const parsed: unknown = JSON.parse(line)
    return isRunTitle(parsed) ? [parsed] : []
  } catch {
    return []
  }
}

const bare = (text: string): string => text.replace(/["'\\\s]/g, '')

const isRunTitle = (value: unknown): value is RunTitle =>
  isObject(value) &&
  (value.agentId === null || typeof value.agentId === 'string') &&
  typeof value.command === 'string' &&
  typeof value.description === 'string'

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
