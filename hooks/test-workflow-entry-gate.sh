#!/bin/bash
# Test script for workflow-entry-gate.sh
# Drives the real hook (and through it the real workflow-state CLI) against throwaway git repos.
# The session id is unique per run, so no workflow entry or bypass exists for it and the CLI
# check reports "no workflow" — the state the gate blocks on.

set -euo pipefail

HOOK_SCRIPT="$(cd "$(dirname "$0")" && pwd)/workflow-entry-gate.sh"
SESSION_ID="flow396-test-$$-${RANDOM}"
FIXTURES="$(mktemp -d)"
trap 'rm -rf "$FIXTURES"' EXIT
PASS=0
FAIL=0

PLUGIN_ROOT="$(cd "$(dirname "$HOOK_SCRIPT")/.." && pwd)"

test_case() {
  local description="$1"
  local file_path="$2"
  local expected_exit="$3"  # 0 = allow, 2 = block
  local expected_stderr_file="${4:-}"  # file holding the exact stderr; empty = stderr must be empty
  local agent_id="${5:-}"              # empty = the main agent
  local hook="${6:-$HOOK_SCRIPT}"

  local input
  input=$(jq -n --arg sid "$SESSION_ID" --arg fp "$file_path" --arg agent "$agent_id" \
    --arg transcript "$FIXTURES/$SESSION_ID.jsonl" \
    '{"session_id": $sid, "transcript_path": $transcript, "tool_input": {"file_path": $fp}}
     + (if $agent == "" then {} else {"agent_id": $agent} end)')

  local actual_exit=0
  echo "$input" | bash "$hook" >"$FIXTURES/stdout" 2>"$FIXTURES/stderr" || actual_exit=$?

  local stderr_ok=0
  if [[ -z "$expected_stderr_file" ]]; then
    [[ ! -s "$FIXTURES/stderr" ]] && stderr_ok=1
  else
    cmp -s "$expected_stderr_file" "$FIXTURES/stderr" && stderr_ok=1
  fi

  if [[ "$actual_exit" -ne "$expected_exit" || -s "$FIXTURES/stdout" || "$stderr_ok" -ne 1 ]]; then
    echo "FAIL: $description (expected exit $expected_exit, got $actual_exit)"
    echo "  stdout (expected empty):"
    cat "$FIXTURES/stdout"
    echo "  stderr diff (expected vs actual):"
    diff "${expected_stderr_file:-/dev/null}" "$FIXTURES/stderr" || true
    FAIL=$((FAIL + 1))
    return
  fi

  echo "PASS: $description"
  PASS=$((PASS + 1))
}

write_blocked_message() {
  cat > "$FIXTURES/expected" <<MSG
WORKFLOW ENTRY REQUIRED

You're about to edit: $1
No workflow has been entered in this session.

Enter the matching workflow first — it records the entry marker automatically:
- Quick Change (workflow:quick-change) for small, well-understood changes
- Systematic Debugging (workflow:systematic-debugging) for bugs
- JTBD (workflow:jtbd) for substantial new work

If the user has explicitly authorized working outside the workflow, record a logged exception:
  ${PLUGIN_ROOT}/bin/workflow-state bypass --reason "<why>" --session "$SESSION_ID"
MSG
}

write_agent_blocked_message() {
  cat > "$FIXTURES/expected-agent" <<MSG
WORKFLOW ENTRY REQUIRED

You're about to edit: $1
You share your team lead's session, and you have no workflow entry of your own.

Record yours, with the ticket your team lead gave you:
  workflow-state record-entry --phase implementation --key "<TICKET-ID>" --agent "$2"
MSG
}

LOCAL_REPO="$FIXTURES/local-only"
REMOTE_REPO="$FIXTURES/with-remote"
NOT_A_REPO="$FIXTURES/not-a-repo"
git init -q "$LOCAL_REPO"
git init -q "$REMOTE_REPO"
git -C "$REMOTE_REPO" remote add origin https://example.invalid/repo.git
mkdir -p "$NOT_A_REPO"

echo "=== Workflow Entry Gate Tests ==="
echo

test_case "repo with no remote allows the edit without a workflow" \
  "$LOCAL_REPO/notes.md" \
  0

test_case "Write into a new subdirectory of a repo with no remote allows" \
  "$LOCAL_REPO/new/dir/notes.md" \
  0

write_blocked_message "$REMOTE_REPO/src.ts"
test_case "repo with a remote and no workflow blocks" \
  "$REMOTE_REPO/src.ts" \
  2 \
  "$FIXTURES/expected"

test_case "file outside any git repo allows" \
  "$NOT_A_REPO/scratch.md" \
  0

# --- Agents that share the session (FLOW-484) ---
# These cases write markers, so they use a home of their own.
export HOME="$FIXTURES/home"
TEAMMATE="aimpl-0123456789abcdef"
OTHER_TEAMMATE="aother-0123456789abcdef"
SUBAGENT="a0123456789abcdef"
UNKNOWN="amystery-0123456789abcdef"
META_DIR="$FIXTURES/$SESSION_ID/subagents"
mkdir -p "$HOME" "$META_DIR"
jq -n '{taskKind: "in_process_teammate", name: "impl", agentType: "impl",
  spawnedAgentType: "workflow:implementer"}' > "$META_DIR/agent-$TEAMMATE.meta.json"
