import type { AgentInfo, SessionSendResult, ToolCallResult } from 'claude-code'
import { test, expect, mock, type TestBody } from 'claude-code/testing'
import { parseAgentRuns } from './wake.js'

declare const setTimeout: (handler: (value: unknown) => void, ms: number) => unknown

// A test hook answering a `$` call returns `{ value }`, though the typings name the bare result.
const answer = <T>(value: T) => ({ value }) as never

const CHECK_MS = 180_000
const BEAT_MS = 300_000

test('wakes once per released answer, and only once a check reports it', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  let stdout = ''
  const argvs: string[][] = []
  const submitted: string[] = []
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => answer('sess-1'))
  on('process.run', ($, e) => {
    if (e.argv[1] === 'agent-runs') {
      return answer({ exitCode: 0, stdout: '[]', stderr: '' })
    }

    argvs.push([...e.argv])
    return answer({ exitCode: 0, stdout, stderr: '' })
  })
  on('prompt.submit', ($, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await clock.advance(CHECK_MS)
  expect(submitted).toEqual([])
  expect(argvs[0]?.slice(1)).toEqual(['check', '--session', 'sess-1'])

  stdout = '[dashboard] item q1 (question): ship it\n'
  await clock.advance(CHECK_MS)
  expect(submitted).toEqual(['[dashboard] item q1 (question): ship it'])

  await clock.advance(CHECK_MS)
  expect(submitted.length).toBe(1)
})

test('does not check while a main-loop turn runs; a subagent turn ending does not end it', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  let checks = 0
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => answer('sess-1'))
  on('process.run', ($, e) => {
    if (e.argv[1] === 'check') {
      checks += 1
    }

    return answer({ exitCode: 0, stdout: '', stderr: '' })
  })
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await $.turn.start({ text: 'hi', turnId: 't1' })
  await clock.advance(CHECK_MS)
  expect(checks).toBe(0)

  await $.turn.complete({
    reason: 'answer',
    answer: '',
    durationMs: 0,
    isAborted: false,
    turnId: 't2',
    agentId: 'sub-1',
  })
  await clock.advance(CHECK_MS)
  expect(checks).toBe(0)

  await $.turn.complete({
    reason: 'answer',
    answer: '',
    durationMs: 0,
    isAborted: false,
    turnId: 't1',
  })
  await clock.advance(CHECK_MS)
  expect(checks).toBe(1)
})

test('drops a delivered answer whole, even when its text runs over several lines', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on, { 'delivered-board-items:sess-1': ['q1'] })
  const submitted: string[] = []
  const stdout =
    '[dashboard] item q1 (question): line one\nline two\n[x] a bracketed third line\n' +
    '[team] dead-teammate impl — no process is running\n'
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => answer('sess-1'))
  on('process.run', () => answer({ exitCode: 0, stdout, stderr: '' }))
  on('prompt.submit', ($, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await clock.advance(CHECK_MS)
  expect(submitted).toEqual(['[team] dead-teammate impl — no process is running'])
})

test('a failing check holds its answers back but still delivers its death line', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  let exitCode = 1
  const submitted: string[] = []
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => answer('sess-1'))
  on('process.run', () =>
    answer({
      exitCode,
      stdout: '[dashboard] item q1 (question): yes\n[team] dead-teammate impl — gone\n',
      stderr: '',
    })
  )
  on('prompt.submit', ($, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await clock.advance(CHECK_MS)
  expect(submitted).toEqual(['[team] dead-teammate impl — gone'])

  exitCode = 0
  await clock.advance(CHECK_MS)
  expect(submitted[1]).toBe('[dashboard] item q1 (question): yes\n[team] dead-teammate impl — gone')
})

test('a death line is delivered when a turn runs during the check; its answers wait', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  let isFirst = true
  const submitted: string[] = []
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => answer('sess-1'))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('process.run', async (_$, e) => {
    if (e.argv[1] === 'agent-runs') {
      return answer({ exitCode: 0, stdout: '[]', stderr: '' })
    }

    if (isFirst) {
      isFirst = false
      await $.turn.start({ text: 'hi', turnId: 't1' })
      await $.turn.complete({
        reason: 'answer',
        answer: '',
        durationMs: 0,
        isAborted: false,
        turnId: 't1',
      })
    }
    return answer({
      exitCode: 0,
      stdout:
        '[dashboard] item q1 (question): yes\n[renovate-pr-monitor] dead-monitor o/r — gone\n',
      stderr: '',
    })
  })
  on('prompt.submit', ($, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await clock.advance(CHECK_MS)
  expect(submitted).toEqual(['[renovate-pr-monitor] dead-monitor o/r — gone'])

  await clock.advance(CHECK_MS)
  expect(submitted[1]).toBe(
    '[dashboard] item q1 (question): yes\n[renovate-pr-monitor] dead-monitor o/r — gone'
  )
})

test('a PR change after a delivered answer is its own entry and is submitted', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on, { 'delivered-board-items:sess-1': ['q1'] })
  const submitted: string[] = []
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => answer('sess-1'))
  on('process.run', () =>
    answer({
      exitCode: 0,
      stdout:
        '[dashboard] item q1 (question): yes\n[pr-monitor] changes detected on o/r#1\n  [CLOSED] closed\n',
      stderr: '',
    })
  )
  on('prompt.submit', ($, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await clock.advance(CHECK_MS)
  expect(submitted).toEqual(['[pr-monitor] changes detected on o/r#1\n  [CLOSED] closed'])
})

test('a partial check does not prune the delivered list', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on, { 'delivered-board-items:sess-1': ['q1'] })
  let exitCode = 3
  const submitted: string[] = []
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => answer('sess-1'))
  on('process.run', () =>
    answer({
      exitCode,
      stdout: exitCode === 3 ? '' : '[dashboard] item q1 (question): a\n',
      stderr: '',
    })
  )
  on('prompt.submit', ($, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await clock.advance(CHECK_MS)
  exitCode = 0
  await clock.advance(CHECK_MS)
  expect(submitted).toEqual([])
})

test('a multi-line answer, continuation lines indented by check, is one entry', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  const submitted: string[] = []
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => answer('sess-1'))
  on('process.run', () =>
    answer({
      exitCode: 0,
      stdout: '[dashboard] item q1 (question): see below\n  [team] keep it\n',
      stderr: '',
    })
  )
  on('prompt.submit', ($, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await clock.advance(CHECK_MS)
  await clock.advance(CHECK_MS)
  await clock.advance(CHECK_MS)
  expect(submitted).toEqual(['[dashboard] item q1 (question): see below\n  [team] keep it'])
})

test('a partial check records what it delivered, so the next complete check stays quiet', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  let exitCode = 3
  const submitted: string[] = []
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => answer('sess-1'))
  on('process.run', () =>
    answer({ exitCode, stdout: '[dashboard] item q2 (question): b\n', stderr: '' })
  )
  on('prompt.submit', ($, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await clock.advance(CHECK_MS)
  exitCode = 0
  await clock.advance(CHECK_MS)
  expect(submitted).toEqual(['[dashboard] item q2 (question): b'])
})

