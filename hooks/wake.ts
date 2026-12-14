import type { AgentInfo, EngineInterface, Register } from 'claude-code'

// The session's own waker (FLOW-400). While the session is idle it asks `mailbox check` whether
// anything should wake it, and starts a turn carrying whatever is new. It only schedules: what is
// worth waking for is decided by the CLI. It also beats the board while the agent works.

const TICK_MS = 60_000
// Keep in step with CHECK_INTERVAL_MINUTES in tools/cli/src/pr-monitor/poll.ts, which the
// pr-monitor command text and the wedge bound's idle-minutes figure derive from; the mod cannot
// import it.
const CHECK_INTERVAL_MS = 180_000
// Keep CHECK_TOTAL_BUDGET_MS in tools/cli/src/mailbox/check.ts below this: a check that runs past it
// is killed and delivers nothing.
const CHECK_TIMEOUT_MS = 120_000
// A beat is sent at most this often, and only after a tool call or turn end since the last one:
// a beat must mean the agent is doing something (FLOW-321). The board marks a session hung after
// 60 minutes without one.
const BEAT_INTERVAL_MS = 300_000
// `dashboard session heartbeat` invokes the board once per live leaf, 5s each, plus one
// `session list` read for each leaf marked paused.
const BEAT_TIMEOUT_MS = 30_000
// `mailbox turn-started` makes no board call. It takes the failed-turn record lock, which waits at
// most 500 tries of 20ms (10s, in withRecordLock) before running unlocked, then reads and writes
// the turn marks locally.
const CLEAR_TIMEOUT_MS = 30_000
// `dashboard session wait --clear` claims the teammate-turns lock once, waiting up to 55s (LOCK_WAIT_MS
// in teammate-turns.ts) while a holder makes up to three 5s board calls per leaf, 45s for three
// leaves, and the `ps` start-time reads of its re-record, budgeted 10s together (PS_TIMEOUT_MS, 10s
// each). Its locked step makes one 5s clear call per leaf, 15s, and nothing runs after it.
// 55 + 15 = 70s, and 15s of slack keeps contention in the skip path rather than a kill.
const WAIT_CLEAR_TIMEOUT_MS = 85_000
// `dashboard session turn-start` claims the teammate-turns lock twice, for the lead's stop tasks and
// for a teammate's busy entry. Each claim waits up to 55s while a holder makes up to three 5s board
// calls per leaf, 45s for three leaves, and the `ps` start-time reads of its re-record, budgeted
// 10s together (PS_TIMEOUT_MS, 10s each); a claim then runs its own locked step, which is as long
// again, and the run ends with one 5s `session turn --clear` per leaf. 2 x (55 + 55) + 15 = 235s,
// and 15s of slack keeps contention in the skip path rather than a kill.
const TURN_START_TIMEOUT_MS = 250_000
// `dashboard session teammates-sync` makes three bounded waits and then has 20s of slack, which keeps
// contention in the skip path rather than a kill. Before the lock, resolving the Claude process
// reads the process table and the process start time, two `ps` reads (PS_TIMEOUT_MS, 10s each):
// 20s. The lock wait, up to 55s (LOCK_WAIT_MS in teammate-turns.ts) while a holder makes up to
// three 5s board calls per leaf, 45s for three leaves, and the `ps` start-time reads of its
// re-record, budgeted 10s together. The locked step, which re-records the lead as long again: 55s.
// Its own file reads and the one atomic write are plain file I/O. 20 + 55 + 55 + 20 = 150s.
const TEAMMATES_SYNC_TIMEOUT_MS = 150_000
const AGENT_RUNS_TIMEOUT_MS = 15_000
// The budgets above are sized from 5 s board calls, so every run that can call the board sets it.
const BOARD_CALL_ENV = { DASHBOARD_INVOKE_TIMEOUT_MS: '5000' }
const SETTINGS_RECORD_TIMEOUT_MS = 15_000
const IN_PROCESS_KIND = 'in_process_teammate'
// `mailbox check` exits 0 on a complete read and 3 on a partial one: there is no board binary, a board
// read failed or its output was unparseable, or the registry was unreadable, so the answers listed
// may be a subset of what is released.
const PARTIAL_EXIT = 3
// A check prints one entry per wake reason, each opening with a source tag; it indents an answer's
// continuation lines, so only an entry's first line can open with a tag. Entries split before a known
// tag at the start of a line.
const ENTRY_START = /\n(?=\[(?:dashboard|pr-monitor|renovate-pr-monitor|team|turn)\] )/
const RELEASED_ITEM = /^\[dashboard\] item (\S+) /
const FAILED_TURN_ENTRY = /^\[turn\] /

