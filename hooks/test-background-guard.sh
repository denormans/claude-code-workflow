#!/bin/bash
# Test script for background-guard.sh (FLOW-485): drives the hook with background Bash calls and
# Monitor calls from the main agent, an in-process teammate, an ordinary sub-agent and an agent that
# can't be identified, and checks that the shipped hooks.json registers it under both matchers.

set -euo pipefail

HOOK_DIR="$(cd "$(dirname "$0")" && pwd)"
HOOK_SCRIPT="$HOOK_DIR/background-guard.sh"
HOOKS_JSON="$HOOK_DIR/hooks.json"
PASS=0
FAIL=0

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
TRANSCRIPT="$TMP/session.jsonl"
META_DIR="$TMP/session/subagents"
TEAMMATE="aimpl-0123456789abcdef"
OTHER="aother-0123456789abcdef"
SUBAGENT="a0123456789abcdef0"
UNKNOWN="anobody-0123456789abcdef"
mkdir -p "$META_DIR"
jq -n '{taskKind: "in_process_teammate", name: "impl", agentType: "impl",
  spawnedAgentType: "workflow:implementer"}' > "$META_DIR/agent-$TEAMMATE.meta.json"
jq -n '{agentType: "general-purpose"}' > "$META_DIR/agent-$SUBAGENT.meta.json"

# The whole refusal: the header for the tool, a blank line, then the form to use.
BASH_HEADER="REFUSED: you share your team lead's session, and nothing tells you when a background command finishes."
MONITOR_HEADER="REFUSED: you share your team lead's session, and nothing would wake you when this monitor fired."
form_for() {
  printf 'Run it through one of these with your agent id, which tells you how it ended even after your turn ends:\n  a test suite (waits its turn for the test lock):  test-lock --agent "%s" -- <test command>\n  anything else (no lock):                          agent-run --agent "%s" -- <command>\nor run it in the foreground.\nTo run in another directory, put the cd inside the command: test-lock --agent "%s" -- bash -c '"'"'cd <dir> && <test command>'"'"'' "$1" "$1" "$1"
}
refusal_text() {
  printf '%s\n\n%s\n' "$1" "$2"
}
TEAMMATE_BASH_REFUSAL=$(refusal_text "$BASH_HEADER" "$(form_for "$TEAMMATE")")
TEAMMATE_NEWLINE_REFUSAL=$(printf '%s\n\n%s\n%s' "$BASH_HEADER" "$(form_for "$TEAMMATE")" \
  "Put the command on one line: a newline would run what follows it outside the recorder.")
foreground_refusal() {
  printf 'REFUSED: you share your team lead'"'"'s session. A foreground call that outlasts its timeout, as a lock wait can, is moved to the background, and only a test-lock run recorded with your own --agent id is then reported to you.\n\nRun it as: test-lock --agent "%s" -- <test command>\nA command that only mentions test-lock and has `--` later on is refused too: split it, or put --agent "%s" -- right after test-lock.\n' "$1" "$1"
}
TEAMMATE_FOREGROUND_REFUSAL=$(foreground_refusal "$TEAMMATE")
UNKNOWN_FOREGROUND_REFUSAL=$(foreground_refusal "$UNKNOWN")
MALFORMED_FOREGROUND_REFUSAL="REFUSED: you share your team lead's session, and nothing can report a test-lock run to you: your agent id is malformed. Report this to your team lead."
own_prefix_refusal() {
  foreground_refusal "$1"
  printf 'If the later `test-lock` word with a `--` after it sits in the command a `test-lock --agent "%s" --` prefix of yours records (a path such as hooks/test-lock.test.ts followed by a flag does), run the call in the background with the same prefix.\n' "$1"
}
TEAMMATE_OWN_PREFIX_REFUSAL=$(own_prefix_refusal "$TEAMMATE")
TEAMMATE_MONITOR_REFUSAL=$(refusal_text "$MONITOR_HEADER" "$(form_for "$TEAMMATE")")
UNKNOWN_BASH_REFUSAL=$(refusal_text "$BASH_HEADER" "$(form_for "$UNKNOWN")")
MALFORMED_REFUSAL=$(refusal_text "$BASH_HEADER" \
  "Your agent id is malformed, so no background command can report back to you. Report this to your team lead.")