test('a submit that rejects leaves the answer to be delivered by the next check', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  const submitted: string[] = []
  let attempts = 0
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => answer('sess-1'))
  on('process.run', () =>
    answer({ exitCode: 0, stdout: '[dashboard] item q1 (question): ship it\n', stderr: '' })
  )
  on('prompt.submit', ($, e) => {
    attempts += 1
    if (attempts === 1) {
      throw new Error('refused')
    }

    submitted.push(e.text)
    return { text: e.text }
  })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await clock.advance(CHECK_MS).catch(() => undefined)
  expect(attempts).toBe(1)
  expect(submitted).toEqual([])

  await clock.advance(CHECK_MS)
  expect(submitted).toEqual(['[dashboard] item q1 (question): ship it'])
})

test('a session with nobody at the prompt never checks', async ($, on) => {
  const clock = mock.clock(on)
  let checks = 0
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => answer('sess-1'))
  on('process.run', () => {
    checks += 1
    return answer({ exitCode: 0, stdout: '', stderr: '' })
  })
  await $.session.start({ cwd: '/tmp', surface: null, isInteractive: false })

  await clock.advance(CHECK_MS)
  expect(checks).toBe(0)
})

test('follows the session id after the process moves to another session', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  let sessionId = 'sess-1'
  const argvs: string[][] = []
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => answer(sessionId))
  on('process.run', ($, e) => {
    argvs.push([...e.argv])
    return answer({ exitCode: 0, stdout: '', stderr: '' })
  })
  on('tool.call', () => ({ deny: 'stubbed' }))
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await clock.advance(CHECK_MS)
  expect(argvs.map((argv) => argv.slice(1))).toContainEqual(['check', '--session', 'sess-1'])

  const runsBeforeSwitch = argvs.length
  sessionId = 'sess-2'
  await $.tool.call({ tool: 'Bash', command: 'true' })
  await clock.advance(CHECK_MS)
  const runsAfterSwitch = argvs.slice(runsBeforeSwitch).map((argv) => argv.slice(1))
  expect(runsAfterSwitch).toContainEqual(['check', '--session', 'sess-2'])
  expect(runsAfterSwitch).toContainEqual(['session', 'heartbeat', '--session', 'sess-2'])
  expect(runsAfterSwitch.flat()).not.toContain('sess-1')
})

test('keeps delivered answers per session, so a switch reads the new session record', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on, { 'delivered-board-items:sess-1': ['q1'] })
  let sessionId = 'sess-1'
  const submitted: string[] = []
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => answer(sessionId))
  on('process.run', () =>
    answer({ exitCode: 0, stdout: '[dashboard] item q1 (question): yes\n', stderr: '' })
  )
  on('prompt.submit', ($, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await clock.advance(CHECK_MS)
  expect(submitted).toEqual([])

  sessionId = 'sess-2'
  await clock.advance(CHECK_MS)
  expect(submitted).toEqual(['[dashboard] item q1 (question): yes'])
})

// A process.run stub that tells beats from checks by argv[1] and answers a check with no output.
const stubRuns = (on: Parameters<typeof mock.clock>[0]) => {
  const beats: string[][] = []
  const checks: string[][] = []
  const state = { isBeatRejected: false }
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => answer('sess-1'))
  on('process.run', ($, e) => {
    if (e.argv[2] === 'heartbeat') {
      beats.push([...e.argv])
      if (state.isBeatRejected) {
        throw new Error('timed out')
      }
    } else if (e.argv[1] === 'check') {
      checks.push([...e.argv])
    }

    return answer({ exitCode: 0, stdout: '', stderr: '' })
  })
  on('tool.call', () => ({ deny: 'stubbed' }))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  return { beats, checks, state }
}

test('beats after a tool call, once per interval', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  const { beats } = stubRuns(on)
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await $.tool.call({ tool: 'Bash', command: 'true' })
  await clock.advance(60_000)
  expect(beats.length).toBe(1)
  expect(beats[0]?.slice(1)).toEqual(['session', 'heartbeat', '--session', 'sess-1'])

  await $.tool.call({ tool: 'Bash', command: 'true' })
  await clock.advance(60_000)
  expect(beats.length).toBe(1)

  await clock.advance(BEAT_MS)
  expect(beats.length).toBe(2)
})

test('never beats without activity', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  const { beats, checks } = stubRuns(on)
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await clock.advance(3 * BEAT_MS)
  expect(beats.length).toBe(0)
  expect(checks.length).toBeGreaterThan(0)
})

test('beats while a main-loop turn runs', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  const { beats, checks } = stubRuns(on)
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await $.turn.start({ text: 'hi', turnId: 't1' })
  await $.tool.call({ tool: 'Bash', command: 'true' })
  await clock.advance(60_000)
  expect(beats.length).toBe(1)
  expect(checks.length).toBe(0)
})

test('a turn end counts as activity', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  const { beats } = stubRuns(on)
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await $.turn.start({ text: 'hi', turnId: 't1' })
  await $.turn.complete({
    reason: 'answer',
    answer: '',
    durationMs: 0,
    isAborted: false,
    turnId: 't1',
  })
  await clock.advance(60_000)
  expect(beats.length).toBe(1)
})

test('every run that can call the board gets a 5 s limit', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  const runs: { argv: string[]; env: Record<string, string> | undefined }[] = []
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => answer('sess-1'))
  on('process.run', ($, e) => {
    runs.push({ argv: [...e.argv], env: e.init?.env })
    return answer({ exitCode: 0, stdout: '', stderr: '' })
  })
  on('tool.call', () => ({ deny: 'stubbed' }))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await $.turn.start({ text: 'hi', turnId: 't1' })
  await $.tool.call({ tool: 'Bash', command: 'true' })
  await $.turn.complete({
    reason: 'answer',
    answer: '',
    durationMs: 0,
    isAborted: false,
    turnId: 't1',
  })
  await clock.advance(60_000)
  await clock.advance(CHECK_MS)

  const boardRuns = runs.filter(
    ({ argv }) =>
      argv[0]?.endsWith('/bin/dashboard') || argv[1] === 'check' || argv[1] === 'agent-runs'
  )
  expect(boardRuns.flatMap(({ argv }) => argv)).toEqual(
    expect.arrayContaining(['wait', 'turn-start', 'heartbeat', 'check'])
  )
  expect(boardRuns.map(({ env }) => env)).toEqual(
    boardRuns.map(() => ({ DASHBOARD_INVOKE_TIMEOUT_MS: '5000' }))
  )
})

test('a rejected beat does not cost the tick its check', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  const { beats, checks, state } = stubRuns(on)
  state.isBeatRejected = true
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await $.tool.call({ tool: 'Bash', command: 'true' })
  await clock.advance(CHECK_MS)
  expect(beats.length).toBe(1)
  expect(checks.length).toBe(1)
})

test('a session with nobody at the prompt never beats', async ($, on) => {
  const clock = mock.clock(on)
  const { beats } = stubRuns(on)
  await $.session.start({ cwd: '/tmp', surface: null, isInteractive: false })

  await $.turn.complete({
    reason: 'answer',
    answer: '',
    durationMs: 0,
    isAborted: false,
    turnId: 't1',
  })
  await clock.advance(BEAT_MS)
  expect(beats.length).toBe(0)
})