// Run ids a tick is telling right now. A tick adds a run before it awaits that run's send and
// removes it in finally, so an overlapping tick never sends the same result twice.
const runsInFlight = new Set<string>()

export const register: Register = (on) => {
  // Module memory, so a reload starts all of these at their initial value: the next turn.start sets
  // the turn state, and the next tool call re-arms the beat.
  let isTurnRunning = false
  let turnStarts = 0
  let hasActivitySinceBeat = false
  let lastBeatAt = Number.NEGATIVE_INFINITY
  let isInteractive = false
  // The `${sessionId}\0${value}` last recorded for `mailbox teammate-mode`, so the tick records only
  // a change.
  let recordedSettings: string | undefined
  // The in-process team as last reported, so a tick sends only a change, and the teammates the lead
  // asked to shut down, by agent id. The seq follows the clock, so it still increases after a reload resets it.
  const team: TeamState = {
    lastSent: undefined,
    lastSentSession: undefined,
    ended: new Map(),
    startedAt: new Map(),
    endedAt: new Map(),
    turnGen: 0,
    failures: new Map(),
    pending: new Set(),
    savedSeq: 0,
    seq: 0,
    shutdownRequested: new Set(),
    shutdownWithdrawn: new Map(),
    markGen: 0,
  }

  // A main-loop turn starting means the session is no longer waiting on background work (FLOW-457):
  // clear what its last Stop recorded. The clear carries the instant the turn started, so it only
  // clears a wait recorded before then, never one this turn's own Stop wrote. Not awaited, so a slow
  // board never delays the turn, and a failure is dropped — the next turn start clears again. Only
  // the main loop's turn makes the session busy; an in-process teammate's turn is reported to the
  // team snapshot instead (FLOW-483).
  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) {
      isTurnRunning = true
      turnStarts += 1
      const turnStartedAt = new Date().toISOString()

      void $.session
        .id()
        .then((sessionId) =>
          $.process.run(
            [
              `${$.plugin.root}/bin/dashboard`,
              'session',
              'wait',
              '--clear',
              '--recorded-before',
              turnStartedAt,
              '--session',
              sessionId,
            ],
            { timeoutMs: WAIT_CLEAR_TIMEOUT_MS, env: BOARD_CALL_ENV }
          )
        )
        .catch(() => undefined)

      // The board's turn outcome clears at the same instant. --interactive lets the
      // turn's end open a board node for a session outside any workflow; a `-p` run never does.
      void $.session
        .id()
        .then((sessionId) =>
          $.process.run(
            [
              `${$.plugin.root}/bin/dashboard`,
              'session',
              'turn-start',
              '--started-at',
              turnStartedAt,
              '--session',
              sessionId,
              ...(isInteractive ? ['--interactive'] : []),
            ],
            { timeoutMs: TURN_START_TIMEOUT_MS, env: BOARD_CALL_ENV }
          )
        )
        .catch(() => undefined)

      // Every turn start is recorded, so a failure that follows a start is not resumed over the
      // user and a start later than a failure stops the failed-turn entry from printing again. The
      // prompt id orders it against the failure; without one the start is marked under an id of its
      // own. Not awaited; a failure is dropped.
      void Promise.all([
        $.session.id(),
        $.session.info().then(
          (info) => info.promptId,
          () => undefined
        ),
      ])
        .then(([sessionId, promptId]) =>
          $.process.run(
            [
              `${$.plugin.root}/bin/mailbox`,
              'turn-started',
              '--session',
              sessionId,
              '--started-at',
              turnStartedAt,
              ...(promptId === undefined ? [] : ['--prompt-id', promptId]),
            ],
            { timeoutMs: CLEAR_TIMEOUT_MS }
          )
        )
        .catch(() => undefined)
    } else {
      // An in-process teammate's turn: report it running. Not awaited, so the teammate's turn is never
      // held up; the seq orders this against any sync still running, and a sync that finishes after
      // a newer one was saved leaves the last record alone.
      const agentId = e.agentId
      team.ended.delete(agentId)
      team.startedAt.set(agentId, ++team.turnGen)
      const seq = nextSeq(team)
      const observedGen = team.turnGen
      void Promise.all([$.session.id(), $.agent.list()])
        .then(async ([sessionId, agents]) => {
          const sync = teamSync(team, sessionId, agents, seq, observedGen, (a) =>
            a.id === agentId ? 'running' : undefined
          )
          if (sync === undefined) {
            return
          }

          const run = await $.process.run(
            [`${$.plugin.root}/bin/dashboard`, 'session', 'teammates-sync', '--session', sessionId],
            { stdin: sync.stdin, timeoutMs: TEAMMATES_SYNC_TIMEOUT_MS, env: BOARD_CALL_ENV }
          )
          recordSent(team, sessionId, sync, run.exitCode)
        })
        .catch(() => undefined)
        .finally(() => team.pending.delete(seq))
    }

    return next(e)
  })

  // Any agent's tool call is activity for the beat. The lead's Agent and SendMessage calls also
  // report the team before they return: the addressed teammate's turn starts in the same second, and
  // the lead's Stop can run a second or two later, so the Stop gate must already see it busy. The
  // addressed teammate is marked running, unless the call is refused or errors, or the teammate ran a
  // turn that both started and ended while the call ran; the next sync corrects the mark if no turn
  // started. A teammate's own SendMessage rejecting a shutdown request withdraws the request's mark,
  // and the team is reported without holding up its call.
  on('tool.call', async ($, e, next) => {
    hasActivitySinceBeat = true
    if (e.agentId !== undefined) {
      if (e.tool !== 'SendMessage' || !isShutdownRejection(e)) {
        return next(e)
      }

      const agentId = e.agentId
      team.shutdownRequested.delete(agentId)
      team.shutdownWithdrawn.set(agentId, ++team.markGen)
      const rejected = await next(e)
      const seq = nextSeq(team)
      const observedGen = team.turnGen
      void Promise.all([$.session.id(), $.agent.list()])
        .then(async ([sessionId, agents]) => {
          const sync = teamSync(team, sessionId, agents, seq, observedGen, () => undefined)
          if (sync === undefined) {
            return
          }

          const run = await $.process.run(
            [`${$.plugin.root}/bin/dashboard`, 'session', 'teammates-sync', '--session', sessionId],
            { stdin: sync.stdin, timeoutMs: TEAMMATES_SYNC_TIMEOUT_MS, env: BOARD_CALL_ENV }
          )
          recordSent(team, sessionId, sync, run.exitCode)
        })
        .catch(() => undefined)
        .finally(() => team.pending.delete(seq))
      return rejected
    }

    if (e.tool !== 'Agent' && e.tool !== 'SendMessage') {
      return next(e)
    }

    // The shutdown request is recorded before the call runs: the call can remove the teammate, and
    // the list read after it would no longer show whom the lead asked to shut down. It marks the agent
    // the name addresses now, so a teammate spawned later under the same name starts unmarked. A list
    // that cannot be read marks nothing, and the call goes ahead. A call that is refused or errors
    // withdraws the marks it added, which also tells the CLI to unmark an agent a sync saved while
    // the call was running.
    const target = messageTarget(e.tool, e)
    const startGen = team.turnGen
    const marked: string[] = []
    if (target !== undefined && shutdownTarget(e.tool, e)) {
      try {
        for (const a of await $.agent.list()) {
          if (a.kind === IN_PROCESS_KIND && a.name === target) {
            if (!team.shutdownRequested.has(a.id)) {
              marked.push(a.id)
            }

            team.shutdownRequested.add(a.id)
            team.shutdownWithdrawn.delete(a.id)
          }
        }
      } catch {
        // Nothing is marked; the departure is reported as unplanned.
      }
    }

    const result = await next(e)
    const refused = isRefusedOrErrored(result)
    if (refused) {
      for (const id of marked) {
        team.shutdownRequested.delete(id)
        team.shutdownWithdrawn.set(id, ++team.markGen)
      }
    }

    if (target === undefined) {
      return result
    }

    const seq = nextSeq(team)
    const observedGen = team.turnGen
    try {
      const sessionId = await $.session.id()
      const agents = await $.agent.list()
      const sync = teamSync(team, sessionId, agents, seq, observedGen, (a) =>
        !refused && a.name === target && !endedDuringCall(team, a.id, startGen)
          ? 'running'
          : undefined
      )
      if (sync !== undefined) {
        const run = await $.process.run(
          [`${$.plugin.root}/bin/dashboard`, 'session', 'teammates-sync', '--session', sessionId],
          { stdin: sync.stdin, timeoutMs: TEAMMATES_SYNC_TIMEOUT_MS, env: BOARD_CALL_ENV }
        )
        recordSent(team, sessionId, sync, run.exitCode)
      }
    } catch {
      // A failed sync never fails the lead's tool call; the next sync reports the team again.
    } finally {
      team.pending.delete(seq)
    }

    return result
  })

  // A subagent's turn ends carrying its agentId; only the main loop's end leaves the session idle.
  // An in-process teammate's end is reported: idle, or failed when the turn ended in an error. The
  // list still shows the teammate running inside this hook, so its status is set here.
  on('turn.complete', async ($, e, next) => {
    hasActivitySinceBeat = true
    if (e.agentId === undefined) {
      isTurnRunning = false
      return next(e)
    }

    const agentId = e.agentId
    const status = e.reason === 'error' ? 'failed' : 'idle'
    const seq = nextSeq(team)
    team.ended.set(agentId, status)
    team.endedAt.set(agentId, ++team.turnGen)
    const observedGen = team.turnGen
    if (status === 'failed') {
      team.failures.set(agentId, new Set([...(team.failures.get(agentId) ?? []), seq]))
    }

    try {
      const sessionId = await $.session.id()
      const agents = await $.agent.list()
      const sync = teamSync(team, sessionId, agents, seq, observedGen, (a) =>
        a.id === agentId ? status : undefined
      )
      if (sync !== undefined) {
        const run = await $.process.run(
          [`${$.plugin.root}/bin/dashboard`, 'session', 'teammates-sync', '--session', sessionId],
          { stdin: sync.stdin, timeoutMs: TEAMMATES_SYNC_TIMEOUT_MS, env: BOARD_CALL_ENV }
        )
        recordSent(team, sessionId, sync, run.exitCode)
      }
    } catch {
      // Dropped: the next tick reports the team again.
    } finally {
      team.pending.delete(seq)
    }

    return next(e)
  })

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    isInteractive = e.isInteractive

    try {
      recordedSettings = await recordTeammateSettings($, await $.session.id(), recordedSettings)
    } catch {
      // An interactive session records it again on the next tick.
    }

    // A `-p` run or the SDK has nobody at the prompt to wake.
    if (!e.isInteractive) {
      return started
    }

    let lastCheckAt = 0

    $.clock.every(TICK_MS, async () => {
      const seq = nextSeq(team)
      const observedGen = team.turnGen
      let sessionId: string
      try {
        // Read every tick, not once: after a `/clear` or a resume the process goes on under another
        // session id.
        sessionId = await $.session.id()
        recordedSettings = await recordTeammateSettings($, sessionId, recordedSettings).catch(
          () => recordedSettings
        )
        // Before the team sync, which a slow board can hold for minutes: telling a teammate its
        // result needs nothing from it.
        await tellAgentRuns($, sessionId)
        // The team as the list shows it now, sent only when it differs from the last report: this
        // corrects a missed event, such as a teammate stopped partway through a turn, and never
        // reports activity of its own.
        const agents = await $.agent.list().catch(() => undefined)
        const sync =
          agents === undefined
            ? undefined
            : teamSync(team, sessionId, agents, seq, observedGen, () => undefined)
        if (sync !== undefined) {
          const run = await $.process
            .run(
              [
                `${$.plugin.root}/bin/dashboard`,
                'session',
                'teammates-sync',
                '--session',
                sessionId,
              ],
              {
                stdin: sync.stdin,
                timeoutMs: TEAMMATES_SYNC_TIMEOUT_MS,
                env: BOARD_CALL_ENV,
              }
            )
            .catch(() => undefined)
          if (run !== undefined) {
            recordSent(team, sessionId, sync, run.exitCode)
          }
        }
      } finally {
        team.pending.delete(seq)
      }

      // Released answers stay released until consumed, so without this every check would re-deliver
      // them. Kept per session in $.store, so a reload or restart does not re-deliver either.
      const deliveredKey = `delivered-board-items:${sessionId}`
      const now = await $.clock.now()

      if (hasActivitySinceBeat && now - lastBeatAt >= BEAT_INTERVAL_MS) {
        hasActivitySinceBeat = false
        lastBeatAt = now
        // A failed or timed-out beat is dropped, not retried: the next activity re-arms one, and a
        // rejection here must not cost this tick its check.
        await $.process
          .run([`${$.plugin.root}/bin/dashboard`, 'session', 'heartbeat', '--session', sessionId], {
            timeoutMs: BEAT_TIMEOUT_MS,
            env: BOARD_CALL_ENV,
          })
          .catch(() => undefined)
      }

      if (isTurnRunning || now - lastCheckAt < CHECK_INTERVAL_MS) {
        return
      }

      lastCheckAt = now
      const turnStartsBefore = turnStarts
      // Residual: a death line or a PR change is recorded when the check prints it (a death as
      // reported, a PR change as the new baseline), so it is lost if the check then rejects at its
      // timeout, or if the submit below rejects. An answer is not: it is re-printed until consumed.
      const { exitCode, stdout } = await $.process.run(
        [`${$.plugin.root}/bin/mailbox`, 'check', '--session', sessionId],
        { timeoutMs: CHECK_TIMEOUT_MS, env: BOARD_CALL_ENV }
      )

      const output = stdout.trim()
      const entries = output === '' ? [] : output.split(ENTRY_START)
      // Every entry that is not an answer is delivered whatever the exit code and whatever the
      // session is doing: `$.prompt.submit` queues behind a running turn. A death line or a PR
      // change is printed once and recorded as reported; a "could not be polled" line is never
      // recorded and repeats each check until the PR polls again.
      // Answer entries are re-printed until consumed, so a stale or unreliable read can wait.
      const delivered = new Set(asStringArray(await $.store.get(deliveredKey)))
      const isAnswerReadUsable =
        (exitCode === 0 || exitCode === PARTIAL_EXIT) &&
        !isTurnRunning &&
        turnStarts === turnStartsBefore
      const reportedIds = entries.flatMap((entry) => releasedItemId(entry) ?? [])
      const wake = entries.filter((entry) => {
        // A failed-turn entry repeats until a turn starts, so like an answer it waits for a usable
        // read and is never recorded as delivered.
        if (FAILED_TURN_ENTRY.test(entry)) {
          return isAnswerReadUsable
        }

        const id = releasedItemId(entry)
        if (id === undefined) {
          return true
        }

        return isAnswerReadUsable && !delivered.has(id)
      })

      if (wake.length > 0) {
        await $.prompt.submit({ text: wake.join('\n') })
      }

      if (isAnswerReadUsable) {
        // Recorded only after the submit, so one that rejects leaves the answer to be delivered by
        // the next check. Only ids the check still reports are kept on a complete read: a consumed
        // answer drops out, so the list stays as small as the board's open set. A partial read
        // cannot tell consumed from unread, so it only adds.
        await $.store.set(
          deliveredKey,
          exitCode === 0 ? reportedIds : [...new Set([...delivered, ...reportedIds])]
        )
      }
    })

    return started
  })
}

