#!/bin/bash
# PreToolUse guard (Bash, Monitor), FLOW-485: Claude Code doesn't wake an in-process teammate when a
# background command it started finishes, so the teammate would never learn how it ended. For an
# in-process teammate, and for an agent that can't be identified, it refuses:
#   - a Bash call with run_in_background that doesn't run through `agent-run --agent <own id> --`
#     or `test-lock --agent <own id> [--beat <session>] --`, each followed by a command word whose
#     end the wake mod reports to the teammate (bin/agent-run, bin/test-lock, hooks/wake.ts)
#   - every Monitor call, since nothing would wake the teammate when the monitor fired
# The command must start with agent-run or test-lock, with spaces or tabs between the parts. A
# `cd <dir> &&` prefix is refused. The first token after `--` must start with a letter, `.`, `_`,
# `/`, `~`, a quote, or digits that a `<` or `>` does not follow; anything else is refused. A
# command with a newline or carriage return anywhere is refused: what follows it would run outside
# the recorder. This checks the form the teammate was told to use. It is not a parser, so work can
# run outside the recorder: work chained after the recorder on the same line, and anything the
# shell runs while expanding a word after `--`, such as a `$(...)` or backtick command substitution
# or a `<(...)` or `>(...)` process substitution in the recorded command's own words. Before `--`
# the only expansion is `~` to a path: the recorder path and the `--beat` value are allowlisted
# characters, double-quoted text with no `$`, backtick or backslash, or single-quoted text, which
# the shell takes literally.
# `--beat` is accepted for test-lock only, with a non-empty session id, since agent-run refuses it
# and would run nothing. The main agent, a pane teammate (its own session, no agent_id) and an
# ordinary sub-agent pass untouched. Fails open without jq.

set -euo pipefail

INPUT=$(cat)
command -v jq >/dev/null 2>&1 || exit 0

TOOL=$(printf '%s' "$INPUT" | jq -r '.tool_name // empty' 2>/dev/null) || exit 0
AGENT_ID=$(printf '%s' "$INPUT" | jq -r '.agent_id // empty' 2>/dev/null) || exit 0
[[ -n "$AGENT_ID" ]] || exit 0

if [[ "$TOOL" == "Bash" ]]; then
  IS_BACKGROUND=$(printf '%s' "$INPUT" | jq -r '.tool_input.run_in_background // false' 2>/dev/null) || exit 0
  [[ "$IS_BACKGROUND" == "true" ]] || exit 0
elif [[ "$TOOL" != "Monitor" ]]; then
  exit 0
fi

ACTOR_KIND="unknown"
ACTOR_ID=""
ACTOR_LIB="$(dirname "${BASH_SOURCE[0]:-$0}")/lib/actor.sh"
if [[ "$AGENT_ID" =~ ^[A-Za-z0-9_-]+$ ]]; then
  ACTOR_ID="$AGENT_ID"
  if [[ -r "$ACTOR_LIB" ]] && source "$ACTOR_LIB"; then
    identify_actor "$INPUT"
  fi
fi
if [[ "$ACTOR_KIND" != "in-process-teammate" && "$ACTOR_KIND" != "unknown" ]]; then
  exit 0
fi

if [[ -z "$ACTOR_ID" ]]; then
  FORM="Your agent id is malformed, so no background command can report back to you. Run it in the foreground, or report this to your team lead."
else
  FORM="Run it through one of these with your agent id, which tells you how it ended even after your turn ends:
  a test suite (waits its turn for the test lock):  test-lock --agent \"${ACTOR_ID}\" -- <test command>
  anything else (no lock):                          agent-run --agent \"${ACTOR_ID}\" -- <command>
or run it in the foreground.
To run in another directory, put the cd inside the command: test-lock --agent \"${ACTOR_ID}\" -- bash -c 'cd <dir> && <test command>'"
fi

if [[ "$TOOL" == "Monitor" ]]; then
  printf 'REFUSED: you share your team lead'"'"'s session, and nothing would wake you when this monitor fired.\n\n%s\n' "$FORM" >&2
  exit 2
fi

ONE_LINE_NOTE="Put the command on one line: a newline would run what follows it outside the recorder."
COMMAND=$(printf '%s' "$INPUT" | jq -r '.tool_input.command // empty' 2>/dev/null) || COMMAND=""
ID_QUOTED="(\"${ACTOR_ID}\"|'${ACTOR_ID}'|${ACTOR_ID})"
# Everything before `--` is an allowlist, so nothing there can open a word the recorder ends up
# inside or make another program the command. SAFE is the only unquoted character in the `--beat`
# value; a double-quoted segment (DQ) may hold anything but `"`, `$`, backtick and backslash, and a
# single-quoted one anything but `'`. The unquoted recorder path takes SAFE without `=`, since a
# path word with `=` could be a variable assignment, which would make `--agent` the command. A
# quoted recorder path may hold spaces and tabs; an unquoted one may not. A newline never reaches
# these patterns: it is refused first.
SAFE='[A-Za-z0-9_./~+@%:,=-]'
PATH_SAFE='[A-Za-z0-9_./~+@%:,-]'
DQ='[^"$`\\]'
TEST_LOCK="(\"(${DQ}*/)?test-lock\"|'([^']*/)?test-lock'|(${PATH_SAFE}*/)?test-lock)"
AGENT_RUN="(\"(${DQ}*/)?agent-run\"|'([^']*/)?agent-run'|(${PATH_SAFE}*/)?agent-run)"
BEAT_VALUE="(${SAFE}+|\"${DQ}+\"|'[^']+')"
# A separator in the form is a space or a tab; [[:space:]] would admit a newline.
WS="[ "$'\t'"]"
# The first token after `--` starts with a letter, `.`, `_`, `/`, `~`, a quote, or digits that a
# `<` or `>` does not follow (`2to3`, `7`, `7 arg` and a digit before a vertical tab or form feed
# pass, `2>log` does not). Anything else is refused.
AFTER_ID="${WS}+--${WS}+([A-Za-z._/~\"']|[0-9]+([^0-9<>]|\$))"
FORM_PATTERN="^${WS}*(${TEST_LOCK}${WS}+--agent${WS}+${ID_QUOTED}(${WS}+--beat${WS}+${BEAT_VALUE})?|${AGENT_RUN}${WS}+--agent${WS}+${ID_QUOTED})${AFTER_ID}"
if [[ "$COMMAND" == *$'\n'* || "$COMMAND" == *$'\r'* ]]; then
  printf 'REFUSED: you share your team lead'"'"'s session, and nothing tells you when a background command finishes.\n\n%s\n%s\n' "$FORM" "$ONE_LINE_NOTE" >&2
  exit 2
fi
if [[ -n "$ACTOR_ID" && "$COMMAND" =~ $FORM_PATTERN ]]; then
  exit 0
fi

printf 'REFUSED: you share your team lead'"'"'s session, and nothing tells you when a background command finishes.\n\n%s\n' "$FORM" >&2
exit 2
