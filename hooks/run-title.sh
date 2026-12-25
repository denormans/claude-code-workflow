#!/bin/bash
# PreToolUse hook (Bash), FLOW-506: saves a call that names test-lock or agent-run, with its
# description, so the run it starts can show those words on the board instead of its command
# (tools/cli/src/mailbox/run-titles.ts says which saved call a run matches). It never blocks or
# changes the call: it prints nothing and exits 0 whatever happens.

set -uo pipefail

INPUT=$(cat)

# Cheap check first: this hook fires on every Bash call.
[[ "$INPUT" == *test-lock* || "$INPUT" == *agent-run* ]] || exit 0

printf '%s' "$INPUT" | "$(dirname "${BASH_SOURCE[0]:-$0}")/../bin/mailbox" run-title >/dev/null 2>&1

exit 0