type MemberStatus = 'running' | 'idle' | 'failed'

interface TeamState {
  // The team the CLI last saved, for `lastSentSession`; undefined until a sync was saved.
  lastSent: string | undefined
  lastSentSession: string | undefined
  // How each teammate's last turn ended, until its next turn starts. It overrides the list, which can
  // still show a finished teammate running.
  ended: Map<string, 'idle' | 'failed'>
  // One count of teammate turn starts and ends, and the count at each teammate's latest start and
  // latest end, so a lead call can tell that a turn both started and ended while it ran.
  turnGen: number
  startedAt: Map<string, number>
  endedAt: Map<string, number>
  // The failed turns not yet saved, per teammate, each as the seq its turn.complete reserved. Only a
  // saved sync that carried a token removes it, so a failure is reported once however the teammate's
  // status moves afterwards.
  failures: Map<string, Set<number>>
  // Counts withdrawals, so a saved sync can tell the one it carried from one set after it read them.
  markGen: number
  // The reserved seqs whose sync has not finished, from the event that reserved each. While another
  // sync's seq is pending, the team is never skipped as unchanged: that sync may still lose to a newer
  // seq, and the CLI's seq check picks the winner.
  pending: Set<number>
  // The highest seq the CLI saved, so a sync that finishes late never replaces a newer key.
  savedSeq: number
  seq: number
  shutdownRequested: Set<string>
  // The agents whose request was withdrawn, with the generation of the latest withdrawal, until a
  // saved sync that carried that generation has told the CLI to unmark them.
  shutdownWithdrawn: Map<string, number>
}

