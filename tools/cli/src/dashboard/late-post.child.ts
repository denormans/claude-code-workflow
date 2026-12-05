// Helper for item.test.ts's bulk-withdraw test. Run by a stub board binary in the middle of its
// `item withdraw --all` call: records an item another agent posted while that call was in flight.
// HOME and CLAUDE_CODE_SESSION_ID come from the inherited environment.
import { updateState } from './state.ts'

const [, , sessionId] = process.argv

updateState(sessionId, (current) => ({
  registered: true,
  phase: '',
  ...current,
  openItemIds: [...(current?.openItemIds ?? []), 'item-late'],
  ownerAgentIds: { ...(current?.ownerAgentIds ?? {}), 'item-late': 'aother-0123456789abcdef' },
}))