test('a main-loop turn start clears the background wait; a subagent turn start does not', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const argvs: string[][] = []
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => answer('sess-1'))
  on('process.run', ($, e) => {
    argvs.push([...e.argv])
    return answer({ exitCode: 0, stdout: '', stderr: '' })
  })
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  const beforeMs = Date.now()
  await $.turn.start({ text: 'hi', turnId: 't1' })
  const afterMs = Date.now()
  await Promise.resolve()
  await Promise.resolve()
  const waitClears = () => argvs.filter((argv) => argv[2] === 'wait')
  expect(waitClears().length).toBe(1)
  const [, verb, sub, clear, flag, instant, sessionFlag, sessionId] = waitClears()[0]!
  expect([verb, sub, clear, flag, sessionFlag, sessionId]).toEqual([
    'session',
    'wait',
    '--clear',
    '--recorded-before',
    '--session',
    'sess-1',
  ])
  expect(new Date(instant!).toISOString()).toBe(instant)
  expect(Date.parse(instant!)).toBeGreaterThanOrEqual(beforeMs)
  expect(Date.parse(instant!)).toBeLessThanOrEqual(afterMs)

  await $.turn.start({ text: 'sub', turnId: 't2', agentId: 'agent-1' })
  await Promise.resolve()
  await Promise.resolve()
  expect(argvs.length).toBe(3)
})

test('a main-loop turn start runs the board turn-start, with --interactive only for an interactive session; a subagent turn start runs nothing', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const argvs: string[][] = []
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => answer('sess-1'))
  on('process.run', ($, e) => {
    argvs.push([...e.argv])
    return answer({ exitCode: 0, stdout: '', stderr: '' })
  })
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  const turnStarts = () => argvs.filter((argv) => argv[2] === 'turn-start')
  const flush = async () => {
    await Promise.resolve()
    await Promise.resolve()
  }

  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
  const firstBeforeMs = Date.now()
  await $.turn.start({ text: 'hi', turnId: 't1' })
  const firstAfterMs = Date.now()
  await flush()
  expect(turnStarts().length).toBe(1)
  const [, verb, sub, startedFlag, instant, sessionFlag, sessionId, ...rest] = turnStarts()[0]!
  expect([verb, sub, startedFlag, sessionFlag, sessionId, rest]).toEqual([
    'session',
    'turn-start',
    '--started-at',
    '--session',
    'sess-1',
    ['--interactive'],
  ])
  expect(new Date(instant!).toISOString()).toBe(instant)
  expect(Date.parse(instant!)).toBeGreaterThanOrEqual(firstBeforeMs)
  expect(Date.parse(instant!)).toBeLessThanOrEqual(firstAfterMs)

  await $.turn.start({ text: 'sub', turnId: 't2', agentId: 'agent-1' })
  await flush()
  expect(turnStarts().length).toBe(1)

  await $.session.start({ cwd: '/tmp', surface: null, isInteractive: false })
  const beforeMs = Date.now()
  await $.turn.start({ text: 'again', turnId: 't3' })
  const afterMs = Date.now()
  await flush()
  expect(turnStarts().length).toBe(2)
  const second = turnStarts()[1]!
  expect(second.slice(2, 4)).toEqual(['turn-start', '--started-at'])
  expect(second.slice(5)).toEqual(['--session', 'sess-1'])
  expect(new Date(second[4]!).toISOString()).toBe(second[4])
  expect(Date.parse(second[4]!)).toBeGreaterThanOrEqual(beforeMs)
  expect(Date.parse(second[4]!)).toBeLessThanOrEqual(afterMs)
})

test('turn.start marks the turn start for failed-turn recovery with the turn start time', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const argvs: string[][] = []
  let promptId: string | undefined = 'prompt-1'
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => answer('sess-1'))
  on('session.info', () => answer({ promptId }))
  on('process.run', ($, e) => {
    argvs.push([...e.argv])
    return answer({ exitCode: 0, stdout: '', stderr: '' })
  })
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
  const flush = async (): Promise<void> => {
    for (let tick = 0; tick < 10; tick += 1) {
      await Promise.resolve()
    }
  }

  const beforeMs = Date.now()
  await $.turn.start({ text: 'hi', turnId: 't1' })
  const afterMs = Date.now()
  await flush()
  const marks = argvs.filter((argv) => argv[1] === 'turn-started')
  expect(marks.length).toBe(1)
  const [, verb, sessionFlag, sessionId, startedFlag, instant, promptFlag, promptValue] = marks[0]!
  expect([verb, sessionFlag, sessionId, startedFlag, promptFlag, promptValue]).toEqual([
    'turn-started',
    '--session',
    'sess-1',
    '--started-at',
    '--prompt-id',
    'prompt-1',
  ])
  expect(new Date(instant!).toISOString()).toBe(instant)
  expect(Date.parse(instant!)).toBeGreaterThanOrEqual(beforeMs)
  expect(Date.parse(instant!)).toBeLessThanOrEqual(afterMs)

  await $.turn.start({ text: 'sub', turnId: 't2', agentId: 'agent-1' })
  await flush()
  expect(argvs.filter((argv) => argv[1] === 'turn-started').length).toBe(1)

  promptId = undefined
  await $.turn.start({ text: 'again', turnId: 't3' })
  await flush()
  const later = argvs.filter((argv) => argv[1] === 'turn-started')
  expect(later.length).toBe(2)
  expect(later[1]).not.toContain('--prompt-id')
})

test('a failed-turn entry is submitted on a usable read and held when a turn started during the check', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  let isFirst = true
  const submitted: string[] = []
  const entry = '[turn] failed-turn server_error at 2026-01-01T00:00:00.000Z: cut off.'
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => answer('sess-1'))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('process.run', async (_ctx, e) => {
    if (e.argv[1] !== 'check') {
      return answer({ exitCode: 0, stdout: '', stderr: '' })
    }

    if (isFirst) {
      isFirst = false
      await $.turn.start({ text: 'hi', turnId: 't1' })
      await $.turn.complete({
        reason: 'answer',
        answer: '',
        durationMs: 0,
        isAborted: false,
        turnId: 't1',
      })
    }

    return answer({ exitCode: 0, stdout: `${entry}\n`, stderr: '' })
  })
  on('prompt.submit', ($, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await clock.advance(CHECK_MS)
  expect(submitted).toEqual([])

  await clock.advance(CHECK_MS)
  expect(submitted).toEqual([entry])
})

test('a failed-turn entry is held when a turn starts while the delivered list is read', async ($, on) => {
  const clock = mock.clock(on)
  let isFirst = true
  const submitted: string[] = []
  const entry = '[turn] failed-turn server_error at 2026-01-01T00:00:00.000Z: cut off.'
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => answer('sess-1'))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('store.get', async () => {
    if (isFirst) {
      isFirst = false
      await $.turn.start({ text: 'hi', turnId: 't1' })
      await $.turn.complete({
        reason: 'answer',
        answer: '',
        durationMs: 0,
        isAborted: false,
        turnId: 't1',
      })
    }

    return answer(undefined)
  })
  on('store.set', () => answer(undefined))
  on('process.run', () => answer({ exitCode: 0, stdout: `${entry}\n`, stderr: '' }))
  on('prompt.submit', ($, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await clock.advance(CHECK_MS)
  expect(submitted).toEqual([])

  await clock.advance(CHECK_MS)
  expect(submitted).toEqual([entry])
})

test('a failed-turn entry is split from a team entry and repeats until a turn starts', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  let isFirst = true
  const submitted: string[] = []
  const turnEntry = '[turn] failed-turn server_error at 2026-01-01T00:00:00.000Z: cut off.'
  const teamEntry = '[team] dead-teammate impl — gone'
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => answer('sess-1'))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('process.run', async (_ctx, e) => {
    if (e.argv[1] !== 'check') {
      return answer({ exitCode: 0, stdout: '', stderr: '' })
    }

    if (isFirst) {
      isFirst = false
      await $.turn.start({ text: 'hi', turnId: 't1' })
      await $.turn.complete({
        reason: 'answer',
        answer: '',
        durationMs: 0,
        isAborted: false,
        turnId: 't1',
      })
    }

    return answer({ exitCode: 0, stdout: `${teamEntry}\n${turnEntry}\n`, stderr: '' })
  })
  on('prompt.submit', ($, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await clock.advance(CHECK_MS)
  expect(submitted).toEqual([teamEntry])

  await clock.advance(CHECK_MS)
  expect(submitted[1]).toBe(`${teamEntry}\n${turnEntry}`)

  await clock.advance(CHECK_MS)
  expect(submitted[2]).toBe(`${teamEntry}\n${turnEntry}`)
})

test('a rejected turn-start clear neither fails the turn nor goes unhandled', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  let clears = 0
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => answer('sess-1'))
  on('process.run', () => {
    clears += 1
    throw new Error('timed out')
  })
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await $.turn.start({ text: 'hi', turnId: 't1' })
  await new Promise((resolve) => setTimeout(resolve, 10))

  expect(clears).toBe(3)
})

