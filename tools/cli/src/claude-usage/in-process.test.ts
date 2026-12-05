import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { collectClaudeUsage } from './main.ts'
import { summarizeWholeReads, type WholeReadEvent } from './whole-reads.ts'

// An in-process teammate shares its lead's session id and writes its transcript under the lead's
// `subagents/` directory, beside a meta file whose `taskKind` is `in_process_teammate`. Its spawn
// record in the lead's transcript carries its `agent_id`, which is the file stem after `agent-`.
const LEAD_SESSION = 'lead-1'
const TEAMMATE_AGENT_ID = 'aimpl-a-0123456789abcdef'
const SECOND_TEAMMATE_AGENT_ID = 'aimpl-b-fedcba9876543210'

test('an in-process teammate and its sub-agents count under its own role and ticket, its lead under team-lead', async () => {
  const fixture = createFixture()
  try {
    writeWorkflowFile(fixture.claudeDir, 'FLOW-100')
    writeAgentMarker(fixture.claudeDir, TEAMMATE_AGENT_ID, 'FLOW-200')
    writeLeadTranscript(fixture, { prompt: 'Build it.' })
    writeTeammateTranscript(fixture, 700)
    writeSubagent(fixture, 'a1111111111111111', 50, {
      agentType: 'web-fetch',
      parentAgentId: TEAMMATE_AGENT_ID,
      spawnDepth: 1,
    })
    writeSubagent(fixture, 'a2222222222222222', 30, {
      agentType: 'Explore',
      parentAgentId: 'a1111111111111111',
      spawnDepth: 2,
    })
    writeSubagent(fixture, 'a3333333333333333', 20, {
      agentType: 'workflow:researcher',
      spawnDepth: 1,
    })

    const report = await collect(fixture.claudeDir)
    const lead = report.perTicket?.tickets.find((row) => row.ticket === 'FLOW-100')
    const teammate = report.perTicket?.tickets.find((row) => row.ticket === 'FLOW-200')
    assert.ok(lead !== undefined, 'the lead keeps its own ticket')
    assert.ok(teammate !== undefined, "the teammate's own marker gives it its own ticket")

    assert.deepEqual(lead.tokensByRole, { 'team-lead': 120 })
    assert.deepEqual(lead.tokensByRoleModel['team-lead'], { 'claude-opus-5': 100 })
    assert.deepEqual(lead.tokensBySubagent['team-lead'], { 'workflow:researcher': 20 })
    assert.equal(lead.sessions, 1)

    assert.deepEqual(teammate.tokensByRole, { implementer: 780 })
    assert.deepEqual(teammate.tokensByRoleModel.implementer, { 'claude-sonnet-5': 700 })
    assert.deepEqual(teammate.tokensBySubagent.implementer, { 'web-fetch': 50, Explore: 30 })
    assert.equal(teammate.teammateTokens, 780)
    assert.equal(teammate.sessions, 1)

    const coverage = report.perTicket?.coverage
    assert.equal(coverage?.totalTokens, 900, 'every response is counted exactly once')
    assert.equal(coverage?.tokensWithTicket, 900)
    assert.equal(coverage?.sessions, 2, 'the teammate counts as a session of its own')
    assert.equal(coverage?.tokensBySource['workflow-state'], 900)
  } finally {
    fixture.cleanup()
  }
})

test('an in-process teammate with no marker of its own takes its spawn prompt --key, then its lead ticket', async () => {
  const withKey = createFixture()
  const withoutKey = createFixture()
  try {
    writeWorkflowFile(withKey.claudeDir, 'FLOW-100')
    writeLeadTranscript(withKey, {
      prompt: 'First run workflow-state record-entry --phase implementation --key FLOW-300',
    })
    writeTeammateTranscript(withKey, 700)

    writeWorkflowFile(withoutKey.claudeDir, 'FLOW-100')
    writeLeadTranscript(withoutKey, { prompt: 'Build it.' })
    writeTeammateTranscript(withoutKey, 700)

    const keyed = await collect(withKey.claudeDir)
    const keyedRow = keyed.perTicket?.tickets.find((row) => row.ticket === 'FLOW-300')
    assert.deepEqual(keyedRow?.tokensByRole, { implementer: 700 })
    assert.equal(keyed.perTicket?.coverage.tokensBySource['spawn-prompt'], 700)

    const inherited = await collect(withoutKey.claudeDir)
    const inheritedRow = inherited.perTicket?.tickets.find((row) => row.ticket === 'FLOW-100')
    assert.deepEqual(inheritedRow?.tokensByRole, { 'team-lead': 100, implementer: 700 })
    assert.equal(inherited.perTicket?.coverage.tokensBySource.inherited, 700)
    assert.equal(inheritedRow?.sessions, 2)
  } finally {
    withKey.cleanup()
    withoutKey.cleanup()
  }
})

