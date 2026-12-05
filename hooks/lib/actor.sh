# Sourced by hooks: works out which agent a hook payload came from.
#
# identify_actor "<payload json>" sets:
#   ACTOR_KIND  main | in-process-teammate | subagent | unknown
#   ACTOR_ID    the payload's agent_id; empty for main and for a malformed id
#   ACTOR_NAME  an in-process teammate's name, otherwise empty
#   ACTOR_ROLE  the agent's role, such as workflow:implementer; empty when it is not known
#
# `unknown` means the payload has an agent_id that nothing here could explain. A caller applies its
# safeguards to it and never changes the main agent's state for it.

identify_actor() {
  local input="$1" session_id transcript

  ACTOR_KIND="main"
  ACTOR_NAME=""
  ACTOR_ROLE=""
  ACTOR_ID=$(jq -r '.agent_id // empty' 2>/dev/null <<<"$input") || ACTOR_ID=""
  [[ -z "$ACTOR_ID" ]] && return 0

  ACTOR_KIND="unknown"
  # The id becomes part of a path below and of a state file's name in the callers.
  if [[ ! "$ACTOR_ID" =~ ^[A-Za-z0-9_-]+$ ]]; then
    ACTOR_ID=""
    return 0
  fi

  session_id=$(jq -r '.session_id // empty' 2>/dev/null <<<"$input") || session_id=""
  transcript=$(jq -r '.transcript_path // empty' 2>/dev/null <<<"$input") || transcript=""

  actor_from_metadata "$transcript" || actor_from_team_config "$session_id" || true
}

# Claude Code writes agent-<id>.meta.json beside each agent's transcript. A payload's transcript
# path can be the session's own transcript or the agent's, so both places are tried.
actor_from_metadata() {
  local transcript="$1" meta fields

  [[ -n "$transcript" ]] || return 1

  for meta in "${transcript%.jsonl}/subagents/agent-${ACTOR_ID}.meta.json" \
    "$(dirname "$transcript")/agent-${ACTOR_ID}.meta.json"; do
    [[ -f "$meta" ]] || continue

    fields=$(jq -er 'if .taskKind == "in_process_teammate"
      then select((.name | type) == "string" and (.spawnedAgentType | type) == "string")
        | "in-process-teammate\t\(.name)\t\(.spawnedAgentType)"
      else select((.agentType | type) == "string") | "subagent\t-\t\(.agentType)" end' "$meta" 2>/dev/null) || continue

    IFS=$'\t' read -r ACTOR_KIND ACTOR_NAME ACTOR_ROLE <<<"$fields"
    [[ "$ACTOR_KIND" == "subagent" ]] && ACTOR_NAME=""
    return 0
  done

  return 1
}

# The team config stores name@team, never the agent_id, so a member matches when the whole id is
# a<name>- followed by 16 hex characters.
actor_from_team_config() {
  local session_id="$1" config fields

  [[ "$session_id" =~ ^[A-Za-z0-9_-]+$ ]] || return 1

  config="${CLAUDE_CONFIG_DIR:-${HOME:-}/.claude}/teams/session-${session_id:0:8}/config.json"
  fields=$(jq -er --arg id "$ACTOR_ID" --arg session "$session_id" '
    select(.leadSessionId == $session)
    | first(.members[]
        | select(.backendType == "in-process" and .name != "team-lead")
        | ("a" + .name + "-") as $prefix
        | select(($id | startswith($prefix))
            and ($id[($prefix | length):] | test("^[0-9a-f]{16}$"))))
    | "\(.name)\t\(.agentType // "")"' "$config" 2>/dev/null) || return 1
  [[ -n "$fields" ]] || return 1

  ACTOR_KIND="in-process-teammate"
  IFS=$'\t' read -r ACTOR_NAME ACTOR_ROLE <<<"$fields"
}
