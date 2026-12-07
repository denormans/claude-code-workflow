#!/bin/bash
# PreToolUse guard (Bash, Monitor), FLOW-485: Claude Code doesn't wake an in-process teammate when
# a background command it started finishes, so the teammate would never learn how it ended. For an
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
# A foreground Bash call is refused for the same two kinds of agent when `--` appears anywhere
# after the literal word `test-lock`, once every own call prefix is removed. The word starts the
# command or follows any character outside letters, digits, `_`, `.` and `-`, so a prefix word, a
# keyword, `bash -c '...'`, a backtick, a variable path and a later line all hold it. The own call
# prefix is `test-lock --agent <own id> --` with its word boundary: the caller's own id (bare,
# `"..."` or `'...'`) comes right after `--agent` and a space or tab, each of the other two
# separators holds at least one space, tab or newline (backslash-newline continuations may
# surround it, but alone they join the words), and a quote may close the word. What follows the
# prefix is the command it records, and it is checked too: a later `test-lock` word with a `--`
# after it is refused, with a refusal that says to run the command in the background with the same
# prefix. A foreground call that outlasts its
# timeout, as a lock wait can, is moved to the background, and only a run recorded with the
# caller's own `--agent` id is then reported. So
# `test-lock --agent <own id> -- pnpm test -- --run` passes, `test-lock --agent <own id> -- node
# --test hooks/test-lock.test.ts --test-reporter=dot` is refused in the foreground, and a call with
# no `--agent`, or another id, is refused wherever its `--` falls. A caller whose id is malformed
# has no own prefix, and its foreground refusal says to report that to the team lead.
# These are refused though nothing runs a call: any mention of the word with a `--` after it in
# the same command (`grep test-lock f && pnpm test -- x`, `grep -rn test-lock --include=...`,
# `>out--1.txt`, a commit message quoting a call, a function defined in the same command that
# forwards its arguments to test-lock), a redirection or any other word between `test-lock` and
# `--agent` (`test-lock 2>&1 --agent <own id> -- x`), `--agent <own id>` split across lines, and
# `--beat` anywhere in the call. Split the command, or put `--agent <own id> --` right after the
# word.
# These pass, as accepted gaps: a spelling that yields the word, or the `--` token, only at run
# time (`test""-lock`, `te\st-lock`, `test-loc[k]`, `${T}ck`, `$(printf ...)`, `test-lock -\- x`),
# a function defined outside the command that forwards its arguments to test-lock, and `xargs` or
# `find -exec` feeding it arguments. Text that mentions the word with no `--` after it passes
# (`git add bin/test-lock`, `grep test-lock`), and so does a foreground command with no
# `test-lock` in it.
# In a background call, `--beat` is accepted for test-lock only, with a non-empty session id,
# since agent-run refuses it and would run nothing. The main agent, a pane teammate (its own
# session, no agent_id) and an ordinary sub-agent pass untouched. Fails open without jq.

set -euo pipefail

INPUT=$(cat)
command -v jq >/dev/null 2>&1 || exit 0

TOOL=$(printf '%s' "$INPUT" | jq -r '.tool_name // empty' 2>/dev/null) || exit 0
AGENT_ID=$(printf '%s' "$INPUT" | jq -r '.agent_id // empty' 2>/dev/null) || exit 0
[[ -n "$AGENT_ID" ]] || exit 0

IS_FOREGROUND_TEST_LOCK=false
if [[ "$TOOL" == "Bash" ]]; then
  IS_BACKGROUND=$(printf '%s' "$INPUT" | jq -r '.tool_input.run_in_background // false' 2>/dev/null) || exit 0
  if [[ "$IS_BACKGROUND" != "true" ]]; then
    FOREGROUND_COMMAND=$(printf '%s' "$INPUT" | jq -r '.tool_input.command // empty' 2>/dev/null) || exit 0
    [[ "$FOREGROUND_COMMAND" == *test-lock* ]] || exit 0
    IS_FOREGROUND_TEST_LOCK=true
  fi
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
  FORM="Your agent id is malformed, so no background command can report back to you. Report this to your team lead."
