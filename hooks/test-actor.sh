#!/bin/bash
# Test script for lib/actor.sh (FLOW-484)
# Builds Claude Code's metadata files and a team config in a throwaway directory, then checks what
# identify_actor works out for each payload.

set -euo pipefail

# shellcheck source=lib/actor.sh
source "$(cd "$(dirname "$0")" && pwd)/lib/actor.sh"
PASS=0
FAIL=0

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
SID="44607cb2-0000-4000-8000-000000000000"
SESSION="$TMP/projects/p/$SID"
mkdir -p "$SESSION/subagents" "$TMP/teams/session-44607cb2"
export CLAUDE_CONFIG_DIR="$TMP"

jq -n '{taskKind: "in_process_teammate", name: "impl", agentType: "impl",
  spawnedAgentType: "workflow:implementer"}' > "$SESSION/subagents/agent-aimpl-1111111111111111.meta.json"
jq -n '{agentType: "workflow:researcher"}' > "$SESSION/subagents/agent-a2222222222222222f.meta.json"
jq -n '{taskKind: "in_process_teammate", agentType: "noname"}' \
  > "$SESSION/subagents/agent-anoname-3333333333333333.meta.json"
printf '{broken' > "$SESSION/subagents/agent-alate-4444444444444444.meta.json"
jq -n --arg s "$SID" '{leadSessionId: $s, members: [
  {name: "team-lead", backendType: "in-process", agentType: "team-lead"},
  {name: "late", backendType: "in-process", agentType: "workflow:senior-engineer"},
  {name: "late-two", backendType: "in-process", agentType: "workflow:implementer"},
  {name: "pane", backendType: "iterm2", agentType: "workflow:implementer"}]}' \
  > "$TMP/teams/session-44607cb2/config.json"

# $1 description, $2 expected "kind|id|name|role", $3 agent_id ("-" = none), $4 transcript path,
# $5 session id (default: $SID)
expect() {
  local description="$1" want="$2" agent="$3" transcript="$4" session="${5:-$SID}" got
  identify_actor "$(jq -cn --arg s "$session" --arg a "$agent" --arg t "$transcript" \
    '{session_id: $s, transcript_path: $t} + (if $a == "-" then {} else {agent_id: $a} end)')"
  got="$ACTOR_KIND|$ACTOR_ID|$ACTOR_NAME|$ACTOR_ROLE"
  if [[ "$got" == "$want" ]]; then
    echo "PASS: $description"
    PASS=$((PASS + 1))
  else
    echo "FAIL: $description (want $want, got $got)"
    FAIL=$((FAIL + 1))
  fi
}

echo "=== Actor Tests ==="

expect "no agent_id is the main agent" "main|||" - "$SESSION.jsonl"
expect "a teammate, from the session's transcript path" \
  "in-process-teammate|aimpl-1111111111111111|impl|workflow:implementer" aimpl-1111111111111111 "$SESSION.jsonl"
expect "a teammate, from its own transcript path" \
  "in-process-teammate|aimpl-1111111111111111|impl|workflow:implementer" aimpl-1111111111111111 \
  "$SESSION/subagents/agent-aimpl-1111111111111111.jsonl"
expect "a sub-agent, with its role and no name" \
  "subagent|a2222222222222222f||workflow:researcher" a2222222222222222f "$SESSION.jsonl"
expect "teammate metadata with no name is not trusted" \
  "unknown|anoname-3333333333333333||" anoname-3333333333333333 "$SESSION.jsonl"
expect "broken metadata falls back to the team config" \
  "in-process-teammate|alate-4444444444444444|late|workflow:senior-engineer" alate-4444444444444444 "$SESSION.jsonl"
expect "the config matches the whole name, not a prefix of it" \
  "in-process-teammate|alate-two-5555555555555555|late-two|workflow:implementer" \
  alate-two-5555555555555555 "$TMP/none.jsonl"
expect "a pane member is never matched" "unknown|apane-5555555555555555||" apane-5555555555555555 "$TMP/none.jsonl"
expect "the lead's row is never matched" "unknown|ateam-lead-5555555555555555||" \
  ateam-lead-5555555555555555 "$TMP/none.jsonl"
expect "a short hex suffix is not a match" "unknown|alate-5555||" alate-5555 "$TMP/none.jsonl"
expect "another session's team config is not used" "unknown|alate-5555555555555555||" \
  alate-5555555555555555 "$TMP/none.jsonl" "44607cb2-ffff-4fff-8fff-ffffffffffff"
expect "an id nothing explains is unknown" "unknown|a9999999999999999||" a9999999999999999 "$TMP/none.jsonl"
expect "a malformed id is unknown, with no id" "unknown|||" "../../etc/x" "$SESSION.jsonl"
identify_actor 'not json'
if [[ "$ACTOR_KIND" == "main" ]]; then
  echo "PASS: unparseable input is the main agent"
  PASS=$((PASS + 1))
else
  echo "FAIL: unparseable input is the main agent (got $ACTOR_KIND)"
  FAIL=$((FAIL + 1))
fi

echo
echo "=== Results: $PASS passed, $FAIL failed ==="
[[ "$FAIL" -eq 0 ]]