interface TeamSyncPayload {
  key: string
  seq: number
  stdin: string
  // The shutdown requests the sync carried and the members it listed, as agent ids, for `recordSent`
  // to forget a request once the CLI has saved the departure it explains.
  shutdownIds: string[]
  memberIds: string[]
  // The withdrawals the sync carried, id to generation, for `recordSent` to act on only the entries
  // that have not changed since, and the failure tokens it carried per agent.
  withdrawn: [string, number][]
  failures: [string, number[]][]
}

// Records `sync` as what was last sent once the CLI saved it (exit 0) and no newer sync was saved
// first, and forgets each shutdown request that sync carried for a teammate it no longer listed.
// Any other exit leaves the last record and the requests alone, so the same team is sent again.
function recordSent(
  team: TeamState,
  sessionId: string,
  sync: TeamSyncPayload,
  exitCode: number
): void {
  if (exitCode !== 0 || sync.seq <= team.savedSeq) {
    return
  }

  team.lastSent = sync.key
  team.lastSentSession = sessionId
  team.savedSeq = sync.seq
  for (const [id, tokens] of sync.failures) {
    const unsaved = team.failures.get(id)
    for (const token of tokens) {
      unsaved?.delete(token)
    }

    if (unsaved?.size === 0) {
      team.failures.delete(id)
    }
  }

  for (const [id, gen] of sync.withdrawn) {
    if (team.shutdownWithdrawn.get(id) === gen) {
      team.shutdownWithdrawn.delete(id)
    }
  }

  for (const id of sync.shutdownIds) {
    if (!sync.memberIds.includes(id)) {
      team.shutdownRequested.delete(id)
    }
  }
}