const TICK_MS = 60_000

const mateAgent = (status: string, kind = 'in_process_teammate') => ({
  id: 'amate-1',
  name: 'mate',
  kind,
  status,
  type: 'workflow:implementer',
  teammateId: 'mate@session-x',
})

interface SyncedMember {
  status: string
  failedSeqs?: number[]
  shutdownRequested?: boolean
}

interface Sync {
  members: SyncedMember[]
  seq: number
  shutdownRequested: string[]
  shutdownWithdrawn: string[]
}

// Wires the handlers every team test needs: the session, a `process.run` that records each
// `teammates-sync` call's stdin (and a marker in `order`), and an `agent.list` over `agents`.
// `control` steers what the stubbed CLI does: the session id the mod reads, the exit code a sync
// answers with, and whether a sync waits (in `held`) until the test releases it. The next
// `holdNextLists` `agent.list` answers wait, in `heldLists`, in the same way, and answer with the
// list as it was when asked.
const wireTeam = (on: Parameters<TestBody>[1], agents: object[]) => {
  const syncs: Sync[] = []
  const order: string[] = []
  const control = {
    session: 'sess-1',
    exitCode: 0,
    hold: false,
    held: [] as (() => void)[],
    holdNextLists: 0,
    heldLists: [] as (() => void)[],
    toolResult: { result: 'ok' } as ToolCallResult,
    holdTool: false,
    heldTools: [] as (() => void)[],
  }
  const sessions: string[] = []
  let checks = 0
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => answer(control.session))
  on('agent.list', async () => {
    const listed = [...agents]
    if (control.holdNextLists > 0) {
      control.holdNextLists -= 1
      await new Promise<void>((resolve) => control.heldLists.push(resolve))
    }

    return answer(listed)
  })
  on('process.run', async ($, e) => {
    if (e.argv[2] === 'teammates-sync') {
      order.push('sync')
      syncs.push(JSON.parse(String(e.init?.stdin)))
      sessions.push(String(e.argv[4]))
      if (control.hold) {
        await new Promise<void>((resolve) => control.held.push(resolve))
      }

      return answer({ exitCode: control.exitCode, stdout: '', stderr: '' })
    }

    if (e.argv[1] === 'check') {
      checks += 1
    }

    return answer({ exitCode: 0, stdout: '', stderr: '' })
  })
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('tool.call', async () => {
    order.push('tool')
    if (control.holdTool) {
      await new Promise<void>((resolve) => control.heldTools.push(resolve))
    }

    return control.toolResult
  })
  return { syncs, order, sessions, control, checks: () => checks }
}

const flushSyncs = () => new Promise((resolve) => setTimeout(resolve, 10))

const teammateTurnComplete = (reason: 'answer' | 'error') => ({
  reason,
  answer: '',
  durationMs: 0,
  isAborted: false,
  turnId: 'tm',
  agentId: 'amate-1',
})

test('a teammate’s turn start does not hold back the check', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  const team = wireTeam(on, [])
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await $.turn.start({ text: 'hi', turnId: 't1' })
  await $.turn.complete({
    reason: 'answer',
    answer: '',
    durationMs: 0,
    isAborted: false,
    turnId: 't1',
  })
  await $.turn.start({ text: 'go', turnId: 't2', agentId: 'amate-1' })
  await clock.advance(CHECK_MS)

  expect(team.checks()).toBe(1)
})

test('a teammate’s turn start syncs it running', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const team = wireTeam(on, [mateAgent('idle')])
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await $.turn.start({ text: 'go', turnId: 't2', agentId: 'amate-1' })
  await flushSyncs()

  expect(team.syncs.length).toBe(1)
  expect(team.syncs[0]?.members[0]?.status).toBe('running')
})

test('a teammate’s turn end syncs it idle while the list still says running, and failed on an error', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const team = wireTeam(on, [mateAgent('running')])
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await $.turn.complete(teammateTurnComplete('answer'))
  await $.turn.start({ text: 'go', turnId: 't3', agentId: 'amate-1' })
  await flushSyncs()
  await $.turn.complete(teammateTurnComplete('error'))

  expect(team.syncs.map((s) => s.members[0]?.status)).toEqual(['idle', 'running', 'failed'])
})

test('the lead’s SendMessage syncs the addressed teammate running before the call returns', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const team = wireTeam(on, [mateAgent('idle')])
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await $.tool.call({ tool: 'SendMessage', tool_use_id: 'tu-1', to: 'mate', message: 'go' })
  team.order.push('returned')

  expect(team.order).toEqual(['tool', 'sync', 'returned'])
  expect(team.syncs[0]?.members[0]?.status).toBe('running')
})

test('a shutdown request marks the teammate’s departure planned', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const team = wireTeam(on, [mateAgent('idle')])
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await $.tool.call({
    tool: 'SendMessage',
    tool_use_id: 'tu-2',
    to: 'mate',
    message: { type: 'shutdown_request' },
  })

  expect(team.syncs[0]?.members[0]?.shutdownRequested).toBe(true)
})

test('a sync’s seq is taken when its event fires, not when its list read returns', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const team = wireTeam(on, [mateAgent('idle')])
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  team.control.holdNextLists = 1
  await $.turn.start({ text: 'go', turnId: 't2', agentId: 'amate-1' })
  await $.turn.complete(teammateTurnComplete('answer'))
  team.control.heldLists[0]?.()
  await flushSyncs()

  const seqOf = (status: string) => team.syncs.find((s) => s.members[0]?.status === status)?.seq
  expect(team.syncs.length).toBe(2)
  expect(seqOf('idle')).toBeGreaterThan(seqOf('running') ?? Number.POSITIVE_INFINITY)
})

test('a team equal to the last saved one is still sent while another sync is running', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const team = wireTeam(on, [mateAgent('idle')])
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await $.turn.complete(teammateTurnComplete('answer'))
  team.control.hold = true
  await $.turn.start({ text: 'go', turnId: 't2', agentId: 'amate-1' })
  await flushSyncs()
  const ended = $.turn.complete(teammateTurnComplete('answer'))
  await flushSyncs()
  team.control.hold = false
  for (const release of team.control.held) {
    release()
  }

  await ended
  expect(team.syncs.map((s) => s.members[0]?.status)).toEqual(['idle', 'running', 'idle'])
})

