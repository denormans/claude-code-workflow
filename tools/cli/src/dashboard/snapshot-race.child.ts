// Helper for item.test.ts's snapshot test. The withdraw run is blocked reading the FIFO at
// holdPath, kept open for writing by the watchdog process. The run creates readyPath after it reads
// the open-item ledger and immediately before its first read of holdPath. Once readyPath exists,
// this posts a new item owned by another agent, replaces the FIFO with a regular hold file for the
// owner, and ends the watchdog, which finishes the run's first read with end of file.
// If readyPath has not appeared after START_WAIT_MS, it posts nothing: it ends the watchdog, reports
// that on stderr and exits 1. HOME and CLAUDE_CODE_SESSION_ID come from the inherited environment.
import { renameSync, writeFileSync } from 'node:fs'
import { waitForFile } from './child-wait.ts'
import { updateState } from './state.ts'

const [, , sessionId, holdPath, watchdogPid, readyPath] = process.argv
const START_WAIT_MS = 15_000

try {
  if (waitForFile(readyPath, START_WAIT_MS)) {
    updateState(sessionId, (current) => ({
      registered: true,
      phase: '',
      ...current,
      openItemIds: [...(current?.openItemIds ?? []), 'item-new'],
      ownerAgentIds: { ...(current?.ownerAgentIds ?? {}), 'item-new': 'aother-0123456789abcdef' },
    }))
    writeFileSync(`${holdPath}.next`, 'item-own node-1\n')
    renameSync(`${holdPath}.next`, holdPath)
  } else {
    process.stderr.write(
      'snapshot-race: the withdraw run did not signal readiness in time — nothing was posted\n'
    )
    process.exitCode = 1
  }
} finally {
  process.kill(Number(watchdogPid))
}