// The sync, numbered `seq`, to send for the in-process teammates in `agents`. A member's status is
// `override`'s when it gives one, else how its last turn ended (`team.ended`) until its next turn
// starts, else running or not by the list. A member with unsaved failures carries them as
// `failedSeqs`. The sync also carries the agent ids the lead asked to shut down. It is undefined
// when that is what was last saved for `sessionId` and no other sync is pending. `agents` was read
// after `seq` was reserved and `observedGen` (`team.turnGen`) was taken, so it cannot show what
// happened later: the state of an agent it does not list is dropped only when that state is no newer
// than that.
function teamSync(
  team: TeamState,
  sessionId: string,
  agents: readonly AgentInfo[],
  seq: number,
  observedGen: number,
  override: (agent: AgentInfo) => MemberStatus | undefined
): TeamSyncPayload | undefined {
  const members = agents
    .filter((a) => a.kind === IN_PROCESS_KIND)
    .map((a) => {
      const status = override(a) ?? team.ended.get(a.id) ?? listedStatus(a)
      const failedSeqs = [...(team.failures.get(a.id) ?? [])].sort((x, y) => x - y)
      return {
        agentId: a.id,
        ...(a.teammateId === undefined ? {} : { teammateId: a.teammateId }),
        name: a.name ?? a.id,
        role: a.type,
        status,
        ...(failedSeqs.length === 0 ? {} : { failedSeqs }),
        ...(team.shutdownRequested.has(a.id) ? { shutdownRequested: true } : {}),
      }
    })
    .sort((x, y) => x.agentId.localeCompare(y.agentId))
  const listedIds = new Set(members.map((m) => m.agentId))
  for (const id of [
    ...team.ended.keys(),
    ...team.startedAt.keys(),
    ...team.endedAt.keys(),
    ...team.failures.keys(),
  ]) {
    if (listedIds.has(id)) {
      continue
    }

    if (
      (team.startedAt.get(id) ?? -1) <= observedGen &&
      (team.endedAt.get(id) ?? -1) <= observedGen
    ) {
      team.ended.delete(id)
      team.startedAt.delete(id)
      team.endedAt.delete(id)
    }

    const unsaved = team.failures.get(id)
    for (const token of unsaved ?? []) {
      if (token <= seq) {
        unsaved?.delete(token)
      }
    }

    if (unsaved?.size === 0) {
      team.failures.delete(id)
    }
  }

  const shutdownIds = [...team.shutdownRequested].sort()
  const withdrawn = byId(team.shutdownWithdrawn)
  const failures = members.flatMap((m): [string, number[]][] =>
    m.failedSeqs === undefined ? [] : [[m.agentId, m.failedSeqs]]
  )
  const key = JSON.stringify({ members, shutdownIds, withdrawn })
  if (key === team.lastSent && sessionId === team.lastSentSession && !hasOtherPending(team, seq)) {
    return undefined
  }

  return {
    key,
    seq,
    stdin: JSON.stringify({
      seq,
      members,
      shutdownRequested: shutdownIds,
      shutdownWithdrawn: withdrawn.map(([id]) => id),
    }),
    shutdownIds,
    memberIds: members.map((m) => m.agentId),
    withdrawn,
    failures,
  }
}

