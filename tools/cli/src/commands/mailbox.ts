import { readFileSync } from 'node:fs'
import { buildCommand, buildRouteMap } from '@stricli/core'
import { runAgentRun, runAgentRuns, type AgentRunFlags } from '../mailbox/agent-runs.ts'
import { isBoardSession, runCheck } from '../mailbox/check.ts'
import {
  clearFailedTurn,
  markTurnStarted,
  boardItemState,
  boardNodeOf,
  postBoardItem,
  recordFailedTurn,
  type StopFailureInput,
  withdrawBoardItem,
} from '../mailbox/failed-turn.ts'
import { runStopGate } from '../mailbox/stop-gate.ts'
import { runSaveRunTitle } from '../mailbox/run-titles.ts'
import { runTeammates } from '../mailbox/teammate-deaths.ts'
import { runRecordTeammateSettings, runTeammateMode } from '../mailbox/teammate-mode.ts'

const sessionFlag = {
  kind: 'parsed' as const,
  parse: String,
  brief: 'Session id (defaults to CLAUDE_CODE_SESSION_ID)',
  optional: true as const,
}

const checkCommand = buildCommand({
  docs: {
    brief:
      'Run every wake source once — released board answers, dead monitors, dead teammates — print what to wake for, and exit (called by the wake mod)',
  },
  parameters: { flags: { session: sessionFlag }, positional: { kind: 'tuple', parameters: [] } },
  func(flags: { session?: string }) {
    runCheck(flags.session)
  },
})

const stopGateCommand = buildCommand({
  docs: {
    brief: 'Print allow/block: bounded gate the Stop hook calls (does not loop forever)',
  },
  parameters: {
    flags: {
      session: sessionFlag,
      'payload-stdin': {
        kind: 'boolean',
        default: false,
        brief:
          'Read the Stop hook payload from stdin, so a non-teammate background task it lists counts as a wait',
      },
    },
    positional: { kind: 'tuple', parameters: [] },
  },
  func(flags: { session?: string; 'payload-stdin': boolean }) {
    runStopGate(flags.session, flags['payload-stdin'] ? readFileSync(0, 'utf8') : undefined)
  },
})

const teammatesCommand = buildCommand({
  docs: {
    brief:
      "Print this session's teammates as JSON — pid null means no process — plus orphan teammate processes that are not in the roster; dissolved: true means the team's config is gone and the roster is the one last saved for this session",
  },
  parameters: { flags: { session: sessionFlag }, positional: { kind: 'tuple', parameters: [] } },
  func(flags: { session?: string }) {
    runTeammates(flags.session)
  },
})

const teammateModeCommand = buildCommand({
  docs: {
    brief:
      'Print the teammate mode this session runs under, as JSON { mode, source }; exit 3 naming the source that could not be read. --record saves the merged teammateMode setting from stdin (called by the wake mod)',
  },
  parameters: {
    flags: {
      session: sessionFlag,
      record: {
        kind: 'boolean',
        brief: 'Save { "teammateMode": <value or null> } from stdin for this Claude process',
        optional: true,
      },
    },
    positional: { kind: 'tuple', parameters: [] },
  },
  func(flags: { session?: string; record?: boolean }) {
    if (flags.record === true) {
      runRecordTeammateSettings(flags.session, readFileSync(0, 'utf8'))
      return
    }

    runTeammateMode(flags.session)
  },
})

const requiredSessionFlag = {
  kind: 'parsed' as const,
  parse: String,
  brief: 'Raw session id',
}

const turnFailedCommand = buildCommand({
  docs: {
    brief:
      'Record a failed turn from the StopFailure hook payload on stdin, so the next check resumes the session; called by the StopFailure hook',
  },
  parameters: {
    flags: { session: requiredSessionFlag },
    positional: { kind: 'tuple', parameters: [] },
  },
  func(flags: { session: string }) {
    process.env.CLAUDE_CODE_SESSION_ID = flags.session
    recordFailedTurn(
      parseStopFailure(readFileSync(0, 'utf8')),
      flags.session,
      isBoardSession(flags.session),
      postBoardItem(flags.session),
      new Date(),
      boardItemState(flags.session),
      boardNodeOf(flags.session)
    )
  },
})

const turnStartedCommand = buildCommand({
  docs: {
    brief:
      'Record that a turn started, under its prompt id or one generated here; a failure that turn is later than stops printing its failed-turn entry; called by the wake mod',
  },
  parameters: {
    flags: {
      session: requiredSessionFlag,
      'started-at': {
        kind: 'parsed' as const,
        parse: (value: string) => parseInstant(value),
        brief: 'ISO instant the turn began',
      },
      'prompt-id': {
        kind: 'parsed' as const,
        parse: String,
        brief: 'Id of the prompt the turn belongs to',
        optional: true,
      },
    },
    positional: { kind: 'tuple', parameters: [] },
  },
  func(flags: { session: string; 'started-at': string; 'prompt-id'?: string }) {
    markTurnStarted(flags.session, flags['started-at'], flags['prompt-id'])
  },
})