test('a sync whose list read is still pending keeps a later equal team from being skipped', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const team = wireTeam(on, [mateAgent('idle')])
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await $.turn.complete(teammateTurnComplete('answer'))
  team.control.holdNextLists = 1
  await $.turn.start({ text: 'go', turnId: 't2', agentId: 'amate-1' })
  await $.turn.complete(teammateTurnComplete('answer'))
  team.control.heldLists[0]?.()
  await flushSyncs()

  expect(team.syncs.map((s) => s.members[0]?.status)).toEqual(['idle', 'idle', 'running'])
  expect(team.syncs[1]!.seq).toBeGreaterThan(team.syncs[2]!.seq)
})

test('a saved failure is not sent again when the lead messages the teammate', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  const team = wireTeam(on, [mateAgent('idle')])
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await $.turn.complete(teammateTurnComplete('error'))
  await $.tool.call({ tool: 'SendMessage', tool_use_id: 'tu-4', to: 'mate', message: 'go' })
  await clock.advance(TICK_MS)

  expect(team.syncs.map((s) => s.members[0]?.status)).toEqual(['failed', 'running', 'failed'])
  expect(team.syncs.map((s) => s.members[0]?.failedSeqs?.length)).toEqual([1, undefined, undefined])
})

test('an unsaved failure survives the lead messaging the teammate', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  const team = wireTeam(on, [mateAgent('idle')])
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  team.control.exitCode = 3
  await $.turn.complete(teammateTurnComplete('error'))
  team.control.exitCode = 0
  await $.tool.call({ tool: 'SendMessage', tool_use_id: 'tu-5', to: 'mate', message: 'go' })
  await clock.advance(TICK_MS)

  expect(team.syncs.map((s) => s.members[0]?.status)).toEqual(['failed', 'running', 'failed'])
  const [token] = team.syncs[0]?.members[0]?.failedSeqs ?? []
  expect(token).toEqual(expect.any(Number))
  expect(team.syncs.map((s) => s.members[0]?.failedSeqs)).toEqual([[token], [token], undefined])
})

test('a failed teammate stays failed in later syncs until its next turn', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  const team = wireTeam(on, [mateAgent('idle')])
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  team.control.exitCode = 3
  await $.turn.complete(teammateTurnComplete('error'))
  team.control.exitCode = 0
  await clock.advance(TICK_MS)
  await $.turn.start({ text: 'go', turnId: 't2', agentId: 'amate-1' })
  await flushSyncs()
  await $.turn.complete(teammateTurnComplete('answer'))
  await clock.advance(TICK_MS)

  expect(team.syncs.map((s) => s.members[0]?.status)).toEqual([
    'failed',
    'failed',
    'running',
    'idle',
  ])
})

test('a shutdown request is sent by agent id until a saved sync no longer lists the teammate', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  const agents = [mateAgent('idle')]
  const team = wireTeam(on, agents)
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  team.control.exitCode = 3
  await $.tool.call({
    tool: 'SendMessage',
    tool_use_id: 'tu-3',
    to: 'mate',
    message: { type: 'shutdown_request' },
  })
  team.control.exitCode = 0
  agents.splice(0)
  await clock.advance(TICK_MS)
  await clock.advance(TICK_MS)

  expect(team.syncs.map((s) => s.shutdownRequested)).toEqual([['amate-1'], ['amate-1'], []])
})

test('a shutdown request does not mark a teammate spawned later under the same name', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const previous = { ...mateAgent('idle'), name: 'impl-a' }
  const replacement = {
    ...mateAgent('idle'),
    id: 'amate-2',
    name: 'impl-a',
    teammateId: 'impl-a@session-x',
  }
  const agents = [previous]
  const team = wireTeam(on, agents)
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await $.tool.call({
    tool: 'SendMessage',
    tool_use_id: 'tu-6',
    to: 'impl-a',
    message: { type: 'shutdown_request' },
  })
  agents[0] = replacement
  await $.tool.call({
    tool: 'Agent',
    tool_use_id: 'tu-7',
    name: 'impl-a',
    description: 'respawn',
    prompt: 'respawn',
  })

  expect(team.syncs[0]?.members[0]?.shutdownRequested).toBe(true)
  expect(team.syncs[1]?.members.map((m) => m.shutdownRequested)).toEqual([undefined])
})

test('a lead message that is refused applies no running mark to the teammate', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const team = wireTeam(on, [mateAgent('waiting')])
  team.control.toolResult = { result: 'failed', isError: true }
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await $.tool.call({ tool: 'SendMessage', tool_use_id: 'tu-13', to: 'mate', message: 'go' })

  expect(team.syncs).toHaveLength(1)
  expect(team.syncs[0]?.members[0]?.status).toBe('idle')
})

// A lead SendMessage to `mate` is held while the teammate's turn starts and then ends, and the list
// the call's sync reads still shows the teammate running. Returns the team, whose `syncs` end with
// the call's.
const messageDuringTurn = async (
  $: Parameters<TestBody>[0],
  on: Parameters<TestBody>[1],
  reason: 'answer' | 'error'
) => {
  mock.clock(on)
  mock.store(on)
  const team = wireTeam(on, [mateAgent('running')])
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  team.control.holdTool = true
  const call = $.tool.call({ tool: 'SendMessage', tool_use_id: 'tu-14', to: 'mate', message: 'go' })
  await flushSyncs()
  await $.turn.start({ text: 'go', turnId: 't2', agentId: 'amate-1' })
  await flushSyncs()
  team.control.exitCode = reason === 'error' ? 3 : 0
  await $.turn.complete(teammateTurnComplete(reason))
  team.control.exitCode = 0
  team.control.holdTool = false
  team.control.heldTools[0]?.()
  await call
  await flushSyncs()
  return team
}

test('a lead message whose teammate finished its turn during the call does not mark it running', async ($, on) => {
  const team = await messageDuringTurn($, on, 'answer')

  expect(team.syncs.at(-1)?.members[0]?.status).toBe('idle')
})

test('a lead message whose teammate failed its turn during the call reports it failed with its unsaved token', async ($, on) => {
  const team = await messageDuringTurn($, on, 'error')

  const last = team.syncs.at(-1)?.members[0]
  expect(last?.status).toBe('failed')
  expect(last?.failedSeqs).toEqual([expect.any(Number)])
})

test('a lead message still marks the teammate running when only a turn that began before the call ended during it', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const team = wireTeam(on, [mateAgent('waiting')])
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await $.turn.start({ text: 'one', turnId: 't1', agentId: 'amate-1' })
  await flushSyncs()
  team.control.holdTool = true
  const call = $.tool.call({ tool: 'SendMessage', tool_use_id: 'tu-16', to: 'mate', message: 'go' })
  await flushSyncs()
  await $.turn.complete(teammateTurnComplete('answer'))
  team.control.holdTool = false
  team.control.heldTools[0]?.()
  await call
  await flushSyncs()

  expect(team.syncs.map((s) => s.members[0]?.status)).toEqual(['running', 'idle', 'running'])
})

const spawned = { ...mateAgent('idle'), id: 'amate-2', name: 'x', teammateId: 'x@session-x' }
const spawnedTurnComplete = (reason: 'answer' | 'error') => ({
  ...teammateTurnComplete(reason),
  agentId: 'amate-2',
})