# Arguments: $1 description, $2 refused|allowed, $3 tool (Bash|Monitor), $4 run_in_background
# (true|false), $5 command, $6 agent_id (empty = main agent), $7 the whole stderr a refusal must
# print
expect() {
  local description="$1" want="$2" tool="$3" background="$4" command="$5" agent="$6" stderr_text="${7:-}"
  local input actual=0 got
  printf '%s' "$command" > "$TMP/command"
  input=$(jq -n --rawfile cmd "$TMP/command" --arg agent "$agent" --arg t "$TRANSCRIPT" \
    --arg tool "$tool" --argjson bg "$background" \
    '{session_id: "s-1", transcript_path: $t, tool_name: $tool,
      tool_input: (if $tool == "Bash" then {command: $cmd, run_in_background: $bg} else {command: $cmd} end)}
     + (if $agent == "" then {} else {agent_id: $agent} end)')
  printf '%s' "$input" | "$HOOK_SCRIPT" >"$TMP/out" 2>"$TMP/err" || actual=$?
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

echo "=== Background Guard Tests ==="

# --- An in-process teammate ---
expect "teammate: a background agent-run naming another agent" refused Bash true \
  "agent-run --agent $OTHER -- x" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: a background pnpm test" refused Bash true 'pnpm test' "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: a background test-lock without --agent" refused Bash true 'test-lock -- pnpm test' "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: a background test-lock naming another agent" refused Bash true \
  "test-lock --agent $OTHER -- x" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: an id that only starts with its own is not its own" refused Bash true \
  "test-lock --agent ${TEAMMATE}x -- x" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: test-lock named later in the command is not the form" refused Bash true \
  "echo x; test-lock --agent $TEAMMATE -- pnpm test" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: Monitor" refused Monitor false 'tail -f /tmp/x' "$TEAMMATE" "$TEAMMATE_MONITOR_REFUSAL"

expect "teammate: a background agent-run with its own id" allowed Bash true \
  "agent-run --agent $TEAMMATE -- x" "$TEAMMATE"
expect "teammate: agent-run with the id in double quotes" allowed Bash true \
  "agent-run --agent \"$TEAMMATE\" -- x" "$TEAMMATE"
expect "teammate: agent-run with the id in single quotes" allowed Bash true \
  "agent-run --agent '$TEAMMATE' -- x" "$TEAMMATE"
expect "teammate: agent-run by quoted full path" allowed Bash true \
  "\"/x/bin/agent-run\" --agent $TEAMMATE -- x" "$TEAMMATE"
expect "teammate: agent-run by bare full path" allowed Bash true \
  "/x/bin/agent-run --agent $TEAMMATE -- x" "$TEAMMATE"
expect "teammate: agent-run after cd is refused" refused Bash true \
  "cd /abs/worktree && agent-run --agent $TEAMMATE -- x" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: agent-run around a test-lock" allowed Bash true \
  "agent-run --agent $TEAMMATE -- test-lock -- pnpm test" "$TEAMMATE"
expect "teammate: agent-run with --beat is refused, since agent-run rejects it" refused Bash true \
  "agent-run --agent $TEAMMATE --beat s1 -- x" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: agent-run with nothing after -- is refused" refused Bash true \
  "agent-run --agent $TEAMMATE -- " "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: test-lock with nothing after -- is refused" refused Bash true \
  "test-lock --agent $TEAMMATE -- " "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: agent-run with a digit redirection right after -- is refused" refused Bash true \
  "agent-run --agent $TEAMMATE -- 2>log" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: test-lock with 2>&1 right after -- is refused" refused Bash true \
  "test-lock --agent $TEAMMATE -- 2>&1" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: agent-run with a comment right after -- is refused" refused Bash true \
  "agent-run --agent $TEAMMATE -- #x" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: agent-run with {fd}>log right after -- is refused" refused Bash true \
  "agent-run --agent $TEAMMATE -- {fd}>log" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: agent-run with {x}>>log right after -- is refused" refused Bash true \
  "agent-run --agent $TEAMMATE -- {x}>>log" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: agent-run with {fd}>&- right after -- is refused" refused Bash true \
  "agent-run --agent $TEAMMATE -- {fd}>&-" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: test-lock with {fd}>log right after -- is refused" refused Bash true \
  "test-lock --agent $TEAMMATE -- {fd}>log" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: test-lock --beat with {fd}<in right after -- is refused" refused Bash true \
  "test-lock --agent $TEAMMATE --beat s1 -- {fd}<in" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: agent-run with a \$x first token is refused" refused Bash true \
  "agent-run --agent $TEAMMATE -- \$x" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: agent-run with a !x first token is refused" refused Bash true \
  "agent-run --agent $TEAMMATE -- !x" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: agent-run with a { first token is refused" refused Bash true \
  "agent-run --agent $TEAMMATE -- {" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: agent-run with a - first token is refused" refused Bash true \
  "agent-run --agent $TEAMMATE -- -x" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: a quoted command is allowed" allowed Bash true \
  "agent-run --agent $TEAMMATE -- \"my script\" a" "$TEAMMATE"
expect "teammate: a single-quoted command is allowed" allowed Bash true \
  "agent-run --agent $TEAMMATE -- 'my script' a" "$TEAMMATE"
expect "teammate: a ./path command is allowed" allowed Bash true \
  "agent-run --agent $TEAMMATE -- ./run.sh" "$TEAMMATE"
expect "teammate: a ~/path command is allowed" allowed Bash true \
  "agent-run --agent $TEAMMATE -- ~/bin/run" "$TEAMMATE"
expect "teammate: a command word may start with a digit" allowed Bash true \
  "agent-run --agent $TEAMMATE -- 2to3 x.py" "$TEAMMATE"
expect "teammate: a command that is only digits is allowed" allowed Bash true \
  "agent-run --agent $TEAMMATE -- 7" "$TEAMMATE"
expect "teammate: a digit-only command word with an argument is allowed" allowed Bash true \
  "test-lock --agent $TEAMMATE -- 7 arg" "$TEAMMATE"
expect "teammate: a digit-only command word before a tab is allowed" allowed Bash true \
  "$(printf 'agent-run --agent %s -- 7\targ' "$TEAMMATE")" "$TEAMMATE"
expect "teammate: a digit-only command word before a vertical tab is allowed" allowed Bash true \
  "$(printf 'agent-run --agent %s -- 7\vx' "$TEAMMATE")" "$TEAMMATE"
expect "teammate: a digit-only command word before a form feed is allowed" allowed Bash true \
  "$(printf 'agent-run --agent %s -- 7\fx' "$TEAMMATE")" "$TEAMMATE"
expect "teammate: a digit then < right after -- is refused" refused Bash true \
  "agent-run --agent $TEAMMATE -- 2<x" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: digits then > right after -- are refused" refused Bash true \
  "test-lock --agent $TEAMMATE -- 12>log" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: test-lock by double-quoted path with a space" allowed Bash true \
  "\"/tmp/work tree/bin/test-lock\" --agent $TEAMMATE -- pnpm test" "$TEAMMATE"
expect "teammate: test-lock by single-quoted path with a space" allowed Bash true \
  "'/tmp/work tree/bin/test-lock' --agent $TEAMMATE -- pnpm test" "$TEAMMATE"
expect "teammate: agent-run by double-quoted path with a space" allowed Bash true \
  "\"/tmp/work tree/bin/agent-run\" --agent $TEAMMATE -- x" "$TEAMMATE"
expect "teammate: agent-run by single-quoted path with a space" allowed Bash true \
  "'/tmp/work tree/bin/agent-run' --agent $TEAMMATE -- x" "$TEAMMATE"
expect "teammate: a quoted path with a tab" allowed Bash true \
  "$(printf '"/tmp/work\ttree/bin/agent-run" --agent %s -- x' "$TEAMMATE")" "$TEAMMATE"
expect "teammate: an unquoted path with a space is refused" refused Bash true \
  "/tmp/work tree/bin/agent-run --agent $TEAMMATE -- x" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: work chained before agent-run with ; is refused" refused Bash true \
  "id;/x/agent-run --agent $TEAMMATE -- echo hi" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: work chained before agent-run with && is refused" refused Bash true \
  "true&&/x/agent-run --agent $TEAMMATE -- echo hi" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: work piped into test-lock is refused" refused Bash true \
  "id|/x/test-lock --agent $TEAMMATE -- echo hi" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: work backgrounded before test-lock with & is refused" refused Bash true \
  "sleep\${IFS}999&/x/test-lock --agent $TEAMMATE -- echo hi" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: a brace-expansion command chained before agent-run is refused" refused Bash true \
  "{touch,/tmp/PRE};/x/agent-run --agent $TEAMMATE -- x" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: a redirection in the unquoted recorder path is refused" refused Bash true \
  "x>y/agent-run --agent $TEAMMATE -- x" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: a quoted path holding a semicolon is allowed" allowed Bash true \
  "\"/x;y/agent-run\" --agent $TEAMMATE -- x" "$TEAMMATE"
expect "teammate: an unquoted \$HOME recorder path is refused" refused Bash true \
  '$HOME/bin/agent-run --agent '"$TEAMMATE"' -- x' "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: a \${x:+...} recorder path that swallows the form is refused" refused Bash true \
  "\${x:+/x/agent-run --agent $TEAMMATE -- y};touch M" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: a backtick substitution in the recorder path is refused" refused Bash true \
  '`id`/x/agent-run --agent '"$TEAMMATE"' -- y' "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: a command substitution inside a double-quoted recorder path is refused" refused Bash true \
  "\"\$(false /agent-run\" --agent $TEAMMATE -- \")\";touch M" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: \${IFS} splitting that makes another program the command is refused" refused Bash true \
  "/usr/bin/touch\${IFS}M\${IFS}/x/agent-run --agent $TEAMMATE -- y" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: a \${x:-...\${IFS}} recorder path is refused" refused Bash true \
  "\${x:-/usr/bin/touch\${IFS}M\${IFS}}/x/agent-run --agent $TEAMMATE -- y" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: a command substitution as the --beat value is refused" refused Bash true \
  "test-lock --agent $TEAMMATE --beat \$(id) -- x" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: a double-quoted variable as the --beat value is refused" refused Bash true \
  "test-lock --agent $TEAMMATE --beat \"\$x\" -- x" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: a double-quoted --beat value is allowed" allowed Bash true \
  "test-lock --agent $TEAMMATE --beat \"s1\" -- x" "$TEAMMATE"
expect "teammate: an assignment-word recorder path is refused" refused Bash true \
  "PATH=.:/agent-run --agent $TEAMMATE -- y" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: a += assignment-word recorder path is refused" refused Bash true \
  "X+=/agent-run --agent $TEAMMATE -- y" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: an assignment-word test-lock path is refused" refused Bash true \
  "PATH=.:/test-lock --agent $TEAMMATE --beat s -- y" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: a double-quoted recorder path holding = is allowed" allowed Bash true \
  "\"X=/agent-run\" --agent $TEAMMATE -- y" "$TEAMMATE"
expect "teammate: a single-quoted recorder path holding = is allowed" allowed Bash true \
  "'PATH=.:/agent-run' --agent $TEAMMATE -- y" "$TEAMMATE"
expect "teammate: an unquoted recorder path with = after a non-name prefix is refused" refused Bash true \
  "./a=b/agent-run --agent $TEAMMATE -- y" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: a cd dir holding = is refused" refused Bash true \
  "cd /tmp/a=b && test-lock --agent $TEAMMATE --beat s=1 -- y" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: a --beat value may hold =" allowed Bash true \
  "test-lock --agent $TEAMMATE --beat s=1 -- y" "$TEAMMATE"
expect "teammate: a cd inside the recorded command is allowed" allowed Bash true \
  "test-lock --agent $TEAMMATE -- bash -c 'cd dir && pnpm test'" "$TEAMMATE"
expect "teammate: a ~/bin recorder path is allowed" allowed Bash true \
  "~/bin/agent-run --agent $TEAMMATE -- x" "$TEAMMATE"
expect "teammate: a double-quoted cd dir with a space is refused" refused Bash true \
  "cd \"/tmp/my dir\" && /x/agent-run --agent $TEAMMATE -- x" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: a single-quoted cd dir with a space is refused" refused Bash true \
  "cd '/tmp/a b' && /x/agent-run --agent $TEAMMATE -- x" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: a plain cd dir is refused" refused Bash true \
  "cd /tmp && /x/agent-run --agent $TEAMMATE -- x" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: a backslash-escaped quote in a quoted recorder path is refused" refused Bash true \
  "\"/x\\\"y/agent-run\" --agent $TEAMMATE -- z" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: a quoted path with a space still needs the separator after the quote" refused Bash true \
  "\"/tmp/work tree/bin/agent-run\"--agent $TEAMMATE -- x" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: tabs between the parts of the form" allowed Bash true \
  "$(printf 'agent-run\t--agent\t%s\t--\tx' "$TEAMMATE")" "$TEAMMATE"
expect "teammate: a newline after -- is refused" refused Bash true \
  "$(printf 'agent-run --agent %s -- \nsleep 300' "$TEAMMATE")" "$TEAMMATE" "$TEAMMATE_NEWLINE_REFUSAL"
expect "teammate: a newline between --agent and the id is refused" refused Bash true \
  "$(printf 'agent-run --agent\n%s -- x' "$TEAMMATE")" "$TEAMMATE" "$TEAMMATE_NEWLINE_REFUSAL"
expect "teammate: a newline after the --beat value is refused" refused Bash true \
  "$(printf 'test-lock --agent %s --beat s1\n-- pnpm test' "$TEAMMATE")" "$TEAMMATE" "$TEAMMATE_NEWLINE_REFUSAL"
expect "teammate: a newline after the command is refused" refused Bash true \
  "$(printf 'agent-run --agent %s -- x\nsleep 300' "$TEAMMATE")" "$TEAMMATE" "$TEAMMATE_NEWLINE_REFUSAL"
expect "teammate: a carriage return in the command is refused" refused Bash true \
  "$(printf 'agent-run --agent %s -- x\rsleep 300' "$TEAMMATE")" "$TEAMMATE" "$TEAMMATE_NEWLINE_REFUSAL"
expect "teammate: agent-run with a ; right after -- is refused" refused Bash true \
  "agent-run --agent $TEAMMATE -- ; sleep 300" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: agent-run with a redirection right after -- is refused" refused Bash true \
  "agent-run --agent $TEAMMATE -- >log 2>&1" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: test-lock with && right after -- is refused" refused Bash true \
  "test-lock --agent $TEAMMATE -- && pnpm test" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: test-lock with an empty --beat value is refused" refused Bash true \
  "test-lock --agent $TEAMMATE --beat '' -- pnpm test" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: test-lock with a quoted --beat value" allowed Bash true \
  "test-lock --agent $TEAMMATE --beat 's1' -- pnpm test" "$TEAMMATE"
expect "teammate: a background test-lock with its own id" allowed Bash true \
  "test-lock --agent $TEAMMATE -- pnpm test" "$TEAMMATE"
expect "teammate: the id in double quotes" allowed Bash true \
  "test-lock --agent \"$TEAMMATE\" -- pnpm test" "$TEAMMATE"
expect "teammate: the id in single quotes" allowed Bash true \
  "test-lock --agent '$TEAMMATE' -- pnpm test" "$TEAMMATE"
expect "teammate: test-lock after cd to the worktree is refused" refused Bash true \
  "cd /abs/worktree && test-lock --agent $TEAMMATE -- pnpm test" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: test-lock by absolute path" allowed Bash true \
  "/x/bin/test-lock --agent $TEAMMATE -- pnpm test" "$TEAMMATE"
expect "teammate: test-lock by double-quoted full path" allowed Bash true \
  "\"/x/bin/test-lock\" --agent $TEAMMATE -- sh -c \"sleep 40; exit 3\"" "$TEAMMATE"
expect "teammate: test-lock by single-quoted full path" allowed Bash true \
  "'/x/bin/test-lock' --agent $TEAMMATE -- pnpm test" "$TEAMMATE"
expect "teammate: test-lock by bare full path" allowed Bash true \
  "/x/bin/test-lock --agent $TEAMMATE -- pnpm test" "$TEAMMATE"
expect "teammate: a quoted full path after cd is refused" refused Bash true \
  "cd /abs/worktree && \"/x/bin/test-lock\" --agent $TEAMMATE -- pnpm test" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: a mismatched quote around the path is not the form" refused Bash true \
  "\"/x/bin/test-lock' --agent $TEAMMATE -- pnpm test" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: a quoted path ending in test-locker is not the form" refused Bash true \
  "\"/x/bin/test-locker\" --agent $TEAMMATE -- pnpm test" "$TEAMMATE" "$TEAMMATE_BASH_REFUSAL"
expect "teammate: with --beat" allowed Bash true \
  "test-lock --agent $TEAMMATE --beat s1 -- pnpm test" "$TEAMMATE"
expect "teammate: a foreground pnpm test" allowed Bash false 'pnpm test' "$TEAMMATE"

# --- A foreground test-lock without --agent ---
expect "teammate: a foreground test-lock without --agent" refused Bash false \
  'test-lock -- pnpm test' "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
expect "teammate: a foreground test-lock with its own id" allowed Bash false \
  "test-lock --agent $TEAMMATE -- pnpm test" "$TEAMMATE"
expect "teammate: a foreground test-lock by path without --agent" refused Bash false \
  '/x/bin/test-lock -- pnpm test' "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
expect "teammate: a second test-lock without --agent after one with it" refused Bash false \
  "test-lock --agent $TEAMMATE -- x; test-lock -- y" "$TEAMMATE" "$TEAMMATE_OWN_PREFIX_REFUSAL"
expect "teammate: --agentx is not --agent" refused Bash false \
  'test-lock --agentx -- y' "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
expect "teammate: a foreground test-lock naming another agent" refused Bash false \
  "test-lock --agent $OTHER -- pnpm test" "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
expect "teammate: a foreground test-lock naming an id that extends its own" refused Bash false \
  "test-lock --agent ${TEAMMATE}x -- pnpm test" "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
expect "teammate: a foreground test-lock with an empty id" refused Bash false \
  'test-lock --agent  -- pnpm test' "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
expect "malformed agent id: a foreground test-lock with an empty id" refused Bash false \
  'test-lock --agent  -- pnpm test' "../x" "$MALFORMED_FOREGROUND_REFUSAL"
expect "teammate: a foreground own-prefix call whose command holds a later test-lock word and --" refused Bash false \
  "test-lock --agent $TEAMMATE -- node --test hooks/test-lock.test.ts --test-reporter=dot" "$TEAMMATE" \
  "$TEAMMATE_OWN_PREFIX_REFUSAL"
expect "teammate: the same call in the background is the way out" allowed Bash true \
  "test-lock --agent $TEAMMATE -- node --test hooks/test-lock.test.ts --test-reporter=dot" "$TEAMMATE"
expect "teammate: a foreground test-lock after && without --agent" refused Bash false \
  'cd /x && test-lock -- pnpm test' "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
expect "teammate: a foreground quoted-path test-lock with its own id" allowed Bash false \
  "\"/tmp/work tree/bin/test-lock\" --agent $TEAMMATE -- pnpm test" "$TEAMMATE"
expect "teammate: a foreground quoted-path test-lock without --agent" refused Bash false \
  "'/tmp/work tree/bin/test-lock' -- pnpm test" "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
expect "teammate: git add of bin/test-lock passes" allowed Bash false \
  'git add bin/test-lock' "$TEAMMATE"
expect "teammate: grep for test-lock passes" allowed Bash false \
  'grep test-lock hooks/x.sh' "$TEAMMATE"
expect "teammate: test-lock inside a quoted argument passes" allowed Bash false \
  'review-ledger finding add --summary "test-lock runs foreground"' "$TEAMMATE"
expect "teammate: a mention of the call's own syntax is refused even when nothing runs it" refused Bash false \
  'echo "run test-lock -- pnpm test"' "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
# The recorder written after each prefix a shell accepts before a command word.
for prefix in '' 'time ' 'CI=1 ' 'env ' 'command ' 'exec ' 'nice ' 'nohup ' 'timeout 600 ' 'xargs ' \
  '! ' '{ ' 'if ' 'then ' 'while ' 'until ' 'do ' '(' '`' '$HOME/bin/' "bash -c '" 'cd /x && '; do
  expect "teammate: a foreground test-lock after '$prefix' without --agent" refused Bash false \
    "${prefix}test-lock -- pnpm test" "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
  expect "teammate: a foreground test-lock after '$prefix' naming another agent" refused Bash false \
    "${prefix}test-lock --agent $OTHER -- pnpm test" "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
  expect "teammate: a foreground test-lock after '$prefix' with its own id" allowed Bash false \
    "${prefix}test-lock --agent $TEAMMATE -- pnpm test" "$TEAMMATE"
done
for before in ';' '&' '|' '!' '=' '{' '}' ')' '"' '\' $'\n' $'\r'; do
  label=$(printf '%s' "$before" | od -An -c | tr -d ' ')
  expect "teammate: a foreground test-lock right after $label without --agent" refused Bash false \
    "x${before}test-lock -- pnpm test" "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
  expect "teammate: a foreground test-lock right after $label naming another agent" refused Bash false \
    "x${before}test-lock --agent $OTHER -- pnpm test" "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
  expect "teammate: a foreground test-lock right after $label with its own id" allowed Bash false \
    "x${before}test-lock --agent $TEAMMATE -- pnpm test" "$TEAMMATE"
done
# Spellings of the call itself: a later line, a continuation, a quoted or escaped `--`.
expect "teammate: a foreground test-lock on a later line with its own id after one without" refused Bash false \
  $'test-lock --agent '"$TEAMMATE"$' -- x\ntest-lock -- y' "$TEAMMATE" "$TEAMMATE_OWN_PREFIX_REFUSAL"
expect "teammate: two foreground test-lock calls on two lines with their own id" allowed Bash false \
  $'test-lock --agent '"$TEAMMATE"$' -- x\ntest-lock --agent '"$TEAMMATE"' -- y' "$TEAMMATE"
expect "teammate: a foreground test-lock after && and a newline" refused Bash false \
  $'cd d &&\ntest-lock -- x' "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
expect "teammate: a foreground test-lock with a continuation before --" refused Bash false \
  $'test-lock \\\n-- x' "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
expect "teammate: a foreground test-lock with a newline before --" refused Bash false \
  $'test-lock\n-- x' "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
expect "teammate: a foreground test-lock with a double-quoted --" refused Bash false \
  'test-lock "--" x' "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
expect "teammate: a foreground test-lock with a single-quoted --" refused Bash false \
  "test-lock '--' x" "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
expect "teammate: a foreground test-lock with a backslash before --" refused Bash false \
  'test-lock \-- x' "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
expect "teammate: a foreground test-lock with a quoted --beat" refused Bash false \
  'test-lock "--beat" s -- x' "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
expect "teammate: a foreground quoted-id test-lock whose --agent is quoted is not the form" refused Bash false \
  "test-lock '--agent' $TEAMMATE -- x" "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
expect "teammate: a foreground test-lock after a command substitution without --agent" refused Bash false \
  '$(:)test-lock -- x' "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
expect "teammate: a foreground test-lock after a variable without --agent" refused Bash false \
  '${E}test-lock -- x' "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
expect "teammate: a foreground test-lock after a backslash without --agent" refused Bash false \
  '\test-lock -- x' "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
for redirect in '2>&1' '>log' '<f' '&>log' '2>/dev/null' '>>"a b"' '>&-' "2>'x y'" \
  '>a\ b' '>a"b c"' ">'x'y" '>x\;y' "2>~/'a b'" ">\$'a b'" '>$(mktemp)' '>&log' '>& 2' '<<<x' \
  '&>>log' '{fd}>log' '>"a\"b"' ">\$'a\\'b'" '>$((1 + 2))' '>${V/ /_}' '<<- E'; do
  expect "teammate: a foreground test-lock with $redirect before -- without --agent" refused Bash false \
    "test-lock $redirect -- pnpm test" "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
  expect "teammate: a foreground test-lock with $redirect before --agent naming another agent" refused Bash false \
    "test-lock $redirect --agent $OTHER -- pnpm test" "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
  expect "teammate: a foreground test-lock with $redirect before --agent and its own id is an over-match" refused Bash false \
    "test-lock $redirect --agent $TEAMMATE -- pnpm test" "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
  expect "teammate: a foreground test-lock with its own id and $redirect after the recorded command" allowed Bash false \
    "test-lock --agent $TEAMMATE -- pnpm test $redirect" "$TEAMMATE"
done
expect "teammate: a foreground test-lock with a redirection attached to the word" refused Bash false \
  'test-lock<f -- pnpm test' "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
expect "teammate: a foreground test-lock with an output redirection attached to the word" refused Bash false \
  'test-lock>log -- pnpm test' "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
expect "teammate: a foreground test-lock with two redirections before its own id is an over-match" refused Bash false \
  "test-lock 2>&1 <in --agent $TEAMMATE -- pnpm test" "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
expect "teammate: a redirection with a continuation inside its target, refused bare" refused Bash false \
  $'test-lock >a\\\nb -- pnpm test' "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
expect "teammate: a redirection with a continuation inside its target, naming another agent" refused Bash false \
  $'test-lock >a\\\nb --agent '"$OTHER"' -- pnpm test' "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
expect "teammate: a redirection with a continuation inside its target, with its own id is an over-match" refused Bash false \
  $'test-lock >a\\\nb --agent '"$TEAMMATE"' -- pnpm test' "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
# An own call passes whatever its recorded command holds.
for recorded in 'node --test src/foo.test.ts' 'pnpm test -- --run' 'pnpm vitest run --reporter=dot' \
  "bash -c 'cd /x && node --test a.test.ts'"; do
  expect "teammate: an own-id call recording: $recorded" allowed Bash false \
    "test-lock --agent $TEAMMATE -- $recorded" "$TEAMMATE"
done
expect "teammate: an own-id call with a continuation after a space before --" allowed Bash false \
  "test-lock --agent $TEAMMATE "$'\\\n'"-- node --test x" "$TEAMMATE"
expect "teammate: an own-id call with a space after the continuation before --" allowed Bash false \
  "test-lock --agent $TEAMMATE"$'\\\n'" -- node --test x" "$TEAMMATE"
expect "teammate: an own-id call with a continuation between the word and --agent and spaces" allowed Bash false \
  "test-lock "$'\\\n'"--agent $TEAMMATE -- node --test x" "$TEAMMATE"
# A continuation alone joins the words beside it, so the call is not the own-call prefix.
for glued in "test-lock --agent $TEAMMATE"$'\\\n'"-- -- x" \
  "test-lock --agent \"$TEAMMATE\""$'\\\n'"-- -- x" \
  "test-lock --agent '$TEAMMATE'"$'\\\n'"-- -- x" \
  "test-lock --agent $TEAMMATE"$'\\\n\\\n'"-- -- x" \
  "test-lock"$'\\\n'"--agent $TEAMMATE -- node --test x"; do
  expect "teammate: a continuation-only separator is refused: ${glued//$'\n'/<nl>}" refused Bash false \
    "$glued" "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
done
expect "teammate: an own-id call with --beat after --agent is an over-match" refused Bash false \
  "test-lock --agent $TEAMMATE --beat s -- node --test x" "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
# A --beat value cannot end a command, a quote or a substitution and so hide a real call.
for hiding in "test-lock --agent $TEAMMATE --beat x;test-lock -- y" \
  "test-lock --agent $TEAMMATE --beat x|test-lock -- y" \
  "test-lock --agent $TEAMMATE --beat x&test-lock -- y" \
  "test-lock --agent $TEAMMATE --beat (x);test-lock -- y" \
  "echo \"test-lock --agent $TEAMMATE --beat \";test-lock -- y" \
  "test-lock >\"x test-lock --agent $TEAMMATE --beat a\" -- y" \
  "cat <<<\"test-lock --agent $TEAMMATE --beat \";test-lock -- y" \
  "test-lock --agent $TEAMMATE --beat \$(test-lock\${IFS}--\${IFS}y)" \
  "test-lock --agent $TEAMMATE --beat \`test-lock -- y\`"; do
  expect "teammate: a --beat value hiding a call is refused: $hiding" refused Bash false \
    "$hiding" "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
done
expect "teammate: two own-id calls recording options" allowed Bash false \
  "test-lock --agent $TEAMMATE -- node --test a"$'\n'"test-lock --agent $TEAMMATE -- node --test b" "$TEAMMATE"
expect "teammate: an own-id call followed by an unrecorded one" refused Bash false \
  "test-lock --agent $TEAMMATE -- node --test a && test-lock -- y" "$TEAMMATE" "$TEAMMATE_OWN_PREFIX_REFUSAL"
expect "teammate: an own-id call followed by one naming another agent" refused Bash false \
  "test-lock --agent $TEAMMATE -- x && test-lock --agent $OTHER -- node --test y" "$TEAMMATE" "$TEAMMATE_OWN_PREFIX_REFUSAL"
expect "teammate: an own call written inside a redirection target does not cover the real call" refused Bash false \
  "test-lock >\"x test-lock --agent $TEAMMATE -- \" -- y" "$TEAMMATE" "$TEAMMATE_OWN_PREFIX_REFUSAL"
expect "teammate: an own call written inside a quoted word does not cover the real call" refused Bash false \
  "test-lock '--agent $TEAMMATE --' -- y" "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
expect "teammate: a function forwarding to test-lock, defined in the command, is refused" refused Bash false \
  'f(){ test-lock "$@";}; f -- x' "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
expect "teammate: own-id text inside a quoted target does not stand for --agent" refused Bash false \
  "test-lock >\"a --agent $TEAMMATE b\" -- pnpm test" "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
expect "teammate: own-id text inside a single-quoted target does not stand for --agent" refused Bash false \
  "test-lock >'--agent $TEAMMATE' -- pnpm test" "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
expect "teammate: a foreground test-lock with its own id double-quoted" allowed Bash false \
  "test-lock --agent \"$TEAMMATE\" -- pnpm test" "$TEAMMATE"
expect "teammate: a foreground test-lock with its own id single-quoted" allowed Bash false \
  "test-lock --agent '$TEAMMATE' -- pnpm test" "$TEAMMATE"
expect "teammate: --agent with its own id glued to a word is not the flag" refused Bash false \
  "test-lock x--agent $TEAMMATE -- pnpm test" "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
expect "teammate: its own --agent before the word does not cover a later call" refused Bash false \
  "echo --agent $TEAMMATE; test-lock -- pnpm test" "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
# Over-matches: the word with a `--` anywhere after it, though nothing here is a call.
for mention in 'grep -rn test-lock --include=*.sh .' 'rg test-lock --hidden' \
  'grep test-lock f && pnpm test -- x' 'ls test-lock >out--1.txt' \
  'git commit -m "mention test-lock -- x"' 'git add bin/test-lock && git commit --amend'; do
  expect "teammate: a mention is refused: $mention" refused Bash false \
    "$mention" "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
done
expect "teammate: --agent with its own id split across lines is refused" refused Bash false \
  "test-lock --agent"$'\n'"$TEAMMATE -- x" "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
expect "teammate: --beat before --agent is refused" refused Bash false \
  "test-lock --beat s --agent $TEAMMATE -- x" "$TEAMMATE" "$TEAMMATE_FOREGROUND_REFUSAL"
expect "teammate: a word ending in test-lock after a dot passes" allowed Bash false \
  'foo.test-lock -- x' "$TEAMMATE"
expect "teammate: a word ending in test-lock after a dash passes" allowed Bash false \
  'my-test-lock -- x' "$TEAMMATE"
expect "teammate: a path to test-lock with nothing after it passes" allowed Bash false \
  'ls bin/test-lock' "$TEAMMATE"
expect "teammate: a word that only contains test-lock passes" allowed Bash false \
  'ls my-test-lock-notes' "$TEAMMATE"
expect "unknown agent: a foreground test-lock without --agent" refused Bash false \
  'test-lock -- pnpm test' "$UNKNOWN" "$UNKNOWN_FOREGROUND_REFUSAL"
expect "unknown agent: a foreground test-lock with its own id" allowed Bash false \
  "test-lock --agent $UNKNOWN -- pnpm test" "$UNKNOWN"
expect "malformed agent id: a foreground test-lock is refused even with --agent" refused Bash false \
  'test-lock --agent ../x -- pnpm test' "../x" "$MALFORMED_FOREGROUND_REFUSAL"
expect "main agent: a foreground test-lock without --agent" allowed Bash false 'test-lock -- pnpm test' ""
expect "sub-agent: a foreground test-lock without --agent" allowed Bash false 'test-lock -- pnpm test' "$SUBAGENT"
# An accepted gap: the guard checks the form it told the teammate to use, not the whole command, so
# work chained after the test-lock call passes and runs outside test-lock.
expect "teammate: work chained after the test-lock call passes (accepted gap)" allowed Bash true \
  "test-lock --agent $TEAMMATE -- x && y" "$TEAMMATE"

# --- Agents that can't be identified get the safeguards ---
expect "unknown agent: a background plain command" refused Bash true 'pnpm test' "$UNKNOWN" "$UNKNOWN_BASH_REFUSAL"
expect "unknown agent: a background test-lock with its own id" allowed Bash true \
  "test-lock --agent $UNKNOWN -- pnpm test" "$UNKNOWN"
expect "malformed agent id: a background command" refused Bash true \
  'test-lock --agent ../x -- pnpm test' "../x" "$MALFORMED_REFUSAL"

# --- Everyone else is untouched ---
expect "main agent: a background command" allowed Bash true 'pnpm test' ""
expect "main agent: Monitor" allowed Monitor false 'tail -f /tmp/x' ""
expect "sub-agent: a background command" allowed Bash true 'pnpm test' "$SUBAGENT"
expect "sub-agent: Monitor" allowed Monitor false 'tail -f /tmp/x' "$SUBAGENT"

# --- The shipped config registers the hook ---
registered=$(jq -r '[.hooks.PreToolUse[]
  | select(any(.hooks[]; .command | endswith("/hooks/background-guard.sh"))) | .matcher] | sort | join(",")' "$HOOKS_JSON")
if [[ "$registered" == "Bash,Monitor" ]]; then
  echo "PASS: hooks.json registers background-guard.sh under the Bash and Monitor matchers"
  PASS=$((PASS + 1))
else
  echo "FAIL: hooks.json registers background-guard.sh under '$registered', want 'Bash,Monitor'"
  FAIL=$((FAIL + 1))
fi

echo
echo "=== Results: $PASS passed, $FAIL failed ==="
[[ "$FAIL" -eq 0 ]]
