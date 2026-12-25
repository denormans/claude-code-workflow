#!/bin/bash
# Test script for run-title.sh (FLOW-506)
# Drives the hook with PreToolUse payloads, each under a HOME of its own.

set -euo pipefail

HOOK_DIR="$(cd "$(dirname "$0")" && pwd)"
HOOK_SCRIPT="$HOOK_DIR/run-title.sh"
PASS=0
FAIL=0

TMP_ROOT="$(mktemp -d)"
trap 'rm -rf "$TMP_ROOT"' EXIT

# $1 = label, $2 = hook script, $3 = payload. Leaves the run's HOME in $CASE_HOME and checks that
# the hook exited 0 and printed nothing.
run_hook() {
  local label="$1" script="$2" payload="$3" status=0
  CASE_HOME="$(mktemp -d "$TMP_ROOT/home.XXXXXX")"
  printf '%s' "$payload" |
    HOME="$CASE_HOME" bash "$script" >"$TMP_ROOT/out" 2>"$TMP_ROOT/err" || status=$?

  if [[ "$status" == 0 && ! -s "$TMP_ROOT/out" && ! -s "$TMP_ROOT/err" ]]; then
    pass "$label: exits 0 and prints nothing"
  else
    fail "$label: exit $status, stdout $(cat "$TMP_ROOT/out"), stderr $(cat "$TMP_ROOT/err")"
  fi
}

stores() {
  find "$CASE_HOME" -name run-titles.jsonl
}

pass() {
  echo "PASS: $1"
  PASS=$((PASS + 1))
}

fail() {
  echo "FAIL: $1"
  FAIL=$((FAIL + 1))
}

run_hook "a test-lock call" "$HOOK_SCRIPT" \
  '{"session_id":"s1","tool_input":{"command":"test-lock -- pnpm test","description":"Running the item tests"}}'
printf '%s\n' '{"agentId":null,"command":"test-lock -- pnpm test","description":"Running the item tests"}' \
  >"$TMP_ROOT/expected"
store="$(stores)"
if [[ -n "$store" ]] && cmp -s "$store" "$TMP_ROOT/expected"; then
  pass "a test-lock call leaves its title in the store"
else
  fail "a test-lock call leaves its title in the store"
fi

run_hook "a call naming neither script" "$HOOK_SCRIPT" \
  '{"session_id":"s1","tool_input":{"command":"pnpm test","description":"Running the item tests"}}'
if [[ -z "$(stores)" ]]; then
  pass "a call naming neither script leaves no store file"
else
  fail "a call naming neither script leaves no store file"
fi

run_hook "malformed JSON naming test-lock" "$HOOK_SCRIPT" '{"tool_input":{"command":"test-lock'

mkdir -p "$TMP_ROOT/bare/hooks"
cp "$HOOK_SCRIPT" "$TMP_ROOT/bare/hooks/run-title.sh"
run_hook "a hook with no mailbox beside it" "$TMP_ROOT/bare/hooks/run-title.sh" \
  '{"session_id":"s1","tool_input":{"command":"agent-run -- pnpm build","description":"Building"}}'

echo "$PASS passed, $FAIL failed"
[[ "$FAIL" == 0 ]]