test('a response copied into both the lead and an in-process teammate transcript keeps its tokens but no attribution', async () => {
  const fixture = createFixture()
  try {
    writeWorkflowFile(fixture.claudeDir, 'FLOW-100')
    writeAgentMarker(fixture.claudeDir, TEAMMATE_AGENT_ID, 'FLOW-200')
    writeLeadTranscript(fixture, {
      prompt: 'Build it.',
      extra: [usageLine({ requestId: 'shared', model: 'claude-sonnet-5', input: 40 })],
    })
    writeTeammateTranscript(fixture, 700, [
      usageLine({ requestId: 'shared', model: 'claude-sonnet-5', input: 40 }),
    ])

    const report = await collect(fixture.claudeDir)
    const coverage = report.perTicket?.coverage
    assert.equal(coverage?.totalTokens, 840, 'the shared response is counted once')
    assert.equal(coverage?.tokensWithTicket, 800, 'the shared response belongs to neither ticket')
  } finally {
    fixture.cleanup()
  }
})

test("summarizeWholeReads gives an in-process teammate's reads its own role, not its lead's", () => {
  const events: WholeReadEvent[] = [
    {
      kind: 'whole-read',
      sessionId: LEAD_SESSION,
      subagent: false,
      date: '2026-12-04',
      chars: 30000,
    },
    {
      kind: 'whole-read',
      sessionId: LEAD_SESSION,
      subagent: false,
      date: '2026-12-04',
      chars: 40000,
      inProcessAgentId: TEAMMATE_AGENT_ID,
    },
  ]

  const report = summarizeWholeReads(
    events,
    (_sessionId, inProcessAgentId) =>
      inProcessAgentId === TEAMMATE_AGENT_ID ? 'implementer' : 'team-lead',
    () => true
  )

  assert.deepEqual(
    report.rows.map((row) => [row.role, row.wholeReads, row.chars]),
    [
      ['team-lead', 1, 30000],
      ['implementer', 1, 40000],
    ]
  )
})

test('a null or non-object meta file leaves a sub-agent counted under its lead and the report intact', async () => {
  const fixture = createFixture()
  try {
    writeWorkflowFile(fixture.claudeDir, 'FLOW-100')
    writeLeadTranscript(fixture, { prompt: 'Build it.' })
    writeTeammateTranscript(fixture, 700)
    writeSubagent(fixture, 'a1111111111111111', 50, null)
    writeSubagent(fixture, 'a2222222222222222', 30, {
      agentType: 'Explore',
      parentAgentId: 'a1111111111111111',
    })
    writeSubagent(fixture, 'a3333333333333333', 20, [])

    const report = await collect(fixture.claudeDir)
    const row = report.perTicket?.tickets.find((ticket) => ticket.ticket === 'FLOW-100')
    assert.deepEqual(row?.tokensByRole, { 'team-lead': 200, implementer: 700 })
    assert.deepEqual(row?.tokensBySubagent['team-lead'], {
      unknown: 70,
      Explore: 30,
    })
    assert.equal(report.perTicket?.coverage.totalTokens, 900)
  } finally {
    fixture.cleanup()
  }
})

