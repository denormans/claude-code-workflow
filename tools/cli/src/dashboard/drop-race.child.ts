// Helper for item.test.ts's drop-deferred test. Takes the node's state lock through updateState,
// signals readiness by creating readyPath, and holds the lock for HOLD_MS before saving an empty
// queue, as a concurrent `drop-deferred` of q1 would have left it. HOME and CLAUDE_CODE_SESSION_ID
// come from the inherited environment.
import { writeFileSync } from 'node:fs'
import { sleepMs } from './child-wait.ts'
import { updateState } from './state.ts'

const [, , sessionId, readyPath] = process.argv
const HOLD_MS = 600

updateState(sessionId, (current) => {
  writeFileSync(readyPath, '')
  sleepMs(HOLD_MS)
  return {
    registered: true,
    phase: '',
    openItemIds: [],
    ...current,
    deferredQuestions: [],
  }
})
