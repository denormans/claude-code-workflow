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
TEAMMATE_MONITOR_REFUSAL=$(refusal_text "$MONITOR_HEADER" "$(form_for "$TEAMMATE")")
UNKNOWN_BASH_REFUSAL=$(refusal_text "$BASH_HEADER" "$(form_for "$UNKNOWN")")
MALFORMED_REFUSAL=$(refusal_text "$BASH_HEADER" \
  "Your agent id is malformed, so no background command can report back to you. Run it in the foreground, or report this to your team lead.")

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
