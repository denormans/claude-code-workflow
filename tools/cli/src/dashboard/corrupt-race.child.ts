// Helper for item.test.ts's corrupt-state tests. Takes the node's state lock through updateState,
// signals readiness by creating readyPath, and holds the lock for HOLD_MS before replacing the state
// file with text that is not JSON, or with the optional third argument's text, and saving nothing
// else, as an outside writer's broken write would have left it. HOME and CLAUDE_CODE_SESSION_ID
// come from the inherited environment.
import { writeFileSync } from 'node:fs'
import { sleepMs } from './child-wait.ts'
import { stateFilePath, updateState } from './state.ts'

const [, , sessionId, readyPath, damage = '{not json'] = process.argv
const HOLD_MS = 600

updateState(sessionId, () => {
  writeFileSync(readyPath, '')
  sleepMs(HOLD_MS)
  writeFileSync(stateFilePath(sessionId), damage)
  return null
})