function byId(entries: ReadonlyMap<string, number>): [string, number][] {
  return [...entries].sort(([a], [b]) => a.localeCompare(b))
}

// Reserves the next seq and marks it pending until its sync finishes. A sync takes its seq when its
// event fires, before the list read, so seq order is event order however long each list read takes.
function nextSeq(team: TeamState): number {
  team.seq = Math.max(team.seq + 1, Date.now())
  team.pending.add(team.seq)
  return team.seq
}

function hasOtherPending(team: TeamState, seq: number): boolean {
  return [...team.pending].some((other) => other !== seq)
}

// Whether the teammate ran a turn that started after `startGen` and has ended since. A turn that
// was already running when the call began is not one: the turn the call starts is still to come.
function endedDuringCall(team: TeamState, agentId: string, startGen: number): boolean {
  const started = team.startedAt.get(agentId) ?? -1
  return started > startGen && (team.endedAt.get(agentId) ?? -1) > started
}

// A listed teammate's status when no event overrides it: running or not, as the list shows.
function listedStatus(agent: AgentInfo): MemberStatus {
  return agent.status === 'running' ? 'running' : 'idle'
}

// The teammate a lead's Agent or SendMessage call addresses: the spawned name, or the recipient.
// `call` is the tool.call event, which carries the tool's arguments as its own fields.
function messageTarget(tool: string, call: object): string | undefined {
  const value = (call as Record<string, unknown>)[tool === 'Agent' ? 'name' : 'to']
  return typeof value === 'string' && value !== '' ? value : undefined
}

