// Helper for item.test.ts's snapshot test: runs `item withdraw --all` in its own process, so the test can
// kill it when a hold-file read blocks. Creates readyPath immediately before the first read of
// holdPath, which the run makes only after it has read the open-item ledger. Prints `succeeded` or
// `failed`. HOME, CLAUDE_CODE_SESSION_ID and AI_WORKFLOW_APP_BIN come from the inherited
// environment.
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'

const [, , readyPath, holdPath] = process.argv

const realReadFileSync = fs.readFileSync
let signalled = false
fs.readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
  if (!signalled && args[0] === holdPath) {
    signalled = true
    fs.writeFileSync(readyPath, '')
  }
  return realReadFileSync(...args)
}) as typeof fs.readFileSync
syncBuiltinESMExports()

const { runItemWithdraw } = await import('./item.ts')
process.stdout.write(runItemWithdraw(undefined, true) ? 'succeeded' : 'failed')