else
  FORM="Run it through one of these with your agent id, which tells you how it ended even after your turn ends:
  a test suite (waits its turn for the test lock):  test-lock --agent \"${ACTOR_ID}\" -- <test command>
  anything else (no lock):                          agent-run --agent \"${ACTOR_ID}\" -- <command>
or run it in the foreground.
To run in another directory, put the cd inside the command: test-lock --agent \"${ACTOR_ID}\" -- bash -c 'cd <dir> && <test command>'"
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
if [[ "$IS_FOREGROUND_TEST_LOCK" == "true" ]]; then
  # Group 1 is everything up to and including the boundary character before the last own call
  # prefix, group 8 everything after its `--`, so the loop removes the prefixes from the end until
  # none is left.
  SEPARATOR=$'(\\\\\n)*[ \t\n]([ \t\n]|\\\\\n)*'
  OWN_CALL_PATTERN="^((.*[^A-Za-z0-9_.-])?)test-lock[\"']?${SEPARATOR}--agent${WS}+${ID_QUOTED}${SEPARATOR}--(([ "$'\t\n'"].*)?)\$"
  CALL_PATTERN='(^|[^A-Za-z0-9_.-])test-lock.*--'

  REST="$FOREGROUND_COMMAND"
  OWN_PREFIX_REMOVED=false
  if [[ -n "$ACTOR_ID" ]]; then
    while [[ "$REST" =~ $OWN_CALL_PATTERN ]]; do
      REST="${BASH_REMATCH[1]} ${BASH_REMATCH[8]}"
      OWN_PREFIX_REMOVED=true
    done
  fi

  if [[ "$REST" =~ $CALL_PATTERN && -z "$ACTOR_ID" ]]; then
    printf 'REFUSED: you share your team lead'"'"'s session, and nothing can report a test-lock run to you: your agent id is malformed. Report this to your team lead.\n' >&2
    exit 2
  fi

  if [[ "$REST" =~ $CALL_PATTERN ]]; then
    printf 'REFUSED: you share your team lead'"'"'s session. A foreground call that outlasts its timeout, as a lock wait can, is moved to the background, and only a test-lock run recorded with your own --agent id is then reported to you.\n\nRun it as: test-lock --agent "%s" -- <test command>\nA command that only mentions test-lock and has `--` later on is refused too: split it, or put --agent "%s" -- right after test-lock.\n' "$ACTOR_ID" "$ACTOR_ID" >&2
    if [[ "$OWN_PREFIX_REMOVED" == "true" ]]; then
      printf 'If the later `test-lock` word with a `--` after it sits in the command a `test-lock --agent "%s" --` prefix of yours records (a path such as hooks/test-lock.test.ts followed by a flag does), run the call in the background with the same prefix.\n' "$ACTOR_ID" >&2
    fi
    exit 2
  fi

  exit 0
fi

if [[ "$TOOL" == "Monitor" ]]; then
  printf 'REFUSED: you share your team lead'"'"'s session, and nothing would wake you when this monitor fired.\n\n%s\n' "$FORM" >&2
  exit 2
fi

if [[ "$COMMAND" == *$'\n'* || "$COMMAND" == *$'\r'* ]]; then
  printf 'REFUSED: you share your team lead'"'"'s session, and nothing tells you when a background command finishes.\n\n%s\n%s\n' "$FORM" "$ONE_LINE_NOTE" >&2
  exit 2
fi
if [[ -n "$ACTOR_ID" && "$COMMAND" =~ $FORM_PATTERN ]]; then
  exit 0
fi

printf 'REFUSED: you share your team lead'"'"'s session, and nothing tells you when a background command finishes.\n\n%s\n' "$FORM" >&2
exit 2
