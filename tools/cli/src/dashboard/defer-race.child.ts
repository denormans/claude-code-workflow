// Helper for item.test.ts's deferred-question tests. Takes the node's state lock through updateState,
// signals readiness by creating readyPath, and holds the lock, until releasePath exists when one is
// given and otherwise for HOLD_MS, before saving a queue that holds one entry, q1, and a new phase,
// as a concurrent `--defer` and re-entry would have left it. HOME and CLAUDE_CODE_SESSION_ID come
// from the inherited environment.
import { writeFileSync } from 'node:fs'
import { holdUntilReleased } from './child-wait.ts'
import { updateState } from './state.ts'

const [, , sessionId, readyPath, releasePath] = process.argv
const HOLD_MS = 600

updateState(sessionId, (current) => {
  writeFileSync(readyPath, '')
  holdUntilReleased(releasePath, HOLD_MS)
  return {
    registered: true,
    openItemIds: [],
    ...current,
    phase: 'review',
    deferredQuestions: [
      {
        id: 'q1',
        lede: 'First?',
        body: '',
        recommend: 'Yes',
        whyMine: 'scope',
        deferredAtPhase: 'impl',
      },
    ],
    deferredIdCounter: 1,
  }
})
