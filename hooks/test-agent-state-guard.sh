#!/bin/bash
# Test script for agent-state-guard.sh (FLOW-484)
# Drives the hook with Bash calls from the main agent, an in-process teammate, an ordinary
# sub-agent and an agent that can't be identified.

set -euo pipefail

HOOK_SCRIPT="$(cd "$(dirname "$0")" && pwd)/agent-state-guard.sh"
PASS=0
FAIL=0

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
TRANSCRIPT="$TMP/session.jsonl"
META_DIR="$TMP/session/subagents"
TEAMMATE="aimpl-0123456789abcdef"
SUBAGENT="a0123456789abcdef0"
mkdir -p "$META_DIR"
jq -n '{taskKind: "in_process_teammate", name: "impl", agentType: "impl",
  spawnedAgentType: "workflow:implementer"}' > "$META_DIR/agent-$TEAMMATE.meta.json"
jq -n '{agentType: "general-purpose"}' > "$META_DIR/agent-$SUBAGENT.meta.json"

# The whole refusal for each kind: the header, then the reason and the way forward. An agent the
# hook could not identify gets the unknown header; a confirmed in-process teammate the shared one.
TEAMMATE_HEADER="REFUSED: you share your team lead's session."
UNKNOWN_HEADER="REFUSED: this hook could not identify which agent you are, so it treats you as sharing your team lead's session."
refusal_text() {
  printf '%s\n\n%s\n%s\n' "$1" "$2" "$3"
}
RECORD_ENTRY_REFUSAL=$(refusal_text "$TEAMMATE_HEADER" \
  "workflow-state record-entry without your own --agent id would replace your team lead's workflow entry." \
  "Record your own entry instead:
  workflow-state record-entry --phase <phase> --key \"<TICKET-ID>\" --agent \"$TEAMMATE\"")
OTHER_ENTRY_REFUSAL=$(refusal_text "$TEAMMATE_HEADER" \
  "workflow-state record-entry --agent must name your own agent id; another id would write that agent's workflow entry." \
  "Record your own entry instead:
  workflow-state record-entry --phase <phase> --key \"<TICKET-ID>\" --agent \"$TEAMMATE\"")
MALFORMED_REFUSAL=$(refusal_text "$UNKNOWN_HEADER" \
  "workflow-state record-entry without your own --agent id would replace your team lead's workflow entry." \
  "Your agent id is malformed, so you can't record a workflow entry. Report this to your team lead.")
BYPASS_REFUSAL=$(refusal_text "$TEAMMATE_HEADER" \
  "workflow-state bypass records an exception for the whole session, your team lead included." \
  "Only your team lead can record one. Ask them if you need it.")
UNKNOWN_BYPASS_REFUSAL=$(refusal_text "$UNKNOWN_HEADER" \
  "workflow-state bypass records an exception for the whole session, your team lead included." \
  "Only your team lead can record one. Ask them if you need it.")
SESSION_REFUSAL=$(refusal_text "$TEAMMATE_HEADER" \
  "This dashboard session command changes your team lead's board session." \
  "Your team lead runs these. Report to them instead.")
ITEM_ALL_REFUSAL=$(refusal_text "$TEAMMATE_HEADER" \
  "dashboard item consume --all and withdraw --all would clear your team lead's items." \
  "Act on your own item with --item \"<id>\" instead.")
UNPARSEABLE_REFUSAL=$(refusal_text "$TEAMMATE_HEADER" \
  "This command could not be parsed, and it names a command that changes your team lead's state." \
  "Split it into simpler commands.")
COMPLEX_REFUSAL=$(refusal_text "$TEAMMATE_HEADER" \
  "This command is too complex for the guard to check, and it names a command that changes your team lead's state." \
  "Run the protected command on its own, in a separate call.")