test('an older sync whose list lacks a teammate spawned since keeps the spawned teammate’s turn record', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const agents: object[] = []
  const team = wireTeam(on, agents)
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  team.control.holdNextLists = 1
  await $.turn.start({ text: 'go', turnId: 't1', agentId: 'amate-1' })
  await flushSyncs()
  team.control.holdTool = true
  const call = $.tool.call({
    tool: 'Agent',
    tool_use_id: 'tu-17',
    name: 'x',
    description: 'spawn',
    prompt: 'spawn',
  })
  await flushSyncs()
  agents.push({ ...spawned, status: 'running' })
  await $.turn.start({ text: 'go', turnId: 't2', agentId: 'amate-2' })
  await flushSyncs()
  await $.turn.complete(spawnedTurnComplete('answer'))
  team.control.heldLists[0]?.()
  await flushSyncs()
  team.control.holdTool = false
  team.control.heldTools[0]?.()
  await call
  await flushSyncs()

  expect(team.syncs.map((s) => s.members.map((m) => m.status))).toEqual([['running'], ['idle'], []])
})

test('an older sync whose list lacks a teammate keeps a failure token added after the sync began', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  const agents: object[] = []
  const team = wireTeam(on, agents)
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  team.control.holdNextLists = 1
  await $.turn.start({ text: 'go', turnId: 't1', agentId: 'amate-1' })
  await flushSyncs()
  agents.push(spawned)
  team.control.exitCode = 3
  await $.turn.complete(spawnedTurnComplete('error'))
  team.control.exitCode = 0
  team.control.heldLists[0]?.()
  await flushSyncs()
  await clock.advance(TICK_MS)

  expect(team.syncs.map((s) => s.members.map((m) => m.status))).toEqual([
    ['failed'],
    [],
    ['failed'],
  ])
  expect(team.syncs.at(-1)?.members[0]?.failedSeqs).toEqual([expect.any(Number)])
})

test('a teammate that left before a sync began is pruned, with its tokens', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  const agents: object[] = [spawned]
  const team = wireTeam(on, agents)
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  team.control.exitCode = 3
  await $.turn.complete(spawnedTurnComplete('error'))
  team.control.exitCode = 0
  agents.length = 0
  await clock.advance(TICK_MS)
  agents.push(spawned)
  await clock.advance(TICK_MS)

  expect(team.syncs.map((s) => s.members.map((m) => m.status))).toEqual([['failed'], [], ['idle']])
  expect(team.syncs.at(-1)?.members[0]?.failedSeqs).toBeUndefined()
})

test('a lead message to an idle teammate with no turn during the call marks it running', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const team = wireTeam(on, [mateAgent('waiting')])
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await $.tool.call({ tool: 'SendMessage', tool_use_id: 'tu-15', to: 'mate', message: 'go' })

  expect(team.syncs.at(-1)?.members[0]?.status).toBe('running')
})

test('a shutdown request the call did not carry out leaves the teammate unmarked', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const team = wireTeam(on, [mateAgent('idle')])
  team.control.toolResult = { result: 'failed', isError: true }
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await $.tool.call({
    tool: 'SendMessage',
    tool_use_id: 'tu-8',
    to: 'mate',
    message: { type: 'shutdown_request' },
  })

  expect(team.syncs[0]?.members[0]?.shutdownRequested).toBeUndefined()
  expect(team.syncs[0]?.shutdownRequested).toEqual([])
})

test('a shutdown call that fails after a sync saved its mark withdraws the mark for the CLI too', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  const team = wireTeam(on, [mateAgent('idle')])
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  team.control.holdTool = true
  const call = $.tool.call({
    tool: 'SendMessage',
    tool_use_id: 'tu-12',
    to: 'mate',
    message: { type: 'shutdown_request' },
  })
  await flushSyncs()
  await clock.advance(TICK_MS)
  team.control.toolResult = { result: 'failed', isError: true }
  team.control.holdTool = false
  team.control.heldTools[0]?.()
  await call

  expect(team.syncs[0]?.shutdownRequested).toEqual(['amate-1'])
  expect(team.syncs.at(-1)?.shutdownRequested).toEqual([])
  expect(team.syncs.at(-1)?.shutdownWithdrawn).toEqual(['amate-1'])
})

test('a teammate rejecting a shutdown request withdraws its mark until a sync is saved', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  const agents = [mateAgent('idle')]
  const team = wireTeam(on, agents)
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await $.tool.call({
    tool: 'SendMessage',
    tool_use_id: 'tu-9',
    to: 'mate',
    message: { type: 'shutdown_request' },
  })
  await $.tool.call({
    tool: 'SendMessage',
    tool_use_id: 'tu-10',
    to: 'team-lead',
    message: { type: 'shutdown_response', request_id: 'req-1', approve: false },
    agentId: 'amate-1',
  })
  await flushSyncs()
  agents[0] = mateAgent('running')
  await clock.advance(TICK_MS)

  expect(team.syncs[0]?.members[0]?.shutdownRequested).toBe(true)
  expect(team.syncs[1]?.members[0]?.shutdownRequested).toBeUndefined()
  expect(team.syncs.map((s) => [s.shutdownRequested, s.shutdownWithdrawn])).toEqual([
    [['amate-1'], []],
    [[], ['amate-1']],
    [[], []],
  ])
})

const teammateRejection = {
  tool: 'SendMessage' as const,
  tool_use_id: 'tu-rej',
  to: 'team-lead',
  message: { type: 'shutdown_response' as const, request_id: 'req-1', approve: false },
  agentId: 'amate-1',
}

test('a saved sync keeps a withdrawal that was set again after the sync read it', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  const agents = [mateAgent('idle')]
  const team = wireTeam(on, agents)
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  team.control.hold = true
  await $.tool.call(teammateRejection)
  await flushSyncs()
  team.control.hold = false
  team.control.exitCode = 3
  await $.tool.call(teammateRejection)
  await flushSyncs()
  team.control.exitCode = 0
  team.control.held[0]?.()
  await flushSyncs()
  agents[0] = mateAgent('running')
  await clock.advance(TICK_MS)

  expect(team.syncs.at(-1)?.shutdownWithdrawn).toEqual(['amate-1'])
})

test('a saved sync does not mark a failure it did not carry as reported', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  const team = wireTeam(on, [mateAgent('idle')])
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  team.control.hold = true
  const firstFailure = $.turn.complete(teammateTurnComplete('error'))
  await flushSyncs()
  team.control.hold = false
  team.control.exitCode = 3
  await $.turn.start({ text: 'go', turnId: 't2', agentId: 'amate-1' })
  await flushSyncs()
  await $.turn.complete(teammateTurnComplete('error'))
  team.control.exitCode = 0
  team.control.held[0]?.()
  await firstFailure
  await $.tool.call({ tool: 'SendMessage', tool_use_id: 'tu-11', to: 'mate', message: 'go' })
  await clock.advance(TICK_MS)

  const carried = team.syncs.map((s) => s.members[0]?.failedSeqs)
  const [first] = carried[0] ?? []
  const second = carried[2]?.[1]
  expect(carried).toEqual([[first], [first], [first, second], [second], undefined])
  expect(first).toEqual(expect.any(Number))
  expect(second).toEqual(expect.any(Number))
  expect(team.syncs.at(-1)?.members[0]?.status).toBe('failed')
})

test('each failed turn carries its own token, so a second failure is a new one', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const team = wireTeam(on, [mateAgent('idle')])
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await $.turn.complete(teammateTurnComplete('error'))
  team.control.exitCode = 3
  await $.turn.start({ text: 'go', turnId: 't2', agentId: 'amate-1' })
  await flushSyncs()
  await $.turn.complete(teammateTurnComplete('error'))

  const first = team.syncs[0]?.members[0]?.failedSeqs
  const second = team.syncs[2]?.members[0]?.failedSeqs
  expect(first).toEqual([expect.any(Number)])
  expect(second).toEqual([expect.any(Number)])
  expect(second).not.toEqual(first)
})