jq -n '{taskKind: "in_process_teammate", name: "other", agentType: "other",
  spawnedAgentType: "workflow:implementer"}' > "$META_DIR/agent-$OTHER_TEAMMATE.meta.json"
jq -n '{agentType: "general-purpose"}' > "$META_DIR/agent-$SUBAGENT.meta.json"

test_case "sub-agent with no session workflow gets the session's message" \
  "$REMOTE_REPO/src.ts" 2 "$FIXTURES/expected" "$SUBAGENT"

"$PLUGIN_ROOT/bin/workflow-state" record-entry --phase prd --key LEAD-1 --session "$SESSION_ID" >/dev/null 2>&1

test_case "main agent is allowed by the session's marker" "$REMOTE_REPO/src.ts" 0
test_case "sub-agent is allowed by the session's marker" "$REMOTE_REPO/src.ts" 0 "" "$SUBAGENT"

write_agent_blocked_message "$REMOTE_REPO/src.ts" "$TEAMMATE"
test_case "teammate is not allowed by the session's marker" \
  "$REMOTE_REPO/src.ts" 2 "$FIXTURES/expected-agent" "$TEAMMATE"

"$PLUGIN_ROOT/bin/workflow-state" record-entry --phase implementation --key TEAM-1 \
  --session "$SESSION_ID" --agent "$TEAMMATE" >/dev/null 2>&1
test_case "teammate is allowed by its own marker" "$REMOTE_REPO/src.ts" 0 "" "$TEAMMATE"

write_agent_blocked_message "$REMOTE_REPO/src.ts" "$OTHER_TEAMMATE"
test_case "teammate is not allowed by another teammate's marker" \
  "$REMOTE_REPO/src.ts" 2 "$FIXTURES/expected-agent" "$OTHER_TEAMMATE"

write_agent_blocked_message "$REMOTE_REPO/src.ts" "$UNKNOWN"
test_case "unidentified agent is not allowed by the session's marker" \
  "$REMOTE_REPO/src.ts" 2 "$FIXTURES/expected-agent" "$UNKNOWN"

echo "WORKFLOW ENTRY REQUIRED: this agent's id is malformed, so it can't record a workflow entry. Report this to your team lead." \
  > "$FIXTURES/expected-malformed"
test_case "malformed agent id blocks" \
  "$REMOTE_REPO/src.ts" 2 "$FIXTURES/expected-malformed" "../x"

# A copy of the hook with no lib/ beside it.
NO_LIB="$FIXTURES/no-lib"
mkdir -p "$NO_LIB/hooks"
cp "$HOOK_SCRIPT" "$NO_LIB/hooks/workflow-entry-gate.sh"
ln -s "$PLUGIN_ROOT/bin" "$NO_LIB/bin"
ln -s "$PLUGIN_ROOT/tools" "$NO_LIB/tools"
write_agent_blocked_message "$REMOTE_REPO/src.ts" "$SUBAGENT"
test_case "without the helper, an agent is not allowed by the session's marker" \
  "$REMOTE_REPO/src.ts" 2 "$FIXTURES/expected-agent" "$SUBAGENT" "$NO_LIB/hooks/workflow-entry-gate.sh"
test_case "without the helper, the main agent is still allowed by the session's marker" \
  "$REMOTE_REPO/src.ts" 0 "" "" "$NO_LIB/hooks/workflow-entry-gate.sh"

echo
echo "Results: $PASS passed, $FAIL failed"
[[ "$FAIL" -eq 0 ]]
