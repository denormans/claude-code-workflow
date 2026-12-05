import { buildCommand, buildRouteMap } from '@stricli/core'
import { parseNonBlankString } from '../parse.ts'
import { runRecordEntry, runCheck, runBypass, runBanner } from '../workflow-state/run.ts'

const sessionFlag = {
  kind: 'parsed' as const,
  parse: String,
  brief: 'Session id (defaults to CLAUDE_CODE_SESSION_ID)',
  optional: true as const,
}

const agentFlag = {
  kind: 'parsed' as const,
  parse: parseNonBlankString('--agent'),
  brief: "In-process teammate's agent id: use that teammate's own marker, not the session's",
  optional: true as const,
}

const recordEntryCommand = buildCommand({
  docs: {
    brief:
      'Record a workflow-entry marker for this session — does not enter a workflow or mint a board node (for spawned teammates/subagents; the lead already registered the board node)',
  },
  parameters: {
    flags: {
      phase: {
        kind: 'parsed',
        parse: parseNonBlankString('--phase'),
        brief: 'Phase name (e.g. implementation)',
        optional: false,
      },
      key: {
        kind: 'parsed',
        parse: String,
        brief: 'Ticket/epic key this session is working under',
        optional: true,
      },
      session: sessionFlag,
      agent: agentFlag,
    },
    positional: { kind: 'tuple', parameters: [] },
  },
  func(flags: { phase: string; key?: string; session?: string; agent?: string }) {
    runRecordEntry(flags.phase, flags.key, flags.session, flags.agent)
  },
})

const checkCommand = buildCommand({
  docs: {
    brief:
      'Exit 0 if a workflow or bypass is recorded for this session, or with --agent, if that agent has its own marker; exit 3 otherwise (used by the edit gate)',
  },
  parameters: {
    flags: { session: sessionFlag, agent: agentFlag },
    positional: { kind: 'tuple', parameters: [] },
  },
  func(flags: { session?: string; agent?: string }) {
    runCheck(flags.session, flags.agent)
  },
})

const bypassCommand = buildCommand({
  docs: { brief: 'Record a logged, session-scoped exception to the workflow-entry gate' },
  parameters: {
    flags: {
      reason: {
        kind: 'parsed',
        parse: String,
        brief: 'Why the gate is being bypassed',
        optional: false,
      },
      session: sessionFlag,
    },
    positional: { kind: 'tuple', parameters: [] },
  },
  func(flags: { reason: string; session?: string }) {
    runBypass(flags.reason, flags.session)
  },
})

const bannerCommand = buildCommand({
  docs: { brief: 'Print the one-line per-prompt workflow status banner' },
  parameters: {
    flags: { session: sessionFlag },
    positional: { kind: 'tuple', parameters: [] },
  },
  func(flags: { session?: string }) {
    runBanner(flags.session)
  },
})

export const workflowStateRoutes = buildRouteMap({
  routes: {
    'record-entry': recordEntryCommand,
    check: checkCommand,
    bypass: bypassCommand,
    banner: bannerCommand,
  },
  docs: {
    brief: 'Workflow-entry enforcement: record-entry/check/bypass/banner for the edit gate',
  },
})