test('a saved failure is not sent again in the syncs that follow', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  const agents = [
    mateAgent('idle'),
    { ...mateAgent('idle'), id: 'amate-2', name: 'other', teammateId: 'other@session-x' },
  ]
  const team = wireTeam(on, agents)
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await $.turn.complete(teammateTurnComplete('error'))
  agents[1] = { ...agents[1]!, status: 'running' }
  await clock.advance(TICK_MS)

  const mates = team.syncs.map((s) => s.members.find((m) => m.status === 'failed'))
  expect(mates).toHaveLength(2)
  expect(mates[0]?.failedSeqs).toEqual([expect.any(Number)])
  expect(mates[1]?.failedSeqs).toBeUndefined()
})

test('an unsaved failure is still carried when the teammate’s next turn starts', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const team = wireTeam(on, [mateAgent('idle')])
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  team.control.exitCode = 3
  await $.turn.complete(teammateTurnComplete('error'))
  await $.turn.start({ text: 'go', turnId: 't2', agentId: 'amate-1' })
  await flushSyncs()

  expect(team.syncs).toHaveLength(2)
  expect(team.syncs[1]?.members[0]?.status).toBe('running')
  expect(team.syncs[1]?.members[0]?.failedSeqs).toEqual(team.syncs[0]?.members[0]?.failedSeqs)
  expect(team.syncs[1]?.members[0]?.failedSeqs).toEqual([expect.any(Number)])
})

test('a finished teammate is never synced running from a list that has not caught up', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const agents = [
    mateAgent('running'),
    { ...mateAgent('idle'), id: 'amate-2', name: 'other', teammateId: 'other@session-x' },
  ]
  const team = wireTeam(on, agents)
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  team.control.hold = true
  void $.turn.complete(teammateTurnComplete('answer'))
  await flushSyncs()
  await $.turn.start({ text: 'go', turnId: 't2', agentId: 'amate-2' })
  await flushSyncs()

  expect(team.syncs).toHaveLength(2)
  expect(team.syncs[1]?.members.map((m) => m.status)).toEqual(['idle', 'running'])
})

test('a tick sends only a changed team', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  const agents = [mateAgent('idle')]
  const team = wireTeam(on, agents)
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await clock.advance(TICK_MS)
  await clock.advance(TICK_MS)
  agents[0] = mateAgent('running')
  await clock.advance(TICK_MS)

  expect(team.syncs.map((s) => s.members[0]?.status)).toEqual(['idle', 'running'])
})

test('an ordinary subagent’s turn start sends one empty team, the first send, and nothing after', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const team = wireTeam(on, [mateAgent('running', 'local_agent')])
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await $.turn.start({ text: 'sub', turnId: 't2', agentId: 'amate-1' })
  await flushSyncs()
  await $.turn.start({ text: 'sub', turnId: 't3', agentId: 'amate-1' })
  await flushSyncs()

  expect(team.syncs).toEqual([
    { members: [], seq: expect.any(Number), shutdownRequested: [], shutdownWithdrawn: [] },
  ])
})

test('a sync the CLI did not save leaves the same team to be sent again', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  const team = wireTeam(on, [mateAgent('running')])
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  team.control.exitCode = 3
  await $.turn.start({ text: 'go', turnId: 't2', agentId: 'amate-1' })
  await flushSyncs()
  team.control.exitCode = 0
  await clock.advance(TICK_MS)
  await clock.advance(TICK_MS)

  expect(team.syncs.length).toBe(2)
  expect(team.syncs[1]).toEqual({
    members: team.syncs[0]?.members,
    seq: expect.any(Number),
    shutdownRequested: [],
    shutdownWithdrawn: [],
  })
})

test('two syncs that finish out of order leave the newer team as the last one sent', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  const agents = [
    mateAgent('idle'),
    { ...mateAgent('idle'), id: 'amate-2', name: 'other', teammateId: 'other@session-x' },
  ]
  const team = wireTeam(on, agents)
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  team.control.hold = true
  await $.turn.start({ text: 'go', turnId: 't2', agentId: 'amate-1' })
  await flushSyncs()
  await $.turn.start({ text: 'go', turnId: 't3', agentId: 'amate-2' })
  await flushSyncs()
  team.control.hold = false
  expect(team.control.held.length).toBe(2)
  team.control.held[1]?.()
  await flushSyncs()
  team.control.held[0]?.()
  await flushSyncs()

  agents[0] = mateAgent('idle')
  agents[1] = { ...agents[1]!, status: 'running' }
  await clock.advance(TICK_MS)
  expect(team.syncs.length).toBe(2)

  agents[0] = mateAgent('running')
  agents[1] = { ...agents[1]!, status: 'idle' }
  await clock.advance(TICK_MS)
  expect(team.syncs.length).toBe(3)
})

test('a session switch sends the same team again', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  const team = wireTeam(on, [mateAgent('running')])
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await $.turn.start({ text: 'go', turnId: 't2', agentId: 'amate-1' })
  await flushSyncs()
  await clock.advance(TICK_MS)
  expect(team.syncs.length).toBe(1)

  team.control.session = 'sess-2'
  await clock.advance(TICK_MS)

  expect(team.syncs.length).toBe(2)
  expect(team.sessions).toEqual(['sess-1', 'sess-2'])
})

// Wires a tick that lists `control.listed` for `mailbox agent-runs`, records each `$.session.send`
// in `sends` and each `--notified` call in `notified`, and answers a send with `control.send()`.
const wireRuns = (on: Parameters<TestBody>[1]) => {
  const sends: { to: unknown; text: string }[] = []
  const notified: string[] = []
  const control = {
    listed: '[]',
    listExit: 0,
    send: (): SessionSendResult | Promise<SessionSendResult> => ({ isDelivered: true }),
    agents: [listedTeammate('idle')],
    holdSync: false,
    held: [] as (() => void)[],
  }
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => answer('sess-1'))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('agent.list', () => answerAgents(control.agents))
  on('process.run', async (_$, e) => {
    if (e.argv[2] === 'teammates-sync' && control.holdSync) {
      await new Promise<void>((resolve) => control.held.push(resolve))
    }

    if (e.argv[1] === 'agent-runs' && e.argv[4] === '--notified') {
      notified.push(String(e.argv[5]))
      return answer({ exitCode: 0, stdout: '{"marked":true}', stderr: '' })
    }

    if (e.argv[1] === 'agent-runs') {
      return answer({ exitCode: control.listExit, stdout: control.listed, stderr: '' })
    }

    return answer({ exitCode: 0, stdout: '', stderr: '' })
  })
  on('session.send', async (_$, e) => {
    sends.push({ to: e.to, text: e.text })
    return control.send()
  })
  return { sends, notified, control }
}

const RUN_ID = 'run-1'
const TEAMMATE_ID = 'aimpl-0123456789abcdef'

// What `$.agent.list` is declared to return, so a misspelled field fails typecheck.
const listedTeammate = (status: AgentInfo['status']): AgentInfo => ({
  id: TEAMMATE_ID,
  name: 'impl',
  kind: 'in_process_teammate',
  status,
  type: 'workflow:implementer',
  description: 'impl',
  teammateId: 'impl@session-x',
  taskStatus: 'running',
  label: 'impl',
  startTime: 0,
  cwd: '/tmp',
  tokenCount: 0,
  tokenSamples: [],
  hasRow: false,
})
const answerAgents = (agents: AgentInfo[]) => answer(agents)
const finishedRun = (exitCode: number) =>
  JSON.stringify([
    { runId: RUN_ID, agentId: TEAMMATE_ID, label: 'pnpm test', state: 'finished', exitCode },
  ])