const turnSucceededCommand = buildCommand({
  docs: {
    brief:
      'Record the stopped turn as succeeded and, unless its prompt is provably older than the failed one, clear the failed-turn record and withdraw the board items it holds; called by the Stop hook',
  },
  parameters: {
    flags: {
      session: requiredSessionFlag,
      'prompt-id': {
        kind: 'parsed' as const,
        parse: String,
        brief: 'Id of the prompt whose turn stopped',
        optional: true,
      },
    },
    positional: { kind: 'tuple', parameters: [] },
  },
  func(flags: { session: string; 'prompt-id'?: string }) {
    clearFailedTurn(flags.session, withdrawBoardItem(flags.session), flags['prompt-id'])
  },
})

const agentRunCommand = buildCommand<AgentRunFlags, [string]>({
  docs: {
    brief:
      "Record the start (prints the run id) or the end of an in-process teammate's background command; called by agent-run and test-lock --agent",
  },
  parameters: {
    flags: {
      session: requiredSessionFlag,
      agent: {
        kind: 'parsed',
        parse: String,
        brief: 'The teammate agent id (start)',
        optional: true,
      },
      label: {
        kind: 'parsed',
        parse: String,
        brief: 'The command being run (start)',
        optional: true,
      },
      kind: {
        kind: 'parsed',
        parse: String,
        brief: 'test (default, keeps the teammate busy) or command (start)',
        optional: true,
      },
      pid: { kind: 'parsed', parse: Number, brief: "test-lock's own pid (start)", optional: true },
      run: { kind: 'parsed', parse: String, brief: 'The run id (finish)', optional: true },
      exit: { kind: 'parsed', parse: Number, brief: 'The exit code (finish)', optional: true },
    },
    positional: {
      kind: 'tuple',
      parameters: [{ parse: String, brief: 'start | finish', placeholder: 'action' }],
    },
  },
  func(flags: AgentRunFlags, action: string) {
    runAgentRun(action, flags)
  },
})

const agentRunsCommand = buildCommand({
  docs: {
    brief:
      "Print the in-process teammates' test-lock runs that are finished or lost and not yet told, as JSON; --notified <run id> marks one as told",
  },
  parameters: {
    flags: {
      session: requiredSessionFlag,
      notified: {
        kind: 'parsed',
        parse: String,
        brief: 'Mark this run id as told',
        optional: true,
      },
    },
    positional: { kind: 'tuple', parameters: [] },
  },
  func(flags: { session: string; notified?: string }) {
    runAgentRuns(flags)
  },
})

const parseStopFailure = (raw: string): StopFailureInput => {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null
    if (typeof parsed !== 'object' || parsed === null) {
      return {}
    }

    return {
      session_id: stringField(parsed.session_id),
      error: stringField(parsed.error),
      error_details: stringField(parsed.error_details),
      prompt_id: stringField(parsed.prompt_id),
      last_assistant_message: stringField(parsed.last_assistant_message),
    }
  } catch {
    return {}
  }
}

const stringField = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined

const parseInstant = (value: string): string => {
  if (Number.isNaN(Date.parse(value))) {
    throw new Error(`not a timestamp: ${value}`)
  }

  return value
}

const runTitleCommand = buildCommand({
  docs: {
    brief:
      'Save a Bash call, with its description if any, for the test-lock or agent-run it starts, from the PreToolUse payload on stdin; called by hooks/run-title.sh',
  },
  parameters: { flags: {}, positional: { kind: 'tuple', parameters: [] } },
  func() {
    runSaveRunTitle(readFileSync(0, 'utf8'))
  },
})

export const mailboxRoutes = buildRouteMap({
  routes: {
    'agent-run': agentRunCommand,
    'agent-runs': agentRunsCommand,
    'run-title': runTitleCommand,
    check: checkCommand,
    'stop-gate': stopGateCommand,
    teammates: teammatesCommand,
    'teammate-mode': teammateModeCommand,
    'turn-failed': turnFailedCommand,
    'turn-started': turnStartedCommand,
    'turn-succeeded': turnSucceededCommand,
  },
  docs: {
    brief:
      'Wake-source check for the wake mod, the Stop hook gate, the teammate roster and in-process background commands',
  },
})