// The structured protocol message a SendMessage call carries, as an object or as JSON text.
function protocolMessage(call: object): Record<string, unknown> | undefined {
  let message = (call as Record<string, unknown>).message
  if (typeof message === 'string') {
    try {
      message = JSON.parse(message)
    } catch {
      return undefined
    }
  }

  return typeof message === 'object' && message !== null
    ? (message as Record<string, unknown>)
    : undefined
}

// Whether a SendMessage call carries a shutdown request.
function shutdownTarget(tool: string, call: object): boolean {
  return tool === 'SendMessage' && protocolMessage(call)?.type === 'shutdown_request'
}

// Whether a teammate's SendMessage call rejects a shutdown request.
function isShutdownRejection(call: object): boolean {
  const message = protocolMessage(call)
  return message?.type === 'shutdown_response' && message.approve === false
}

// Whether a tool call's result is a refusal or an error, so the call did not do what it asked.
function isRefusedOrErrored(result: unknown): boolean {
  if (typeof result !== 'object' || result === null) {
    return false
  }

  const fields = result as Record<string, unknown>
  return typeof fields.deny === 'string' || fields.isError === true
}

const releasedItemId = (entry: string): string | undefined => RELEASED_ITEM.exec(entry)?.[1]

const asStringArray = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []

