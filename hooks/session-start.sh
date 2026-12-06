#!/usr/bin/env bash
# SessionStart hook: injects workflow-guide as mandatory instructions,
# plus the always-on output style and keep-it-simple rules.
#
# Run as `session-start.sh subagent` (the SubagentStart registration) it injects only the
# keep-it-simple rules for a plain subagent, which never acts on the board contract and never writes
# a reply to the user. An in-process teammate, or an agent with a well-formed id this hook can't
# place, gets the same contract, output style and keep-it-simple rules a pane teammate's
# SessionStart gives it, plus its agent id (FLOW-485). An agent with a malformed id, or one the hook
# can't look up because jq or lib/actor.sh is missing, gets the keep-it-simple rules only. Claude
# Code adds SubagentStart context again only when the agent's context no longer holds it, which
# includes after compaction, so the same text on every run reaches the agent once and again after
# each compaction.
#
# hooks.json runs this once per part: `session-start.sh session 2` emits part 2 (see PART_LIMIT).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
PLUGIN_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
mode="${1:-session}"
# A bare `session-start.sh` is part 1.
part="${2:-1}"
if [[ ! "$part" =~ ^[1-9][0-9]*$ ]]; then
    echo "session-start hook: part must be a positive integer, got '${part}'" >&2
    exit 1
fi

# In subagent mode the contract and the output style are a teammate's, so a plain subagent is not
# warned about them: the warnings are held and printed once the agent is known to be a teammate.
contract_warning=""
output_style_warning=""

if ! workflow_guide_content="$(cat "${PLUGIN_ROOT}/skills/workflow-guide/contract.md" 2>/dev/null)" \
   || [[ -z "$workflow_guide_content" ]]; then
    workflow_guide_content=""
    contract_warning="session-start hook: ${PLUGIN_ROOT}/skills/workflow-guide/contract.md is missing or empty"
    if [[ "$mode" != "subagent" ]]; then
        echo "$contract_warning" >&2
        exit 1
    fi
fi

# The contract gates correctness, so a missing contract is fatal (above). The output style shapes
# prose only — losing it must not cost the session its process rules, so a missing style file warns
# and degrades instead of exiting. The asymmetry is deliberate; test-session-start.sh pins both
# halves. Empty counts as missing: `cat` succeeds on an empty file, and dropping the style silently
# is the one outcome worse than dropping it loudly.
if ! output_style_content="$(cat "${PLUGIN_ROOT}/skills/workflow-guide/output-style.md" 2>/dev/null)" \
   || [[ -z "$output_style_content" ]]; then
    # NOT redundant — do not delete this as a dead assignment. A command substitution keeps whatever
    # the command wrote before it failed, so a `cat` killed mid-read (this hook's process group
    # being signalled on timeout is the everyday case) leaves PARTIAL content here, non-empty:
    #   v="$( { cat big & p=$!; sleep .001; kill -TERM $p; wait $p; } )"   # len=913408 rc=143
    # Without this line the hook warns "continuing without" and injects the fragment anyway. Pinned
    # by the stubbed-cat case in test-session-start.sh.
    output_style_content=""
    output_style_warning="session-start hook: ${PLUGIN_ROOT}/skills/workflow-guide/output-style.md is missing or empty — continuing without the output style"
    [[ "$mode" == "subagent" ]] || echo "$output_style_warning" >&2
fi

# The keep-it-simple rules degrade exactly as the output style does, and for the same reason: they
# shape how code is written, and losing them must never cost the session its process rules. The clear
# discards a partial read, as above; the stubbed-cat case for this file pins it.
if ! keep_it_simple_content="$(cat "${PLUGIN_ROOT}/skills/workflow-guide/keep-it-simple.md" 2>/dev/null)" \
   || [[ -z "$keep_it_simple_content" ]]; then
    keep_it_simple_content=""
    echo "session-start hook: ${PLUGIN_ROOT}/skills/workflow-guide/keep-it-simple.md is missing or empty — continuing without the keep-it-simple rules" >&2
fi

