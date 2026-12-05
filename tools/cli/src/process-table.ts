import { execFileSync } from 'node:child_process'

const PS_TIMEOUT_MS = 10_000
const PS_MAX_BUFFER_BYTES = 64 * 1024 * 1024

export interface TeammateArgv {
  agentId: string
  teamName: string
  parentSessionId: string | undefined
}

// `ps` output for the given `-o` columns, or null when the process table could not be read.
export const readPsOutput = (columns: string): string | null => {
  try {
    return execFileSync('ps', ['-axww', '-o', columns], {
      encoding: 'utf8',
      timeout: PS_TIMEOUT_MS,
      maxBuffer: PS_MAX_BUFFER_BYTES,
    })
  } catch {
    return null
  }
}

// When `pid` started, in epoch ms to whole seconds, or null when it could not be read. `lstart` is
// printed in the caller's locale, so the read pins it to the format Date.parse accepts.
export const readProcessStart = (pid: number): number | null => {
  try {
    const startedAt = Date.parse(
      execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8',
        timeout: PS_TIMEOUT_MS,
        env: { ...process.env, LC_ALL: 'C' },
      }).trim()
    )
    return Number.isNaN(startedAt) ? null : startedAt
  } catch {
    return null
  }
}

// A teammate's Claude process carries `--agent-id`, `--agent-name` and `--team-name` together; the
// lead's own CLI calls can carry `--agent-id` alone (`review-ledger senior shutdown --agent-id <id>`),
// so all three are required.
export const parseTeammateArgv = (command: string): TeammateArgv | undefined => {
  const agentId = /--agent-id\s+(\S+)/.exec(command)?.[1]
  const teamName = /--team-name\s+(\S+)/.exec(command)?.[1]
  const hasAgentName = /--agent-name\s+\S+/.test(command)
  if (agentId === undefined || teamName === undefined || !hasAgentName) {
    return undefined
  }

  const parentSessionId = /--parent-session-id\s+(\S+)/.exec(command)?.[1]
  return { agentId, teamName, parentSessionId }
}