test('a finished run is sent to its teammate with the exit code and command, then marked told', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  const runs = wireRuns(on)
  runs.control.listed = finishedRun(1)
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await clock.advance(TICK_MS)

  expect(runs.sends).toEqual([
    {
      to: TEAMMATE_ID,
      text: 'Your background command finished with exit code 1: `pnpm test`. Read its output from the background task, then carry on.',
    },
  ])
  expect(runs.notified).toEqual([RUN_ID])
})

test('a lost run is sent as lost, with the command to run again', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  const runs = wireRuns(on)
  runs.control.listed = JSON.stringify([
    { runId: RUN_ID, agentId: TEAMMATE_ID, label: 'pnpm test', state: 'lost' },
  ])
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await clock.advance(TICK_MS)

  expect(runs.sends.map((s) => s.text)).toEqual([
    'Your background command was lost: the process recording it ended without an exit code, so it may not have finished. Re-run it: `pnpm test`.',
  ])
  expect(runs.notified).toEqual([RUN_ID])
})

test('a send that is not delivered leaves the run untold', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  const runs = wireRuns(on)
  runs.control.listed = finishedRun(0)
  runs.control.send = () => ({ isDelivered: false, reason: 'no such agent' })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await clock.advance(TICK_MS)

  expect(runs.sends.length).toBe(1)
  expect(runs.notified).toEqual([])
})

test('a send that throws leaves the run untold, and the next tick sends again', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  const runs = wireRuns(on)
  runs.control.listed = finishedRun(0)
  runs.control.send = () => {
    throw new Error('refused')
  }
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await clock.advance(TICK_MS)
  await clock.advance(TICK_MS)

  expect(runs.sends.length).toBe(2)
  expect(runs.notified).toEqual([])
})

test('a run whose teammate has left the team is marked told without a send', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  const runs = wireRuns(on)
  runs.control.listed = finishedRun(0)
  runs.control.agents = []
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await clock.advance(TICK_MS)

  expect(runs.sends).toEqual([])
  expect(runs.notified).toEqual([RUN_ID])
})

test('a run whose teammate is between turns is still sent', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  const runs = wireRuns(on)
  runs.control.listed = finishedRun(0)
  runs.control.agents = [listedTeammate('idle')]
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await clock.advance(TICK_MS)

  expect(runs.sends.length).toBe(1)
  expect(runs.notified).toEqual([RUN_ID])
})

test('a list that exits non-zero sends nothing', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  const runs = wireRuns(on)
  runs.control.listed = finishedRun(0)
  runs.control.listExit = 3
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await clock.advance(TICK_MS)

  expect(runs.sends).toEqual([])
  expect(runs.notified).toEqual([])
})

test('two ticks that overlap on one run send it once', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  const runs = wireRuns(on)
  runs.control.listed = finishedRun(0)
  const release: (() => void)[] = []
  runs.control.send = () =>
    new Promise<SessionSendResult>((resolve) => release.push(() => resolve({ isDelivered: true })))
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  const first = clock.advance(TICK_MS)
  await flushSyncs()
  await clock.advance(TICK_MS)
  expect(runs.sends.length).toBe(1)

  release[0]?.()
  await first
  await flushSyncs()
  expect(runs.sends.length).toBe(1)
  expect(runs.notified).toEqual([RUN_ID])
})

test('a run is told while the team sync is still waiting on the board', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  const runs = wireRuns(on)
  runs.control.listed = finishedRun(0)
  runs.control.holdSync = true
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  const tick = clock.advance(TICK_MS)
  await flushSyncs()

  expect(runs.control.held.length).toBe(1)
  expect(runs.sends.length).toBe(1)
  expect(runs.notified).toEqual([RUN_ID])
  runs.control.held[0]?.()
  await tick
})

test('a run is told while the lead’s turn is running', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  const runs = wireRuns(on)
  runs.control.listed = finishedRun(0)
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  await $.turn.start({ text: 'hi', turnId: 't1' })
  await clock.advance(TICK_MS)

  expect(runs.sends.length).toBe(1)
  expect(runs.notified).toEqual([RUN_ID])
})

test('the teammate mode setting is recorded at start and again only when it or the session changes', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  let setting: { teammateMode?: 'tmux' } = { teammateMode: 'tmux' }
  let sessionId = 'sess-1'
  let recordExit = 0
  const records: { argv: string[]; stdin: unknown }[] = []
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => answer(sessionId))
  on('settings.read', () => answer(setting))
  on('process.run', ($, e) => {
    if (e.argv[1] === 'teammate-mode') {
      records.push({ argv: [...e.argv].slice(1), stdin: e.init?.stdin })
      return answer({ exitCode: recordExit, stdout: '', stderr: '' })
    }

    return answer({ exitCode: 0, stdout: e.argv[1] === 'agent-runs' ? '[]' : '', stderr: '' })
  })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
  expect(records).toEqual([
    {
      argv: ['teammate-mode', '--record', '--session', 'sess-1'],
      stdin: '{"teammateMode":"tmux"}',
    },
  ])

  await clock.advance(TICK_MS)
  expect(records.length).toBe(1)

  setting = {}
  await clock.advance(TICK_MS)
  expect(records.length).toBe(2)
  expect(records[1]?.stdin).toBe('{"teammateMode":null}')

  sessionId = 'sess-2'
  recordExit = 1
  await clock.advance(TICK_MS)
  expect(records.length).toBe(3)
  expect(records[2]?.argv).toEqual(['teammate-mode', '--record', '--session', 'sess-2'])

  recordExit = 0
  await clock.advance(TICK_MS)
  expect(records.length).toBe(4)

  await clock.advance(TICK_MS)
  expect(records.length).toBe(4)
})

test('a session with nobody at the prompt still records the teammate mode setting', async ($, on) => {
  mock.store(on)
  const records: { argv: string[]; stdin: unknown }[] = []
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => answer('sess-1'))
  on('settings.read', () => answer({ teammateMode: 'tmux' }))
  on('process.run', ($, e) => {
    if (e.argv[1] === 'teammate-mode') {
      records.push({ argv: [...e.argv].slice(1), stdin: e.init?.stdin })
    }

    return answer({ exitCode: 0, stdout: '', stderr: '' })
  })
  await $.session.start({ cwd: '/tmp', surface: null, isInteractive: false })

  expect(records).toEqual([
    {
      argv: ['teammate-mode', '--record', '--session', 'sess-1'],
      stdin: '{"teammateMode":"tmux"}',
    },
  ])
})

test('parseAgentRuns drops a finished entry with no integer exit code', () => {
  const listed = parseAgentRuns(
    JSON.stringify([
      { runId: 'a', agentId: 'x', label: 'l', state: 'finished' },
      { runId: 'b', agentId: 'x', label: 'l', state: 'finished', exitCode: 1.5 },
      { runId: 'c', agentId: 'x', label: 'l', state: 'finished', exitCode: 2 },
      { runId: 'd', agentId: 'x', label: 'l', state: 'lost' },
    ])
  )

  expect(listed.map((run) => run.runId)).toEqual(['c', 'd'])
})