test("large reads and refusals follow an in-process teammate's own role, each teammate once", async () => {
  const fixture = createFixture()
  try {
    writeWorkflowFile(fixture.claudeDir, 'FLOW-100')
    writeLeadTranscript(fixture, {
      prompt: 'Build it.',
      extra: [
        JSON.stringify({
          type: 'user',
          sessionId: LEAD_SESSION,
          toolUseResult: {
            status: 'teammate_spawned',
            prompt: 'Build it.',
            agent_id: SECOND_TEAMMATE_AGENT_ID,
            teammate_id: 'impl-b@session-lead',
            agent_type: 'workflow:implementer',
            tmux_session_name: 'in-process',
          },
        }),
        ...readLines('lead-read', largeText),
      ],
    })
    writeTeammateTranscript(fixture, 700, [
      ...readLines('teammate-read', largeText),
      refusalLine('teammate-refusal'),
    ])
    writeLines(join(fixture.subagentDir, `agent-${SECOND_TEAMMATE_AGENT_ID}.jsonl`), [
      usageLine({ requestId: 'second-request', model: 'claude-sonnet-5', input: 10 }),
      refusalLine('second-refusal'),
    ])
    writeFileSync(
      join(fixture.subagentDir, `agent-${SECOND_TEAMMATE_AGENT_ID}.meta.json`),
      JSON.stringify({
        agentType: 'impl-b',
        name: 'impl-b',
        spawnDepth: 0,
        taskKind: 'in_process_teammate',
        teamName: 'session-lead',
        spawnedAgentType: 'workflow:implementer',
      })
    )

    const report = await collectClaudeUsage({
      claudeDir: fixture.claudeDir,
      projectDirectory: '/unused',
      allProjects: true,
      utc: true,
      wholeReads: true,
      stderr: () => {},
    })
    assert.deepEqual(
      report.wholeReads?.rows.map((row) => [
        row.role,
        row.wholeReads,
        row.chars,
        row.refusals,
        row.filesRefusedTwice,
      ]),
      [
        ['team-lead', 1, 24001, 0, 0],
        ['implementer', 1, 24001, 2, 0],
      ]
    )
  } finally {
    fixture.cleanup()
  }
})

