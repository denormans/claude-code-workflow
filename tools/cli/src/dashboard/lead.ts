import { parseTeammateArgv, readProcessStart, readPsOutput } from '../process-table.ts'

// A teammate's Claude process is launched with the session id of the lead that spawned it on its
// command line (`--parent-session-id`). What a teammate session runs (the wake mod's beat, or a Bash
// call such as test-lock) descends from that process, so walking up the process tree from it finds
// it. test-lock's board watcher is detached from that tree, so its lookup starts from the test-lock
// that runs it. The id names the lead's session as of the teammate's spawn: it does not follow the
// lead into a later session id.

const SESSION_ID_SHAPE = /^[A-Za-z0-9_-]+$/
// The executable is `claude`, or a versioned install at `…/claude/versions/<version>`.
const CLAUDE_COMMAND = /^(?:\S*\/)?claude(?:\s|$)|^\S*\/claude\/versions\/\S+/

export interface ProcessRow {
  pid: number
  ppid: number
  command: string
}

export interface TeammateIdentity {
  leadSessionId: string
  label: string
  pid: number
}

export interface ClaudeProcess {
  pid: number
  startedAt: number
}

// null when the process table could not be read, or `startPid` is given and no longer in it. Neither
// is the same as having no lead.
export const resolveLeadSessionId = (startPid?: number): string | undefined | null => {
  const rows = readProcessRows()
  if (rows === null || (startPid !== undefined && !rows.some((row) => row.pid === startPid))) {
    return null
  }

  return findLeadSessionId(rows, startPid ?? process.pid)
}

// The teammate this process runs under: the nearest ancestor whose command line carries the teammate
// flags, unless its recorded lead is `rawId` itself. undefined when there is no such ancestor or its
// lead is `rawId`; no further ancestor is consulted. null when the process table could not be read.
export const resolveTeammateIdentity = (rawId: string): TeammateIdentity | undefined | null => {
  const rows = readProcessRows()
  return rows === null ? null : findTeammateIdentity(rows, process.pid, rawId)
}

// The Claude process this CLI runs under: the nearest ancestor running the `claude` executable, so a
// `claude` started from another session's shell finds itself and not that session. undefined when
// there is no such ancestor, null when the process table or that ancestor's start time could not be
// read.
export const resolveClaudeProcess = (): ClaudeProcess | undefined | null => {
  const found = resolveClaudeCommand()
  return found === undefined || found === null
    ? found
    : { pid: found.pid, startedAt: found.startedAt }
}

export interface ClaudeCommand extends ClaudeProcess {
  // The process's command line as `ps` prints it: argv joined by spaces, unquoted.
  command: string
}

// resolveClaudeProcess, with the command line the process was started with. Same undefined and null
// cases.
export const resolveClaudeCommand = (): ClaudeCommand | undefined | null => {
  const rows = readProcessRows()
  if (rows === null) {
    return null
  }

  const pid = findClaudePid(rows, process.pid)
  const row = pid === undefined ? undefined : rows.find((r) => r.pid === pid)
  if (pid === undefined || row === undefined) {
    return undefined
  }

  const startedAt = readProcessStart(pid)
  return startedAt === null ? null : { pid, startedAt, command: row.command }
}

// Exported for the unit test, which hands it a process table rather than a real one.
export const findLeadSessionId = (rows: ProcessRow[], startPid: number): string | undefined =>
  findTeammateAncestor(rows, startPid)?.leadSessionId

// Exported for the unit test.
export const findTeammateIdentity = (
  rows: ProcessRow[],
  startPid: number,
  rawId: string
): TeammateIdentity | undefined => {
  const ancestor = findTeammateAncestor(rows, startPid)
  return ancestor !== undefined && ancestor.leadSessionId !== rawId ? ancestor : undefined
}

// Exported for the unit test.
export const findClaudePid = (rows: ProcessRow[], startPid: number): number | undefined =>
  ancestorsOf(rows, startPid).find((row) => CLAUDE_COMMAND.test(row.command))?.pid

// Exported for the unit test.
export const parseProcessTable = (psOutput: string): ProcessRow[] =>
  psOutput.split('\n').flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    if (!match) {
      return []
    }

    const [, pid, ppid, command] = match
    return [{ pid: Number(pid), ppid: Number(ppid), command }]
  })

const readProcessRows = (): ProcessRow[] | null => {
  const psOutput = readPsOutput('pid=,ppid=,command=')
  return psOutput === null ? null : parseProcessTable(psOutput)
}

// The nearest process, starting at `startPid` and walking up, whose command line names a lead.
const findTeammateAncestor = (
  rows: ProcessRow[],
  startPid: number
): TeammateIdentity | undefined => {
  for (const row of ancestorsOf(rows, startPid)) {
    const argv = parseTeammateArgv(row.command)
    const lead = teammateLeadId(row.command)
    if (argv !== undefined && lead !== undefined) {
      return {
        leadSessionId: lead,
        label: argv.agentId.split('@')[0] ?? argv.agentId,
        pid: row.pid,
      }
    }
  }

  return undefined
}

const teammateLeadId = (command: string): string | undefined => {
  const lead = parseTeammateArgv(command)?.parentSessionId
  return lead !== undefined && SESSION_ID_SHAPE.test(lead) ? lead : undefined
}

// `startPid`'s row, then each parent's in turn. A cycle in the table ends the walk.
const ancestorsOf = (rows: ProcessRow[], startPid: number): ProcessRow[] => {
  const byPid = new Map(rows.map((row) => [row.pid, row]))
  const chain = new Set<ProcessRow>()
  let row = byPid.get(startPid)
  while (row !== undefined && !chain.has(row)) {
    chain.add(row)
    row = byPid.get(row.ppid)
  }

  return [...chain]
}