/**
 * Tells each in-process teammate how its `agent-run` or `test-lock --agent` run ended (FLOW-485).
 * Claude Code doesn't wake a teammate when a background command finishes, and `$.session.send`
 * does: a message starts a new turn for an idle teammate and queues for a busy one. A run is marked
 * told only after its send is delivered, and the CLI marks it only if it is still finished or lost
 * under its lock. A refused send, or a failed read or mark, leaves the run for the next tick. Two
 * things clear a run: its send is delivered, or its teammate is no longer on the team's agent list,
 * which is marked told with no send since nothing can receive it. An agent list that can't be read
 * clears nothing. A mark that fails after a delivered send leaves the run untold, so the next tick
 * sends it again: a repeat of how a run ended is harmless, and the alternative is a run marked told
 * before it was delivered.
 */
const tellAgentRuns = async ($: EngineInterface, sessionId: string): Promise<void> => {
  const listed = await $.process
    .run([`${$.plugin.root}/bin/mailbox`, 'agent-runs', '--session', sessionId], {
      timeoutMs: AGENT_RUNS_TIMEOUT_MS,
      env: BOARD_CALL_ENV,
    })
    .catch(() => undefined)
  if (listed === undefined || listed.exitCode !== 0) {
    return
  }

  const runs = parseAgentRuns(listed.stdout)
  if (runs.length === 0) {
    return
  }

  const agents = await $.agent.list().catch(() => undefined)
  const presentIds = agents === undefined ? undefined : new Set(agents.map((agent) => agent.id))
  for (const run of runs) {
    if (runsInFlight.has(run.runId)) {
      continue
    }

    runsInFlight.add(run.runId)
    try {
      if (presentIds !== undefined && !presentIds.has(run.agentId)) {
        await markAgentRunTold($, sessionId, run.runId)
        continue
      }

      const sent = await $.session
        .send({ to: { agentId: run.agentId }, text: agentRunMessage(run) })
        .catch(() => undefined)
      if (sent?.isDelivered !== true) {
        continue
      }

      await markAgentRunTold($, sessionId, run.runId)
    } finally {
      runsInFlight.delete(run.runId)
    }
  }
}

// Records the merged `teammateMode` setting for `mailbox teammate-mode`, which can't read settings
// itself. Returns the key it recorded, or `previous` when nothing changed or the record failed.
const recordTeammateSettings = async (
  $: EngineInterface,
  sessionId: string,
  previous: string | undefined
): Promise<string | undefined> => {
  const value = (await $.settings.read({ key: 'teammateMode' })) ?? null
  const key = `${sessionId}\u0000${JSON.stringify(value)}`
  if (key === previous) {
    return previous
  }

  const run = await $.process.run(
    [`${$.plugin.root}/bin/mailbox`, 'teammate-mode', '--record', '--session', sessionId],
    { stdin: JSON.stringify({ teammateMode: value }), timeoutMs: SETTINGS_RECORD_TIMEOUT_MS }
  )
  return run.exitCode === 0 ? key : previous
}

const markAgentRunTold = async ($: EngineInterface, sessionId: string, runId: string) => {
  await $.process
    .run(
      [`${$.plugin.root}/bin/mailbox`, 'agent-runs', '--session', sessionId, '--notified', runId],
      { timeoutMs: AGENT_RUNS_TIMEOUT_MS, env: BOARD_CALL_ENV }
    )
    .catch(() => undefined)
}

interface ListedRun {
  runId: string
  agentId: string
  label: string
  state: 'finished' | 'lost'
  exitCode?: number
}

export const parseAgentRuns = (stdout: string): ListedRun[] => {
  try {
    const parsed: unknown = JSON.parse(stdout)
    return Array.isArray(parsed) ? parsed.filter(isListedRun) : []
  } catch {
    return []
  }
}

export const agentRunMessage = (run: ListedRun): string =>
  run.state === 'finished'
    ? `Your background command finished with exit code ${run.exitCode}: \`${run.label}\`. Read its output from the background task, then carry on.`
    : `Your background command was lost: the process recording it ended without an exit code, so it may not have finished. Re-run it: \`${run.label}\`.`

const isListedRun = (value: unknown): value is ListedRun => {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  const run = value as Record<string, unknown>
  return (
    typeof run.runId === 'string' &&
    typeof run.agentId === 'string' &&
    typeof run.label === 'string' &&
    (run.state === 'lost' || (run.state === 'finished' && Number.isInteger(run.exitCode)))
  )
}