# $1 description, $2 refused|allowed, $3 command, $4 agent_id (empty = main agent),
# $5 the whole stderr a refusal must print (empty: any refusal), $6 hook (default: the real one)
expect() {
  local description="$1" want="$2" command="$3" agent="$4" stderr_text="${5:-}" hook="${6:-$HOOK_SCRIPT}"
  local input actual=0 got
  printf '%s' "$command" > "$TMP/command"
  input=$(jq -n --rawfile cmd "$TMP/command" --arg agent "$agent" --arg t "$TRANSCRIPT" \
    '{session_id: "s-1", transcript_path: $t, tool_name: "Bash", tool_input: {command: $cmd}}
     + (if $agent == "" then {} else {agent_id: $agent} end)')
  printf '%s' "$input" | bash "$hook" >"$TMP/out" 2>"$TMP/err" || actual=$?
  got=allowed
  if [[ "$actual" -eq 2 && ! -s "$TMP/out" ]] \
    && { [[ -z "$stderr_text" ]] || printf '%s\n' "$stderr_text" | cmp -s - "$TMP/err"; } \
    && { [[ -n "$stderr_text" ]] || head -n 1 "$TMP/err" | grep -q -F "REFUSED: "; }; then
    got=refused
  elif [[ "$actual" -ne 0 || -s "$TMP/err" || -s "$TMP/out" ]]; then
    got="exit $actual: $(cat "$TMP/err" "$TMP/out")"
  fi
  if [[ "$got" == "$want" ]]; then
    echo "PASS: $description"
    PASS=$((PASS + 1))
  else
    echo "FAIL: $description (want $want, got $got)"
    FAIL=$((FAIL + 1))
  fi
}

echo "=== Agent State Guard Tests ==="

# --- An in-process teammate ---
expect "teammate: record-entry without --agent" refused \
  'workflow-state record-entry --phase implementation --key "FLOW-1"' "$TEAMMATE" "$RECORD_ENTRY_REFUSAL"
expect "teammate: record-entry with another agent's id" refused \
  'workflow-state record-entry --phase implementation --agent aother-0123456789abcdef' "$TEAMMATE" "$OTHER_ENTRY_REFUSAL"
expect "teammate: record-entry with its own id" allowed \
  "workflow-state record-entry --phase implementation --key FLOW-1 --agent $TEAMMATE" "$TEAMMATE"
expect "teammate: record-entry with --agent=its own id" allowed \
  "workflow-state record-entry --phase implementation --agent=$TEAMMATE" "$TEAMMATE"
expect "teammate: record-entry with its own id, inside a group" allowed \
  "(workflow-state record-entry --phase implementation --agent $TEAMMATE)" "$TEAMMATE"
expect "teammate: record-entry with its own id, inside a command substitution" allowed \
  "echo \$(workflow-state record-entry --phase implementation --agent $TEAMMATE)" "$TEAMMATE"
expect "teammate: record-entry with another agent's id, inside a group" refused \
  '(workflow-state record-entry --phase implementation --agent aother-0123456789abcdef)' "$TEAMMATE"
expect "teammate: record-entry without --agent, inside a group" refused \
  '(workflow-state record-entry --phase implementation)' "$TEAMMATE"
expect "teammate: a quoted id that ends in a parenthesis is not its own id" refused \
  "workflow-state record-entry --phase implementation --agent \"$TEAMMATE)\"" "$TEAMMATE"
expect "teammate: a quoted ( before --all does not hide consume --all" refused \
  'dashboard item consume "(" --all' "$TEAMMATE" "$ITEM_ALL_REFUSAL"
expect "teammate: a quoted ) before --all does not hide withdraw --all" refused \
  'dashboard item withdraw --reason ")" --all' "$TEAMMATE"
expect "teammate: an escaped ( before --all does not hide consume --all" refused \
  'dashboard item consume \( --all' "$TEAMMATE"
expect "teammate: a quoted ; before --all does not hide consume --all" refused \
  'dashboard item consume ";" --all' "$TEAMMATE"
expect "teammate: a quoted newline before --all does not hide consume --all" refused \
  $'dashboard item consume "\n" --all' "$TEAMMATE"
expect "teammate: a backslash-newline does not split dashboard session enter" refused \
  $'dashboard session \\\nenter' "$TEAMMATE"
expect "teammate: a backslash-newline does not split workflow-state bypass" refused \
  $'workflow-state \\\nbypass' "$TEAMMATE"
expect "teammate: a backslash-newline in a heredoc body is not a command" allowed \
  $'cat <<\'EOF\'\nnote \\\nworkflow-state bypass\nEOF' "$TEAMMATE"
expect "teammate: a heredoc opener continued before | bash is not data" refused \
  $'cat <<\'EOF\' \\\n| bash\nworkflow-state bypass\nEOF\necho done' "$TEAMMATE"
expect "teammate: a heredoc opener continued after | is not data" refused \
  $'cat <<\'EOF\' |\\\nbash\nworkflow-state bypass\nEOF\necho done' "$TEAMMATE"
expect "teammate: a heredoc opener with bash split across a continuation is not data" refused \
  $'cat <<\'EOF\' | ba\\\nsh\nworkflow-state bypass\nEOF\necho done' "$TEAMMATE"
expect "teammate: a stripped opener's continuation line stays command text" refused \
  $'cat <<\'EOF\' \\\n&& workflow-state bypass\nEOF\necho done' "$TEAMMATE" "$COMPLEX_REFUSAL"
expect "teammate: a backslash ending a comment on a heredoc opener does not continue it" refused \
  $'cat <<\'EOF\' # c \\\nEOF\nworkflow-state bypass\nEOF\necho done' "$TEAMMATE" "$COMPLEX_REFUSAL"
expect "teammate: a double-quoted span across a continued opener hides no command" refused \
  $'cat <<\'EOF\' "x \\\n# y" \\\n; workflow-state bypass\nEOF\necho done' "$TEAMMATE" "$COMPLEX_REFUSAL"
expect "teammate: a single-quoted span across a continued opener hides no command" refused \
  $'cat <<\'EOF\' \'x \\\n# y\' \\\n; workflow-state bypass\nEOF\necho done' "$TEAMMATE" "$COMPLEX_REFUSAL"
expect "teammate: a dollar-quoted word before a continued opener hides no command" refused \
  $'cat <<\'EOF\' $\'a\\\' #b\' \\\n; workflow-state bypass\nEOF\necho done' "$TEAMMATE" "$COMPLEX_REFUSAL"
expect "teammate: a comment ending a double-quoted continuation hides no command" refused \
  $'cat <<\'EOF\' "x \\\ny" # c \\\nEOF\nworkflow-state bypass\nEOF\necho done' "$TEAMMATE" "$COMPLEX_REFUSAL"
expect "teammate: a comment ending a single-quoted continuation hides no command" refused \
  $'cat <<\'EOF\' \'x \\\ny\' # c \\\nEOF\nworkflow-state bypass\nEOF\necho done' "$TEAMMATE" "$COMPLEX_REFUSAL"
expect "teammate: a git commit message heredoc naming a protected command is data" allowed \
  $'git commit -m "$(cat <<\'EOF\'\nfix: don\'t run "workflow-state bypass"\nEOF\n)"' "$TEAMMATE"
expect "teammate: a gh pr create body heredoc naming a protected command is data" allowed \
  $'gh pr create --body "$(cat <<\'EOF\'\nit\'s "x": workflow-state bypass\nEOF\n)"' "$TEAMMATE"
expect "teammate: a piped heredoc body naming a protected command is data" allowed \
  $'cat <<\'EOF\' | gh pr create --body-file -\nit\'s workflow-state bypass\nEOF' "$TEAMMATE"
expect "teammate: a quote inside \${...} does not close the outer quote" refused \
  $'echo "${x-"\ncat <<\'EOF\'\n"}; workflow-state bypass\nEOF\necho done' "$TEAMMATE" "$COMPLEX_REFUSAL"
expect "teammate: a quote inside \$(...) does not close the outer quote" refused \
  $'echo "$(echo "\ncat <<\'EOF\'\n"); workflow-state bypass\nEOF\necho done' "$TEAMMATE" "$COMPLEX_REFUSAL"
expect "teammate: a quote inside backticks does not close the outer quote" refused \
  $'echo "`echo "\ncat <<\'EOF\'\n"`; workflow-state bypass\nEOF\necho done' "$TEAMMATE" "$COMPLEX_REFUSAL"
expect "teammate: a # inside backticks is not a comment" refused \
  $'echo `true #` \'\ncat <<\'EOF\'\n\'; workflow-state bypass\nEOF\necho done' "$TEAMMATE" "$COMPLEX_REFUSAL"
expect "teammate: a # and quote inside \${...} do not hide a command" refused \
  $'echo ${x//|#\'/}\ncat <<\'EOF\'\n\'}; workflow-state bypass\nEOF\necho done' "$TEAMMATE" "$COMPLEX_REFUSAL"
expect "teammate: a kept opener's body is not lexed as shell" refused \
  $'wc -l <<\'EOF\'\n"\nEOF\n"\ncat <<\'X\'\n"; workflow-state bypass\nX\necho done' "$TEAMMATE"
expect "teammate: a kept opener inside \$( ) does not desync the quote state" refused \
  $'echo "$(wc -l <<\'EOF\'\n)"\nEOF\n)" "\ncat <<\'X\'\n"; workflow-state bypass\nX\necho done' "$TEAMMATE"
expect "teammate: a # after escaped backslashes is not classified" refused \
  $'echo \\\\\\\\ # "\n"\ncat <<\'X\'\n"; workflow-state bypass\nX\necho "done' "$TEAMMATE"
expect "teammate: a # right after ) is not classified" refused \
  $'(true)#\'\n\'\ncat <<\'X\'\n\'; workflow-state bypass\nX\necho done' "$TEAMMATE"
expect "teammate: a shift inside \$(( )) is not a heredoc opener" refused \
  $'cat $((x<<EOF))\nworkflow-state bypass\nEOF\necho done' "$TEAMMATE"
expect "teammate: a shift inside (( )) is not a heredoc opener" refused \
  $'cat /dev/null; ((x<<EOF))\nworkflow-state bypass\nEOF\necho done' "$TEAMMATE"
expect "teammate: a shift inside \$[ ] is not a heredoc opener" refused \
  $'cat $[x<<EOF]\nworkflow-state bypass\nEOF\necho done' "$TEAMMATE"
expect "teammate: a delimiter word longer than its identifier prefix is not stripped" refused \
  $'cat <<EOF-x\nhi\nEOF-x\nworkflow-state bypass\nEOF\necho done' "$TEAMMATE"
expect "teammate: a quoted delimiter followed by more word is not stripped" refused \
  $'cat <<\'EOF\'x\nhi\nEOFx\nworkflow-state bypass\nEOF\necho done' "$TEAMMATE"
expect "teammate: a delimiter with a quoted letter inside is not stripped" refused \
  $'cat <<E"O"F\nx\nEOF\nworkflow-state bypass\nE\necho done' "$TEAMMATE"
expect "teammate: a delimiter with an escaped letter is not stripped" refused \
  $'cat <<EO\\F\nhi\nEOF\nworkflow-state bypass\nEO\necho done' "$TEAMMATE"
expect "teammate: a delimiter line followed by ) ends the body inside \$( )" refused \
  $'x=$(cat <<\'EOF\'\nhi\nEOF)\nworkflow-state bypass\nEOF\necho done' "$TEAMMATE"
expect "teammate: a tab-stripped delimiter followed by ) ends a <<- body inside \$( )" refused \
  $'x=$(cat <<-\'EOF\'\nhi\n\tEOF)\nworkflow-state bypass\nEOF\necho done' "$TEAMMATE"
expect "teammate: a body line starting with the delimiter inside \$( ) is not stripped" refused \
  $'x=$(cat <<EOF\nhi\nEOF ; )\nworkflow-state bypass\nEOF\necho done' "$TEAMMATE"
expect "teammate: a substitution opened after << and still open is not stripped" refused \
  $'cat <<\'EOF\' $(\nworkflow-state bypass\n)\nEOF\necho done' "$TEAMMATE"
expect "teammate: a substitution after << and a redirect is not stripped" refused \
  $'cat <<\'EOF\' >/dev/null $(\nworkflow-state bypass >&2\n)\nEOF' "$TEAMMATE"
expect "teammate: a kept opener's body quote does not hide a later bypass (\$( ) after <<)" refused \
  $'cat <<\'EOF\' $(echo x)\nx"\nEOF\nworkflow-state bypass #"' "$TEAMMATE" "$COMPLEX_REFUSAL"
expect "teammate: a kept interpreter heredoc's body quote does not hide a later bypass" refused \
  $'python3 <<\'EOF\'\nx"\nEOF\nworkflow-state bypass #"' "$TEAMMATE" "$COMPLEX_REFUSAL"
expect "teammate: a kept opener's body single quote does not hide a later bypass" refused \
  $'cat <<\'EOF\' $(echo x)\nx\'\nEOF\nworkflow-state bypass #\'' "$TEAMMATE" "$COMPLEX_REFUSAL"
expect "teammate: a kept opener inside \$( ) body quote does not hide a later bypass" refused \
  $'x=$(cat <<\'EOF\' )\nx"\nEOF\nworkflow-state bypass #"' "$TEAMMATE" "$COMPLEX_REFUSAL"
expect "teammate: a double-quoted substitution after a kept opener is refused" refused \
  $'cat <<\'EOF\' "$(\nworkflow-state bypass >&2\n)"\nEOF' "$TEAMMATE" "$COMPLEX_REFUSAL"
expect "teammate: a case inside a double-quoted substitution makes the view unreliable" refused \
  $'echo "$(case a in a) echo "\ncat <<\'EOF\'\n"; workflow-state bypass; echo "\nEOF\n";; esac)"' "$TEAMMATE" "$COMPLEX_REFUSAL"
expect "teammate: consume --item with a trailing comment is allowed" allowed \
  'dashboard item consume --item abc123 # done with it' "$TEAMMATE"
expect "teammate: consume --item with a braced variable is allowed" allowed \
  'dashboard item consume --item "${ITEM}"' "$TEAMMATE"
expect "teammate: record-entry with its own --agent and a comment is allowed" allowed \
  "workflow-state record-entry --phase impl --key FLOW-1 --agent $TEAMMATE # mine" "$TEAMMATE"
expect "teammate: a grep for a protected command with a comment is allowed" allowed \
  "grep -rn 'workflow-state bypass' hooks/ # find callers" "$TEAMMATE"
expect "teammate: a session status call naming a verb in a comment is allowed" allowed \
  'dashboard session status # wait for the lead' "$TEAMMATE"
expect "teammate: a commit heredoc followed by a comment is allowed" allowed \
  $'git commit -m "$(cat <<\'EOF\'\nfix: refuse workflow-state bypass\nEOF\n)" && git log --oneline -1 # verify' "$TEAMMATE"
expect "teammate: an unreliable view allows protected words that are not adjacent (session)" allowed \
  $'cd "${REPO}" && git commit -m "$(cat <<\'EOF\'\nfix: dashboard: let session end run twice\nEOF\n)"' "$TEAMMATE"
expect "teammate: an unreliable view allows protected words that are not adjacent (bypass)" allowed \
  $'echo ${x}; cat <<\'EOF\' | wc -l\nworkflow-state docs: bypass is for the lead\nEOF' "$TEAMMATE"
expect "teammate: an ambiguous command may still mention a harmless dashboard verb" allowed \
  $'echo a # c\ndashboard session status' "$TEAMMATE"
expect "teammate: a delimiter then space and ) ends the body inside \$( )" refused \
  $'x=$(cat <<\'EOF\'\nhi\nEOF )\nworkflow-state bypass\nEOF\necho done' "$TEAMMATE"
expect "teammate: a delimiter fused to a word then ) ends the body inside \$( )" refused \
  $'x=$(cat <<\'EOF\'\nhi\nEOFx)\nworkflow-state bypass\nEOF\necho done' "$TEAMMATE"
expect "teammate: a delimiter then a command then ) ends the body inside \$( )" refused \
  $'x=$(cat <<\'EOF\'\nhi\nEOF echo a)\nworkflow-state bypass\nEOF\necho done' "$TEAMMATE"
expect "teammate: a doubled delimiter then ) ends the body inside \$( )" refused \
  $'x=$(cat <<\'EOF\'\nhi\nEOFEOF)\nworkflow-state bypass\nEOF\necho done' "$TEAMMATE"
expect "teammate: a tab then ) after a <<- delimiter ends the body inside \$( )" refused \
  $'x=$(cat <<-\'EOF\'\nhi\n\tEOF )\nworkflow-state bypass\nEOF\necho done' "$TEAMMATE"
expect "teammate: a heredoc inside a process substitution is not stripped" refused \
  $'cat <(cat <<\'EOF\'\nhi\nEOF)\nworkflow-state bypass\nEOF\necho done' "$TEAMMATE"
expect "teammate: a heredoc inside an output process substitution is not stripped" refused \
  $'cat >(cat <<\'EOF\'\nhi\nEOF)\nworkflow-state bypass\nEOF\necho done' "$TEAMMATE"
CHAIN_OPENERS=""
for ((chain_line = 0; chain_line < 4000; chain_line++)); do
  CHAIN_OPENERS+=$'cat <<A \\\n'
done
CHAIN_START=$SECONDS
expect "teammate: a 4000-line chain of continued openers is judged in linear time" refused \
  "${CHAIN_OPENERS}workflow-state bypass" "$TEAMMATE" "$COMPLEX_REFUSAL"
CHAIN_ELAPSED=$((SECONDS - CHAIN_START))
CHAIN_BOUND_SECONDS=12
if ((CHAIN_ELAPSED <= CHAIN_BOUND_SECONDS)); then
  PASS=$((PASS + 1))
  echo "PASS: the continued-opener chain finished in ${CHAIN_ELAPSED}s"
else
  FAIL=$((FAIL + 1))
  echo "FAIL: the continued-opener chain took ${CHAIN_ELAPSED}s (bound ${CHAIN_BOUND_SECONDS}s)"
fi
expect "teammate: a session verb inside a process substitution" refused \
  'cat <(dashboard session enter)' "$TEAMMATE"
expect "teammate: a session verb inside a command substitution" refused \
  'echo $(dashboard session enter)' "$TEAMMATE"
expect "teammate: a session verb inside a function body" refused \
  'f() (dashboard session enter)' "$TEAMMATE"
expect "teammate: record-entry by path, chained after another command" refused \
  'cd /tmp && /x/bin/workflow-state record-entry --phase implementation' "$TEAMMATE"
expect "teammate: record-entry on the second line" refused \
  $'echo hi\nworkflow-state record-entry --phase implementation' "$TEAMMATE"
expect "teammate: bypass" refused \
  'workflow-state bypass --reason "x"' "$TEAMMATE" "$BYPASS_REFUSAL"
expect "teammate: workflow-state check is allowed" allowed \
  "workflow-state check --agent $TEAMMATE" "$TEAMMATE"
expect "teammate: dashboard session enter" refused \
  'dashboard session enter --phase implementation' "$TEAMMATE" "$SESSION_REFUSAL"
for verb in leave pause resume end turn-start turn-end wait repair refresh-return launch-title launch; do
  expect "teammate: dashboard session $verb" refused \
    "dashboard session $verb --phase implementation" "$TEAMMATE"
done
expect "teammate: dashboard session status is allowed" allowed \
  'dashboard session status --json' "$TEAMMATE"
expect "teammate: dashboard answers is allowed" allowed 'dashboard answers' "$TEAMMATE"
expect "teammate: dashboard session heartbeat is allowed" allowed 'dashboard session heartbeat' "$TEAMMATE"
expect "teammate: dashboard session key is allowed" allowed 'dashboard session key --ticket FLOW-1' "$TEAMMATE"
expect "teammate: a quoted mention is allowed" allowed \
  'git commit -m "docs: say when to run dashboard session enter"' "$TEAMMATE"
expect "teammate: an unparseable command naming workflow-state" refused \
  'workflow-state bypass --reason "x' "$TEAMMATE" "$UNPARSEABLE_REFUSAL"

# --- Items on the lead's node ---
expect "teammate: dashboard item consume --all" refused \
  'dashboard item consume --all --session node-1' "$TEAMMATE" "$ITEM_ALL_REFUSAL"
expect "teammate: dashboard item withdraw --all" refused \
  'dashboard item withdraw --session node-1 --all' "$TEAMMATE"
expect "teammate: dashboard item consume --all=true" refused \
  'dashboard item consume --all=true' "$TEAMMATE"
expect "teammate: dashboard item consume --item is allowed" allowed \
  'dashboard item consume --item item-1 --session node-1' "$TEAMMATE"
expect "teammate: dashboard item withdraw --item is allowed" allowed \
  'dashboard item withdraw --item item-1' "$TEAMMATE"
expect "teammate: an unparseable consume --all" refused \
  'dashboard item consume --all --reason "x' "$TEAMMATE" "$UNPARSEABLE_REFUSAL"

# --- Agents the guard leaves alone ---
expect "main agent: record-entry" allowed 'workflow-state record-entry --phase implementation' ""
expect "main agent: dashboard session enter" allowed 'dashboard session enter --phase implementation' ""
expect "main agent: dashboard item consume --all" allowed 'dashboard item consume --all' ""
expect "sub-agent: bypass" allowed 'workflow-state bypass --reason "x"' "$SUBAGENT"
expect "sub-agent: dashboard item withdraw --all" allowed 'dashboard item withdraw --all' "$SUBAGENT"

# --- Agents that can't be identified get the safeguards ---
expect "unknown agent: record-entry without --agent" refused \
  'workflow-state record-entry --phase implementation' "anobody-0123456789abcdef"
expect "unknown agent: record-entry with its own id" allowed \
  'workflow-state record-entry --phase implementation --agent anobody-0123456789abcdef' "anobody-0123456789abcdef"
expect "unknown agent: dashboard item consume --all" refused \
  'dashboard item consume --all' "anobody-0123456789abcdef"
expect "malformed agent id: record-entry with any --agent" refused \
  'workflow-state record-entry --phase implementation --agent ../x' "../x" "$MALFORMED_REFUSAL"

mkdir -p "$TMP/no-lib"
cp "$HOOK_SCRIPT" "$TMP/no-lib/agent-state-guard.sh"
expect "without the helper, a sub-agent's bypass is refused" refused \
  'workflow-state bypass --reason "x"' "$SUBAGENT" "$UNKNOWN_BYPASS_REFUSAL" "$TMP/no-lib/agent-state-guard.sh"

# --- A command larger than the pipe buffer is still checked ---
# A grep that stops reading at its first match, as GNU grep -q does, ahead of the real one on PATH.
mkdir -p "$TMP/early-grep"
printf '#!/bin/bash\nexit 0\n' > "$TMP/early-grep/grep"
chmod +x "$TMP/early-grep/grep"
BIG_PADDING=$(head -c 200000 /dev/zero | tr '\0' 'x')
PATH="$TMP/early-grep:$PATH" expect "teammate: a 200 KB command naming consume --all first is refused" refused \
  "dashboard item consume --all; echo $BIG_PADDING" "$TEAMMATE" "$ITEM_ALL_REFUSAL"

echo
echo "=== Results: $PASS passed, $FAIL failed ==="
[[ "$FAIL" -eq 0 ]]