test("a branch ticket is admitted by a project key seen only in an in-process teammate's marker", async () => {
  const fixture = createFixture()
  try {
    writeAgentMarker(fixture.claudeDir, TEAMMATE_AGENT_ID, 'NOVEL-100')
    writeLeadTranscript(fixture, { prompt: 'Build it.' })
    writeTeammateTranscript(fixture, 700)
    writeLines(join(fixture.projectDir, 'sibling-1.jsonl'), [
      JSON.stringify({
        requestId: 'sibling-request',
        timestamp: '2026-12-04T12:00:00Z',
        sessionId: 'sibling-1',
        gitBranch: 'NOVEL-200',
        message: {
          id: 'message-sibling-request',
          model: 'claude-opus-5',
          usage: {
            input_tokens: 5,
            output_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
        },
      }),
    ])

    const report = await collect(fixture.claudeDir)
    const row = report.perTicket?.tickets.find((ticket) => ticket.ticket === 'NOVEL-200')
    assert.equal(row?.totalTokens, 5)
    assert.equal(report.perTicket?.coverage.tokensBySource['git-branch'], 5)
  } finally {
    fixture.cleanup()
  }
})

type Fixture = { claudeDir: string; projectDir: string; subagentDir: string; cleanup: () => void }

const createFixture = (): Fixture => {
  const claudeDir = mkdtempSync(join(tmpdir(), 'claude-usage-in-process-test-'))
  const projectDir = join(claudeDir, 'projects', 'project-alpha')
  const subagentDir = join(projectDir, LEAD_SESSION, 'subagents')
  mkdirSync(subagentDir, { recursive: true })
  mkdirSync(join(claudeDir, 'workflow-state', 'sessions', LEAD_SESSION), { recursive: true })
  return {
    claudeDir,
    projectDir,
    subagentDir,
    cleanup: () => rmSync(claudeDir, { recursive: true, force: true }),
  }
}

const collect = (claudeDir: string) =>
  collectClaudeUsage({
    claudeDir,
    projectDirectory: '/unused',
    allProjects: true,
    utc: true,
    perTicket: true,
  })

const writeWorkflowFile = (claudeDir: string, key: string): void => {
  writeFileSync(
    join(claudeDir, 'workflow-state', 'sessions', LEAD_SESSION, 'workflow-lead.json'),
    JSON.stringify({ workflow: { phase: 'implementation', via: 'dashboard-enter', key } })
  )
}

// The name `workflow-state record-entry --agent` gives the marker, written out here rather than
// imported so the fixture pins the on-disk name the reader must find.
const writeAgentMarker = (claudeDir: string, agentId: string, key: string): void => {
  const name = `agent-workflow-${createHash('sha256').update(agentId).digest('hex')}.json`
  writeFileSync(
    join(claudeDir, 'workflow-state', 'sessions', LEAD_SESSION, name),
    JSON.stringify({ workflow: { phase: 'implementation', via: 'record-entry', key } })
  )
}

const writeLeadTranscript = (
  fixture: Fixture,
  { prompt, extra = [] }: { prompt: string; extra?: string[] }
): void => {
  writeLines(join(fixture.projectDir, `${LEAD_SESSION}.jsonl`), [
    JSON.stringify({
      type: 'user',
      sessionId: LEAD_SESSION,
      toolUseResult: {
        status: 'teammate_spawned',
        prompt,
        agent_id: TEAMMATE_AGENT_ID,
        teammate_id: 'impl-a@session-lead',
        agent_type: 'workflow:implementer',
        tmux_session_name: 'in-process',
      },
    }),
    usageLine({ requestId: 'lead-request', model: 'claude-opus-5', input: 100 }),
    ...extra,
  ])
}

const writeTeammateTranscript = (fixture: Fixture, input: number, extra: string[] = []): void => {
  writeLines(join(fixture.subagentDir, `agent-${TEAMMATE_AGENT_ID}.jsonl`), [
    usageLine({ requestId: 'teammate-request', model: 'claude-sonnet-5', input }),
    ...extra,
  ])
  writeFileSync(
    join(fixture.subagentDir, `agent-${TEAMMATE_AGENT_ID}.meta.json`),
    JSON.stringify({
      agentType: 'impl-a',
      name: 'impl-a',
      spawnDepth: 0,
      taskKind: 'in_process_teammate',
      teamName: 'session-lead',
      spawnedAgentType: 'workflow:implementer',
    })
  )
}

const largeText = 'x'.repeat(24001)

const readLines = (id: string, text: string): string[] => [
  JSON.stringify({
    type: 'assistant',
    sessionId: LEAD_SESSION,
    timestamp: '2026-12-04T12:00:00Z',
    message: {
      content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: '/r/big.md' } }],
    },
  }),
  JSON.stringify({
    type: 'user',
    sessionId: LEAD_SESSION,
    timestamp: '2026-12-04T12:00:00Z',
    message: { content: [{ type: 'tool_result', tool_use_id: id, content: text }] },
  }),
]

const refusalLine = (id: string): string =>
  JSON.stringify({
    type: 'user',
    sessionId: LEAD_SESSION,
    timestamp: '2026-12-04T12:00:00Z',
    message: {
      content: [
        {
          type: 'tool_result',
          tool_use_id: id,
          is_error: true,
          content:
            'PreToolUse:Read hook error: [/plugin/hooks/large-read-gate.sh]: Reading /r/big.md whole ' +
            'is refused by the large-read gate: it is 41000 bytes, over the 20000-byte\nlimit',
        },
      ],
    },
  })

const writeSubagent = (fixture: Fixture, agentId: string, input: number, meta: unknown): void => {
  writeLines(join(fixture.subagentDir, `agent-${agentId}.jsonl`), [
    usageLine({ requestId: `request-${agentId}`, model: 'claude-haiku-5', input }),
  ])
  writeFileSync(join(fixture.subagentDir, `agent-${agentId}.meta.json`), JSON.stringify(meta))
}

const usageLine = ({
  requestId,
  model,
  input,
}: {
  requestId: string
  model: string
  input: number
}): string =>
  JSON.stringify({
    requestId,
    timestamp: '2026-12-04T12:00:00Z',
    sessionId: LEAD_SESSION,
    message: {
      id: `message-${requestId}`,
      model,
      usage: {
        input_tokens: input,
        output_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
    },
  })

const writeLines = (path: string, lines: string[]): void => {
  writeFileSync(path, `${lines.join('\n')}\n`)
}