# Escape for JSON.
#
# Deliberately pure bash. Shelling out to jq or python3 would be shorter, but it would make the
# CONTRACT's injection depend on a binary that may be absent — trading a latent failure for a hard
# one, in the file whose whole point is that it must never fail to reach the session.
#
# Bulk substitution rather than a character loop: `output+="$char"` reallocated the accumulator on
# every iteration, which is quadratic and ran on every session start. The parameter expansions below
# are linear.
#
# The final pass exists because JSON forbids raw U+0000–U+001F inside a string. Emitting one makes
# the whole payload unparseable, and an unparseable payload is dropped WHOLESALE — contract included.
# That would let a stray form feed pasted into the prose file silently disable the process rules the
# contract carries, which is exactly the failure the fatal-vs-degrade split above exists to prevent.
# Rare enough that the per-character loop only runs when such a byte is actually present.
#
# Known residual, stated so the comment does not promise more than the code delivers: this repairs
# control characters, NOT invalid UTF-8. A raw 0xFF still yields undecodable stdout, and bash cannot
# meaningfully escape a byte that is not a character. test-session-start.sh runs the hook over
# every shipped file and requires valid JSON out, which is where that risk actually lives — these files are authored
# in the repo, not generated.
escape_for_json() {
    local input="$1"

    input="${input//\\/\\\\}"
    input="${input//\"/\\\"}"
    input="${input//$'\t'/\\t}"
    input="${input//$'\r'/\\r}"
    input="${input//$'\n'/\\n}"

    if [[ "$input" == *[$'\x01'-$'\x1f']* ]]; then
        local output="" i char
        for (( i=0; i<${#input}; i++ )); do
            char="${input:$i:1}"
            case "$char" in
                [$'\x01'-$'\x1f']) printf -v char '\\u%04x' "'$char" ;;
            esac
            output+="$char"
        done
        input="$output"
    fi

    printf '%s' "$input"
}

# Claude Code saves any one hook's additionalContext over 10,000 characters to a file and shows the
# model only a 2,000-character preview of it (FLOW-492). So the context goes out in parts, one per
# run of this hook. Every part is at most PART_LIMIT bytes, except that any line longer than
# PART_LIMIT gets a part of its own. Bytes are never fewer than code points or UTF-16 units, so a
# part of at most PART_LIMIT bytes fits the cap however the cap counts, and bytes do not depend on
# the caller's locale. 9,000 leaves room for a part's header.
PART_LIMIT=9000
# The number of runs hooks.json registers per event.
MAX_PARTS=4
# The version warning: context that no file the overflow message names can supply. On overflow it
# is appended to the last part's message.
extras=""

# Splits $1 into PARTS. A part ends only before a line that starts a unit: a blank line, a block's
# opening tag, a numbered rule or a heading. So no part starts mid-rule. A unit longer than
# PART_LIMIT is split between lines. Joining PARTS with newlines gives back $1 exactly. The one
# ceiling: a single line longer than PART_LIMIT stays whole in a part of its own, over the limit.
# Sizes are bytes: the C locale makes ${#...} count them.
split_context() {
    local LC_ALL=C
    local line unit="" current=""
    local -a units=()
    PARTS=()
    while IFS= read -r line; do
        if [[ -n "$unit" && ( -z "$line" || "$line" == "<EXTREMELY_IMPORTANT>" || "$line" =~ ^[0-9]+\.\  || "$line" == \#* ) ]]; then
            units+=("$unit")
            unit=""
        fi
        unit+="${line}"$'\n'
    done <<<"$1"
    [[ -n "$unit" ]] && units+=("$unit")

    for unit in "${units[@]}"; do
        if (( ${#unit} > PART_LIMIT )); then
            while IFS= read -r line; do
                if [[ -n "$current" ]] && (( ${#current} + ${#line} + 1 > PART_LIMIT )); then
                    PARTS+=("${current%$'\n'}")
                    current=""
                fi
                current+="${line}"$'\n'
            done <<<"${unit%$'\n'}"
            continue
        fi
        if [[ -n "$current" ]] && (( ${#current} + ${#unit} > PART_LIMIT )); then
            PARTS+=("${current%$'\n'}")
            current=""
        fi
        current+="$unit"
    done
    [[ -n "$current" ]] && PARTS+=("${current%$'\n'}")
}

# Sets TEXT to part $1 of PARTS, with a header when there is more than one part, and to nothing for a
# part past the end. If there are more parts than hooks.json runs, part MAX_PARTS names the files to
# read in full and then carries extras. TEXT, not a $(...) capture, which would strip a part's
# trailing newlines.
part_text() {
    local k="$1" n="${#PARTS[@]}" total
    TEXT=""
    (( k > n || k > MAX_PARTS )) && return 0
    if (( n == 1 )); then
        printf -v TEXT "%s" "${PARTS[0]}"
        return 0
    fi
    if (( n > MAX_PARTS && k == MAX_PARTS )); then
        printf -v TEXT 'Workflow rules, part %d of %d. The rules continue past what this hook can show. Before anything else, read these files in full with the Read tool: %s.' \
            "$k" "$MAX_PARTS" "$(overflow_files)"
        [[ -n "$extras" ]] && TEXT+=$'\n\n'"$extras"
        return 0
    fi
    total=$(( n < MAX_PARTS ? n : MAX_PARTS ))
    printf -v TEXT 'Workflow rules, part %d of %d. Read all %d parts as one text, in order.\n\n%s' \
        "$k" "$total" "$total" "${PARTS[$((k - 1))]}"
}

# Prints, comma separated, the absolute path of each file this run put into the context.
overflow_files() {
    local dir="${PLUGIN_ROOT}/skills/workflow-guide" out="" file
    local -a files=()
    [[ "$mode" != "subagent" || -n "$agent_block" ]] && [[ -n "$workflow_guide_content" ]] && files+=("${dir}/contract.md")
    [[ "$mode" != "subagent" || -n "$agent_block" ]] && [[ -n "$output_style_content" ]] && files+=("${dir}/output-style.md")
    [[ -n "$keep_it_simple_content" ]] && files+=("${dir}/keep-it-simple.md")
    for file in "${files[@]}"; do
        out+="${out:+, }${file}"
    done
    printf '%s' "$out"
}

# An in-process teammate shares its lead's session id, so the commands that record its own state
# need its agent id (FLOW-484), and a background command must go through test-lock or agent-run
# with that id, or nothing tells the teammate it finished (FLOW-485). An agent that can't be
# identified is told too, since the hooks guard it the same way. The text is the same on every run
# for one agent: Claude Code adds SubagentStart context again only when the agent's context no
# longer holds it. Prints nothing for the main agent, an ordinary sub-agent, or when jq or the
# helper is missing.
agent_id_block() {
    local input actor_lib text
    actor_lib="${SCRIPT_DIR}/lib/actor.sh"

    command -v jq >/dev/null 2>&1 || return 0
    [[ -r "$actor_lib" ]] || return 0

    input=$(cat)
    source "$actor_lib" || return 0
    identify_actor "$input"
    if [[ ("$ACTOR_KIND" != "in-process-teammate" && "$ACTOR_KIND" != "unknown") || -z "$ACTOR_ID" ]]; then
        return 0
    fi

    text="Your agent id is ${ACTOR_ID}. You share your team lead's session, so record your own workflow entry with it, before your first file edit:
  workflow-state record-entry --phase <phase> --key \"<TICKET-ID>\" --agent \"${ACTOR_ID}\"
Never run workflow-state bypass, or a dashboard session command other than status, key or heartbeat: they change your team lead's state.
Your hooks run in your team lead's directory, not yours: give every command and file path in full, starting from your worktree.
Nothing tells you when a background command finishes unless it runs through one of these with your agent id:
  a test suite (waits its turn for the test lock):  test-lock --agent \"${ACTOR_ID}\" -- <test command>
  anything else (no lock):                          agent-run --agent \"${ACTOR_ID}\" -- <command>
To run in another directory, put the cd inside the command: test-lock --agent \"${ACTOR_ID}\" -- bash -c 'cd <dir> && <test command>'
When it finishes, a message tells you how it ended, even after your turn has ended. The Monitor tool is not available to you."

    printf '%s' "<EXTREMELY_IMPORTANT>"$'\n'"${text}"$'\n'"</EXTREMELY_IMPORTANT>"
}

keep_it_simple_block=""
if [[ -n "$keep_it_simple_content" ]]; then
    keep_it_simple_block="<EXTREMELY_IMPORTANT>"$'\n'"How you build, on every task:"$'\n\n'"${keep_it_simple_content}"$'\n'"</EXTREMELY_IMPORTANT>"
fi

agent_block=""
if [[ "$mode" == "subagent" ]]; then
    agent_block=$(agent_id_block)
    # A teammate gets the contract and output style a pane teammate's SessionStart gives it. Its
    # agent id goes first, so part 1 always carries it, and so extras stays empty: on overflow
    # part 4 names the rule files and the id is already in part 1.
    context=""
    if [[ -n "$agent_block" ]]; then
        [[ -n "$contract_warning" ]] && echo "$contract_warning" >&2
        [[ -n "$output_style_warning" ]] && echo "$output_style_warning" >&2
        context="$agent_block"
        if [[ -n "$workflow_guide_content" ]]; then
            context+=$'\n\n'"<EXTREMELY_IMPORTANT>"$'\n'"BEFORE responding to any request, obey this contract:"$'\n\n'"${workflow_guide_content}"$'\n'"</EXTREMELY_IMPORTANT>"
        fi
        if [[ -n "$output_style_content" ]]; then
            context+=$'\n\n'"<EXTREMELY_IMPORTANT>"$'\n'"This is how you write to the user, on every reply:"$'\n\n'"${output_style_content}"$'\n'"</EXTREMELY_IMPORTANT>"
        fi
    fi
    [[ -n "$keep_it_simple_block" ]] && context+="${context:+$'\n\n'}${keep_it_simple_block}"
    [[ -z "$context" ]] && exit 0
    split_context "$context"
    part_text "$part"
    [[ -z "$TEXT" ]] && exit 0
    escaped=$(escape_for_json "$TEXT")
    cat <<EOF
{
  "hookSpecificOutput": {
    "hookEventName": "SubagentStart",
    "additionalContext": "${escaped}"
  }
}
EOF
    exit 0
fi

# The wake mod (hooks/wake.ts) is a hooks module, which an older Claude Code never loads — and then
# nothing wakes this session when a board answer is released. Only a shell hook can say so. The
# minimum is the release this plugin's mod was verified on.
MIN_CLAUDE_CODE_VERSION="2.1.290"
version_warning=""
if running_version="$("${CLAUDE_CODE_EXECPATH:-claude}" --version 2>/dev/null)"; then
    running_version="${running_version%% *}"
    if [[ -n "$running_version" ]] \
       && [[ "$(printf '%s\n%s\n' "$MIN_CLAUDE_CODE_VERSION" "$running_version" | sort -V | head -n 1)" != "$MIN_CLAUDE_CODE_VERSION" ]]; then
        version_warning="This workflow plugin needs Claude Code ${MIN_CLAUDE_CODE_VERSION} or newer, and this session runs ${running_version}. Until Claude Code is updated, a released board answer will not wake this session: check the board yourself with \`dashboard answers\`."
    fi
fi

context="<EXTREMELY_IMPORTANT>"$'\n'"BEFORE responding to any request, obey this contract:"$'\n\n'"${workflow_guide_content}"$'\n'"</EXTREMELY_IMPORTANT>"

if [[ -n "$output_style_content" ]]; then
    context+=$'\n\n'"<EXTREMELY_IMPORTANT>"$'\n'"This is how you write to the user, on every reply:"$'\n\n'"${output_style_content}"$'\n'"</EXTREMELY_IMPORTANT>"
fi

if [[ -n "$keep_it_simple_block" ]]; then
    context+=$'\n\n'"${keep_it_simple_block}"
fi

system_message_line=""
if [[ -n "$version_warning" ]]; then
    version_warning_escaped=$(escape_for_json "$version_warning")
    context+=$'\n\n'"${version_warning}"
    extras="$version_warning"
    # Part 1 only, so the warning shows once.
    [[ "$part" == 1 ]] && system_message_line="  \"systemMessage\": \"${version_warning_escaped}\","
fi

split_context "$context"
part_text "$part"
[[ -z "$TEXT" ]] && exit 0
escaped=$(escape_for_json "$TEXT")

cat <<EOF
{
${system_message_line}
  "hookSpecificOutput": {
    "hookEventName": "SessionStart",
    "additionalContext": "${escaped}"
  }
}
EOF

exit 0
