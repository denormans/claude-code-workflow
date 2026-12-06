#!/bin/bash
# Test script for session-start.sh
# Drives the hook against constructed PLUGIN_ROOT states and verifies which
# blocks land in additionalContext, the missing-file behaviours, and that the
# hand-rolled JSON escaper survives a round trip through a real JSON parser.

# Deliberately -uo, NOT -euo (five of the seven sibling suites use -euo; this one and
# test-install-cli-deps.sh do not). Cases 3 and 3c assert a nonzero exit inline —
# `<hook>; check "..." "1" "$?"` — which under `-e` would terminate the suite at the
# first correctly-failing hook and silently skip every case after it. If you add -e to
# match the siblings, both of those cases must first capture the status in an `if`.
set -uo pipefail

export CLAUDE_CODE_EXECPATH=/nonexistent

HOOK_SCRIPT="$(cd "$(dirname "$0")" && pwd)/session-start.sh"
PASS=0
FAIL=0

TMP_ROOT="$(mktemp -d)"
trap 'rm -rf "$TMP_ROOT"' EXIT

check() {
  local label="$1" expected="$2" actual="$3"
  if [[ "$expected" == "$actual" ]]; then
    echo "PASS: $label"
    PASS=$((PASS + 1))
  else
    echo "FAIL: $label"
    echo "  expected: $expected"
    echo "  actual:   $actual"
    FAIL=$((FAIL + 1))
  fi
}

# Build a plugin root containing a copy of the hook plus the three skill files.
# $1 = root path, $2 = contract content ("-" to omit), $3 = style content ("-" to omit),
# $4 = keep-it-simple content ("-" or absent to omit)
make_root() {
  local root="$1" contract="$2" style="$3" rules="${4:--}"
  mkdir -p "$root/hooks" "$root/skills/workflow-guide"
  cp "$HOOK_SCRIPT" "$root/hooks/session-start.sh"
  chmod +x "$root/hooks/session-start.sh"
  [[ "$contract" != "-" ]] && printf '%s' "$contract" > "$root/skills/workflow-guide/contract.md"
  [[ "$style" != "-" ]] && printf '%s' "$style" > "$root/skills/workflow-guide/output-style.md"
  [[ "$rules" != "-" ]] && printf '%s' "$rules" > "$root/skills/workflow-guide/keep-it-simple.md"
  return 0
}

# Extract additionalContext from the hook's stdout using a real JSON parser, so a
# mis-escaped payload fails loudly here instead of silently reaching the model.
# Case 4 covers backslash/quote/tab/newline; case 5 covers every control byte JSON
# forbids raw. Together those are the characters the escaper claims to handle.
extract_context() {
  python3 -c 'import json,sys; print(json.load(sys.stdin)["hookSpecificOutput"]["additionalContext"])'
}

# subagent_context_all HOOK: reads one SubagentStart payload on stdin, runs HOOK subagent for parts
# 1 to 4 with it, and prints the decoded contexts joined in order, part headers dropped. The hook
# sends a teammate's rules in parts, so a check on the whole text reads them joined.
subagent_context_all() {
  local hook="$1" payload n files=()
  payload="$(cat)"
  for n in 1 2 3 4; do
    printf '%s' "$payload" | "$hook" subagent "$n" >"$TMP_ROOT/sub-all-$n.txt" 2>/dev/null
    files+=("$TMP_ROOT/sub-all-$n.txt")
  done
  python3 -I -c '
import json, sys
out = []
for path in sys.argv[1:]:
    with open(path, "rb") as fh:
        raw = fh.read().decode("utf-8")
    if not raw.strip():
        continue
    c = json.loads(raw)["hookSpecificOutput"]["additionalContext"]
    if c.startswith("Workflow rules, part"):
        c = c.split("\n\n", 1)[1]
    out.append(c)
sys.stdout.write("\n".join(out))' "${files[@]}"
}

# --- Case 1: both files present -> both blocks injected ---------------------
ROOT1="$TMP_ROOT/both"
make_root "$ROOT1" "CONTRACT_MARKER_ONE" "STYLE_MARKER_ONE"
OUT1="$("$ROOT1/hooks/session-start.sh" 2>/dev/null)"
RC1=$?
check "both present: exit 0" "0" "$RC1"
CTX1="$(printf '%s' "$OUT1" | extract_context)"
case "$CTX1" in *CONTRACT_MARKER_ONE*) r=yes ;; *) r=no ;; esac
check "both present: contract content injected" "yes" "$r"
case "$CTX1" in *STYLE_MARKER_ONE*) r=yes ;; *) r=no ;; esac
check "both present: style content injected" "yes" "$r"
check "both present: two EXTREMELY_IMPORTANT blocks" "2" \
  "$(printf '%s' "$CTX1" | grep -c '<EXTREMELY_IMPORTANT>')"

# --- Case 2: style missing -> contract only, warns, still exit 0 ------------
ROOT2="$TMP_ROOT/no-style"
make_root "$ROOT2" "CONTRACT_MARKER_TWO" "-"
ERR2="$TMP_ROOT/err2.txt"
OUT2="$("$ROOT2/hooks/session-start.sh" 2>"$ERR2")"
RC2=$?
check "style missing: exit 0" "0" "$RC2"
CTX2="$(printf '%s' "$OUT2" | extract_context)"
case "$CTX2" in *CONTRACT_MARKER_TWO*) r=yes ;; *) r=no ;; esac
check "style missing: contract still injected" "yes" "$r"
check "style missing: only one block" "1" \
  "$(printf '%s' "$CTX2" | grep -c '<EXTREMELY_IMPORTANT>')"
case "$(cat "$ERR2")" in *output-style.md*) r=yes ;; *) r=no ;; esac
check "style missing: warns on stderr" "yes" "$r"

# --- Case 3: contract missing -> fatal, unchanged from today ----------------
ROOT3="$TMP_ROOT/no-contract"
make_root "$ROOT3" "-" "STYLE_MARKER_THREE"
"$ROOT3/hooks/session-start.sh" >/dev/null 2>&1
check "contract missing: exit 1" "1" "$?"

# --- Case 3c: contract present but EMPTY -> fatal, same as missing ----------
# "Empty counts as missing" has to hold for the contract too, or the hook exits 0
# having injected an empty authoritative block — the session silently loses its
# process rules, which is the exact outcome the fatal-vs-degrade split exists to
# prevent. Case 3 covers a *missing* contract; this covers a truncated one.
ROOT3C="$TMP_ROOT/empty-contract"
make_root "$ROOT3C" "-" "STYLE_MARKER_3C"
: > "$ROOT3C/skills/workflow-guide/contract.md"
ERR3C="$TMP_ROOT/err3c.txt"
"$ROOT3C/hooks/session-start.sh" >/dev/null 2>"$ERR3C"
check "empty contract: exit 1" "1" "$?"
case "$(cat "$ERR3C")" in *"missing or empty"*) r=yes ;; *) r=no ;; esac
check "empty contract: warns on stderr" "yes" "$r"

# --- Case 3b: style present but empty -> treated as missing -----------------
# What the emptiness check `|| [[ -z "$output_style_content" ]]` actually buys
# is the STDERR WARNING, and only that. Block suppression is not at stake: the
# `[[ -n "$output_style_content" ]]` guard already omits the block whenever the
# content is empty, with or without the check. Verified by deleting only the
# `|| [[ -z ... ]]` clause and re-running — "only one block" still passed,
# "warns on stderr" failed.
# So of the three assertions below, exactly one is load-bearing. Do not read this
# case as proof that the check controls output shape; it controls whether a broken
# install is silent.
ROOT3B="$TMP_ROOT/empty-style"
make_root "$ROOT3B" "CONTRACT_MARKER_3B" "-"
: > "$ROOT3B/skills/workflow-guide/output-style.md"
ERR3B="$TMP_ROOT/err3b.txt"
OUT3B="$("$ROOT3B/hooks/session-start.sh" 2>"$ERR3B")"
RC3B=$?
check "empty style: exit 0" "0" "$RC3B"
CTX3B="$(printf '%s' "$OUT3B" | extract_context)"
check "empty style: only one block" "1" \
  "$(printf '%s' "$CTX3B" | grep -c '<EXTREMELY_IMPORTANT>')"
case "$(cat "$ERR3B")" in *"missing or empty"*) r=yes ;; *) r=no ;; esac
check "empty style: warns on stderr" "yes" "$r"

# --- Case 4: escaper round-trips the characters it claims to handle ---------
# A literal backslash, a double quote, a tab and a newline in both files.
ROOT4="$TMP_ROOT/escaping"
TRICKY='back\slash "quoted" and	tab
second line'
make_root "$ROOT4" "$TRICKY" "$TRICKY"
OUT4="$("$ROOT4/hooks/session-start.sh" 2>/dev/null)"
CTX4="$(printf '%s' "$OUT4" | extract_context)"
case "$CTX4" in *'back\slash "quoted" and'*) r=yes ;; *) r=no ;; esac
check "escaping: backslash and quotes survive the round trip" "yes" "$r"
check "escaping: both copies present" "2" \
  "$(printf '%s' "$CTX4" | grep -c 'second line')"

# --- Case 5: every control byte JSON forbids raw ----------------------------
# JSON forbids raw U+0001..U+001F in a string. Before the escaper handled them,
# any one of them made the whole payload unparseable — and an unparseable payload
# is dropped WHOLESALE, taking the contract with it. Exit code stayed 0 and stderr
# stayed empty, so the session silently lost its process rules. This asserts the
# whole class at once, and that the contract survives it.
ROOT5="$TMP_ROOT/control-bytes"
make_root "$ROOT5" "CONTRACT_MARKER_FIVE" "-"
{
  printf 'STYLE_MARKER_FIVE'
  for b in $(seq 1 31); do printf "\\x$(printf '%02x' "$b")"; done
} > "$ROOT5/skills/workflow-guide/output-style.md"
OUT5="$("$ROOT5/hooks/session-start.sh" 2>/dev/null)"
if printf '%s' "$OUT5" | python3 -c 'import json,sys; json.load(sys.stdin)' >/dev/null 2>&1; then
  r=yes
else
  r=no
fi
check "control bytes: stdout is valid JSON" "yes" "$r"
CTX5="$(printf '%s' "$OUT5" | extract_context)"
case "$CTX5" in *CONTRACT_MARKER_FIVE*) r=yes ;; *) r=no ;; esac
check "control bytes: contract survives" "yes" "$r"
case "$CTX5" in *STYLE_MARKER_FIVE*) r=yes ;; *) r=no ;; esac
check "control bytes: style still injected" "yes" "$r"

# --- Case 5b: a read that fails PART WAY must not inject the fragment -------
# A command substitution keeps whatever the command wrote before it failed, so a
# `cat` dying mid-read (I/O error on a failing disk or a network filesystem) yields
# partial, non-empty content AND a nonzero status. Without the explicit clear, the
# hook warns "continuing without the output style" and then injects the truncated
# fragment regardless — presenting half a rule block to the model as authoritative.
# Stub `cat` on PATH to reproduce it deterministically; the hook calls `cat` unqualified.
ROOT5B="$TMP_ROOT/partial-read"
make_root "$ROOT5B" "CONTRACT_MARKER_5B" "STYLE_MARKER_5B_TRUNCATED"
# Marker names are load-bearing, not arbitrary: the stub emits STYLE_MARKER_5B_TRUNC,
# a strict prefix of the fixture's STYLE_MARKER_5B_TRUNCATED. So if the PATH stub ever
# stops applying, the REAL file content still matches the *TRUNC* pattern below and this
# case fails rather than passing vacuously. Don't "tidy" one name without the other.
STUB_BIN="$TMP_ROOT/stub-bin"
mkdir -p "$STUB_BIN"
cat > "$STUB_BIN/cat" <<'STUB'
#!/bin/bash
# Emits a partial read then fails, as a real cat does on a mid-read I/O error.
case "$1" in
  *output-style.md) printf 'STYLE_MARKER_5B_TRUNC'; exit 1 ;;
  *) exec /bin/cat "$@" ;;
esac
STUB
chmod +x "$STUB_BIN/cat"
ERR5B="$TMP_ROOT/err5b.txt"
OUT5B="$(PATH="$STUB_BIN:$PATH" "$ROOT5B/hooks/session-start.sh" 2>"$ERR5B")"
RC5B=$?
check "partial read: exit 0" "0" "$RC5B"
CTX5B="$(printf '%s' "$OUT5B" | extract_context)"
case "$CTX5B" in *CONTRACT_MARKER_5B*) r=yes ;; *) r=no ;; esac
check "partial read: contract still injected" "yes" "$r"
case "$CTX5B" in *STYLE_MARKER_5B_TRUNC*) r=leaked ;; *) r=suppressed ;; esac
check "partial read: fragment NOT injected" "suppressed" "$r"
check "partial read: only one block" "1" \
  "$(printf '%s' "$CTX5B" | grep -c '<EXTREMELY_IMPORTANT>')"
case "$(cat "$ERR5B")" in *"missing or empty"*) r=yes ;; *) r=no ;; esac
check "partial read: warns on stderr" "yes" "$r"

# --- Case 6: minimum Claude Code version ------------------------------------
# $1 = stub body. Prints the hook's stdout; the stub stands in for the claude binary.
run_with_version_stub() {
  local stub="$TMP_ROOT/claude-stub-$RANDOM"
  printf '#!/bin/bash\n%s\n' "$1" > "$stub"
  chmod +x "$stub"
  CLAUDE_CODE_EXECPATH="$stub" "$ROOT1/hooks/session-start.sh" 2>/dev/null
}
# Exit 0 when systemMessage is present, 1 when the JSON parses without it, 2 when it does not parse.
has_system_message() {
  python3 -c '
import json, sys
try:
    doc = json.load(sys.stdin)
except ValueError:
    sys.exit(2)
sys.exit(0 if "systemMessage" in doc else 1)'
}

OUT6="$(run_with_version_stub "echo '2.1.100 (Claude Code)'")"
RC6=$?
check "old version: exit 0" "0" "$RC6"
SYS6="$(printf '%s' "$OUT6" | python3 -c 'import json,sys; print(json.load(sys.stdin)["systemMessage"])')"
case "$SYS6" in *2.1.290*2.1.100*) r=yes ;; *) r=no ;; esac
check "old version: systemMessage names both versions" "yes" "$r"
case "$(printf '%s' "$OUT6" | extract_context)" in *"$SYS6"*) r=yes ;; *) r=no ;; esac
check "old version: additionalContext carries the same sentence" "yes" "$r"

OUT6B="$(run_with_version_stub "echo '2.1.290 (Claude Code)'")"
printf '%s' "$OUT6B" | has_system_message; check "current version: no systemMessage" "1" "$?"

OUT6C="$(run_with_version_stub "exit 1")"
RC6C=$?
check "failing version command: exit 0" "0" "$RC6C"
printf '%s' "$OUT6C" | has_system_message; check "failing version command: no systemMessage" "1" "$?"

# --- Case 7: keep-it-simple rules -------------------------------------------
# check_file NAME EXPECTED_FILE ACTUAL_FILE: byte-for-byte comparison of two raw captures.
check_file() {
  if cmp -s "$2" "$3"; then check "$1" "same" "same"; else check "$1" "same" "different"; fi
}
# Expected-stdout builders, from each case's fixture inputs. The fixtures contain nothing the
# escaper changes, so the escaped form equals the raw text; the payload layout is the hook's own,
# with the empty line where no systemMessage is emitted.
block_contract() { printf '%s' "<EXTREMELY_IMPORTANT>\nBEFORE responding to any request, obey this contract:\n\n$1\n</EXTREMELY_IMPORTANT>"; }
block_style() { printf '%s' "<EXTREMELY_IMPORTANT>\nThis is how you write to the user, on every reply:\n\n$1\n</EXTREMELY_IMPORTANT>"; }
block_rules() { printf '%s' "<EXTREMELY_IMPORTANT>\nHow you build, on every task:\n\n$1\n</EXTREMELY_IMPORTANT>"; }
payload() { printf '{\n%s\n  "hookSpecificOutput": {\n    "hookEventName": "%s",\n    "additionalContext": "%s"\n  }\n}\n' "$1" "$2" "$3"; }
# A stub claude that reports a current version, so no version warning reaches the payload.
VERSION_STUB="$TMP_ROOT/claude-stub-current"
printf '#!/bin/bash\necho "9.9.9 (Claude Code)"\n' > "$VERSION_STUB"
chmod +x "$VERSION_STUB"
RULES_WARNING_TAIL="skills/workflow-guide/keep-it-simple.md is missing or empty — continuing without the keep-it-simple rules"

# Session mode: all three present -> three blocks, contract then style then rules.
ROOT7="$TMP_ROOT/rules"
make_root "$ROOT7" "CONTRACT_MARKER_SEVEN" "STYLE_MARKER_SEVEN" "RULES_MARKER_SEVEN"
CLAUDE_CODE_EXECPATH="$VERSION_STUB" "$ROOT7/hooks/session-start.sh" >"$TMP_ROOT/out7.txt" 2>"$TMP_ROOT/err7.txt"
RC7=$?
check "rules present: exit 0" "0" "$RC7"
: >"$TMP_ROOT/empty.txt"
check_file "rules present: stderr empty" "$TMP_ROOT/empty.txt" "$TMP_ROOT/err7.txt"
CTX7="$(extract_context <"$TMP_ROOT/out7.txt")"
case "$CTX7" in *RULES_MARKER_SEVEN*) r=yes ;; *) r=no ;; esac
check "rules present: rules injected" "yes" "$r"
check "rules present: three EXTREMELY_IMPORTANT blocks" "3" \
  "$(printf '%s' "$CTX7" | grep -c '<EXTREMELY_IMPORTANT>')"
payload "" SessionStart "$(block_contract CONTRACT_MARKER_SEVEN)\n\n$(block_style STYLE_MARKER_SEVEN)\n\n$(block_rules RULES_MARKER_SEVEN)" >"$TMP_ROOT/want7.txt"
check_file "rules present: stdout is exactly the three blocks" "$TMP_ROOT/want7.txt" "$TMP_ROOT/out7.txt"
BEFORE7="${CTX7%%RULES_MARKER_SEVEN*}"
case "$BEFORE7" in *CONTRACT_MARKER_SEVEN*STYLE_MARKER_SEVEN*) r=last ;; *) r=not-last ;; esac
check "rules present: rules block comes last" "last" "$r"

# Session mode: rules missing -> exit 0, stdout is exactly the contract and style blocks, stderr is
# exactly the warning.
ROOT7B="$TMP_ROOT/no-rules"
make_root "$ROOT7B" "CONTRACT_MARKER_7B" "STYLE_MARKER_7B" "-"
CLAUDE_CODE_EXECPATH="$VERSION_STUB" "$ROOT7B/hooks/session-start.sh" >"$TMP_ROOT/out7b.txt" 2>"$TMP_ROOT/err7b.txt"
RC7B=$?
check "rules missing: exit 0" "0" "$RC7B"
check "rules missing: two blocks" "2" \
  "$(extract_context <"$TMP_ROOT/out7b.txt" | grep -c '<EXTREMELY_IMPORTANT>')"
payload "" SessionStart "$(block_contract CONTRACT_MARKER_7B)\n\n$(block_style STYLE_MARKER_7B)" >"$TMP_ROOT/wantout7b.txt"
check_file "rules missing: stdout is exactly the contract and style blocks" "$TMP_ROOT/wantout7b.txt" "$TMP_ROOT/out7b.txt"
printf 'session-start hook: %s/%s\n' "$ROOT7B" "$RULES_WARNING_TAIL" >"$TMP_ROOT/want7b.txt"
check_file "rules missing: stderr is exactly the warning" "$TMP_ROOT/want7b.txt" "$TMP_ROOT/err7b.txt"

# Subagent mode: rules only, under SubagentStart. The contract is absent from this root on
# purpose: a plain subagent never needs it, so its absence must not make the hook exit 1 or warn.
CONTRACT_WARNING_TAIL="skills/workflow-guide/contract.md is missing or empty"
ROOT7C="$TMP_ROOT/subagent"
make_root "$ROOT7C" "-" "STYLE_MARKER_7C" "RULES_MARKER_7C"
"$ROOT7C/hooks/session-start.sh" subagent >"$TMP_ROOT/out7c.txt" 2>"$TMP_ROOT/err7c.txt"
RC7C=$?
check "subagent: exit 0 without a contract" "0" "$RC7C"
check_file "subagent: stderr empty" "$TMP_ROOT/empty.txt" "$TMP_ROOT/err7c.txt"
payload_sub() { printf '{\n  "hookSpecificOutput": {\n    "hookEventName": "SubagentStart",\n    "additionalContext": "%s"\n  }\n}\n' "$1"; }
payload_sub "$(block_rules RULES_MARKER_7C)" >"$TMP_ROOT/wantout7c.txt"
check_file "subagent: stdout is exactly the rules block" "$TMP_ROOT/wantout7c.txt" "$TMP_ROOT/out7c.txt"
EVENT7C="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["hookSpecificOutput"]["hookEventName"])' <"$TMP_ROOT/out7c.txt")"
check "subagent: event is SubagentStart" "SubagentStart" "$EVENT7C"
CTX7C="$(extract_context <"$TMP_ROOT/out7c.txt")"
case "$CTX7C" in *RULES_MARKER_7C*) r=yes ;; *) r=no ;; esac
check "subagent: rules injected" "yes" "$r"
case "$CTX7C" in *STYLE_MARKER_7C*) r=leaked ;; *) r=absent ;; esac
check "subagent: output style NOT injected" "absent" "$r"
check "subagent: one block" "1" "$(printf '%s' "$CTX7C" | grep -c '<EXTREMELY_IMPORTANT>')"

# Subagent mode: rules missing -> exit 0, nothing on stdout, exact warning.
ROOT7D="$TMP_ROOT/subagent-no-rules"
make_root "$ROOT7D" "-" "-" "-"
"$ROOT7D/hooks/session-start.sh" subagent >"$TMP_ROOT/out7d.txt" 2>"$TMP_ROOT/err7d.txt"
RC7D=$?
check "subagent, rules missing: exit 0" "0" "$RC7D"
check_file "subagent, rules missing: stdout empty" "$TMP_ROOT/empty.txt" "$TMP_ROOT/out7d.txt"
printf 'session-start hook: %s/%s\n' "$ROOT7D" "$RULES_WARNING_TAIL" >"$TMP_ROOT/want7d.txt"
check_file "subagent, rules missing: stderr is exactly the warning" "$TMP_ROOT/want7d.txt" "$TMP_ROOT/err7d.txt"

# A partial read of the rules must not inject the fragment. Same construction as case 5b, and
# the same load-bearing marker names: the stub's RULES_MARKER_7E_TRUNC is a strict prefix of the
# fixture's RULES_MARKER_7E_TRUNCATED, so a stub that stops applying fails this case.
ROOT7E="$TMP_ROOT/rules-partial-read"
make_root "$ROOT7E" "CONTRACT_MARKER_7E" "STYLE_MARKER_7E" "RULES_MARKER_7E_TRUNCATED"
STUB_BIN_7E="$TMP_ROOT/stub-bin-7e"
mkdir -p "$STUB_BIN_7E"
cat > "$STUB_BIN_7E/cat" <<'STUB'
#!/bin/bash
case "$1" in
  *keep-it-simple.md) printf 'RULES_MARKER_7E_TRUNC'; exit 1 ;;
  *) exec /bin/cat "$@" ;;
esac
STUB
chmod +x "$STUB_BIN_7E/cat"
CLAUDE_CODE_EXECPATH="$VERSION_STUB" PATH="$STUB_BIN_7E:$PATH" "$ROOT7E/hooks/session-start.sh" >"$TMP_ROOT/out7e.txt" 2>"$TMP_ROOT/err7e.txt"
RC7E=$?
check "rules partial read: exit 0" "0" "$RC7E"
CTX7E="$(extract_context <"$TMP_ROOT/out7e.txt")"
case "$CTX7E" in *CONTRACT_MARKER_7E*) r=yes ;; *) r=no ;; esac
check "rules partial read: contract still injected" "yes" "$r"
case "$CTX7E" in *RULES_MARKER_7E_TRUNC*) r=leaked ;; *) r=suppressed ;; esac
check "rules partial read: fragment NOT injected" "suppressed" "$r"
check "rules partial read: two blocks" "2" "$(printf '%s' "$CTX7E" | grep -c '<EXTREMELY_IMPORTANT>')"
payload "" SessionStart "$(block_contract CONTRACT_MARKER_7E)\n\n$(block_style STYLE_MARKER_7E)" >"$TMP_ROOT/wantout7e.txt"
check_file "rules partial read: stdout is exactly the contract and style blocks" "$TMP_ROOT/wantout7e.txt" "$TMP_ROOT/out7e.txt"
printf 'session-start hook: %s/%s\n' "$ROOT7E" "$RULES_WARNING_TAIL" >"$TMP_ROOT/want7e.txt"
check_file "rules partial read: stderr is exactly the warning" "$TMP_ROOT/want7e.txt" "$TMP_ROOT/err7e.txt"

# --- Case 8: the real hook over the real plugin root ------------------------
# Runs the shipped hook against the shipped files in both modes: stdout must be one valid JSON
# document with the expected event name and the rules block in its context. The decode is strict
# UTF-8 and locale-independent: json.load on a text stdin would accept invalid bytes under a C locale.
for mode in session subagent; do
  if [[ "$mode" == "session" ]]; then
    "$HOOK_SCRIPT" >"$TMP_ROOT/real-$mode.txt" 2>"$TMP_ROOT/realerr-$mode.txt"
    want_event=SessionStart
  else
    "$HOOK_SCRIPT" subagent </dev/null >"$TMP_ROOT/real-$mode.txt" 2>"$TMP_ROOT/realerr-$mode.txt"
    want_event=SubagentStart
  fi
  RCREAL=$?
  check "real hook, $mode mode: exit 0" "0" "$RCREAL"
  check_file "real hook, $mode mode: stderr empty" "$TMP_ROOT/empty.txt" "$TMP_ROOT/realerr-$mode.txt"
  # Session mode's context spans several parts (FLOW-492); the rules block is in one of them.
  real_files=("$TMP_ROOT/real-$mode.txt")
  if [[ "$mode" == "session" ]]; then
    : >"$TMP_ROOT/realerr-session-rest.txt"
    real_rcs=""
    for n in 2 3 4; do
      "$HOOK_SCRIPT" session "$n" >"$TMP_ROOT/real-$mode-$n.txt" 2>>"$TMP_ROOT/realerr-session-rest.txt"
      real_rcs+="$? "
      real_files+=("$TMP_ROOT/real-$mode-$n.txt")
    done
    check "real hook, session mode: parts 2-4 exit 0" "0 0 0 " "$real_rcs"
    check_file "real hook, session mode: parts 2-4 stderr empty" "$TMP_ROOT/empty.txt" "$TMP_ROOT/realerr-session-rest.txt"
  fi
  got="$(python3 -I -c '
import json, sys
docs = []
for path in sys.argv[1:]:
    with open(path, "rb") as fh:
        raw = fh.read().decode("utf-8")
    if raw.strip():
        docs.append(json.loads(raw)["hookSpecificOutput"])
print(docs[0]["hookEventName"], any("<keep-it-simple>" in d["additionalContext"] for d in docs))' "${real_files[@]}" 2>&1)"
  check "real hook, $mode mode: valid JSON with the rules block" "$want_event True" "$got"
done

# --- Case 9: the subagent injection carries nothing task-specific ---------------
# The current-state researcher must not learn the plan at spawn (FLOW-449). Runs the shipped hook
# in subagent mode from a ticket worktree inside a workspace holding a plan, and checks that the
# plan's text, its directory and the ticket id are all absent from what it injects, while the rules
# block is still there (so an empty output cannot pass).
CANARY_WS="$TMP_ROOT/canary-ws"
CANARY_WT="$CANARY_WS/.worktrees/CANARY-77-plan"
mkdir -p "$CANARY_WS/docs/plans" "$CANARY_WT"
printf 'CANARY-PRD-9Z\n' >"$CANARY_WS/docs/plans/2026-01-01-canary-1-prd.md"
printf '{"hook_event_name":"SubagentStart","agent_type":"workflow:current-state-researcher","agent_id":"a1","cwd":"%s"}' \
  "$CANARY_WT" >"$TMP_ROOT/canary-in.json"
(cd "$CANARY_WT" && "$HOOK_SCRIPT" subagent <"$TMP_ROOT/canary-in.json" >"$TMP_ROOT/canary-out.txt" 2>"$TMP_ROOT/canary-err.txt")
check "subagent injection: exit 0" "0" "$?"
CTX9="$(cd "$CANARY_WT" && subagent_context_all "$HOOK_SCRIPT" <"$TMP_ROOT/canary-in.json")"
case "$CTX9" in *"<keep-it-simple>"*) r=yes ;; *) r=no ;; esac
check "subagent injection: rules block present" "yes" "$r"
# The canary checks read every part's raw stdout and stderr, and first show that the stream is the
# hook's own: each run exited 0 and the stream holds the rules block.
RAW9=""
RCS9=""
for n in 1 2 3 4; do
  RAW9+="$(cd "$CANARY_WT" && "$HOOK_SCRIPT" subagent "$n" <"$TMP_ROOT/canary-in.json" 2>&1)"
  RCS9+="$? "
done
check "subagent injection: every raw part run exits 0" "0 0 0 0 " "$RCS9"
case "$RAW9" in *"<keep-it-simple>"*) r=yes ;; *) r=no ;; esac
check "subagent injection: the raw stream holds the rules block" "yes" "$r"
for canary in CANARY-PRD-9Z CANARY-77 docs/plans; do
  case "$RAW9" in *"$canary"*) r=leaked ;; *) r=absent ;; esac
  check "subagent injection: $canary absent" "absent" "$r"
done

# --- Case 10: an in-process teammate is told its agent id; a sub-agent is not (FLOW-484) ---------
META10="$TMP_ROOT/s10/subagents"
mkdir -p "$META10"
jq -n '{taskKind: "in_process_teammate", name: "impl", agentType: "impl",
  spawnedAgentType: "workflow:implementer"}' >"$META10/agent-aimpl-0123456789abcdef.meta.json"
jq -n '{agentType: "workflow:researcher"}' >"$META10/agent-a0123456789abcdef0.meta.json"
start_payload() {
  jq -n --arg id "$1" --arg t "$TMP_ROOT/s10.jsonl" \
    '{hook_event_name: "SubagentStart", session_id: "s10", agent_id: $id, agent_type: "x", transcript_path: $t}'
}
start_payload aimpl-0123456789abcdef | "$HOOK_SCRIPT" subagent >"$TMP_ROOT/out10a.txt" 2>"$TMP_ROOT/err10a.txt"
check "teammate: exit 0" "0" "$?"
check_file "teammate: stderr empty" "$TMP_ROOT/empty.txt" "$TMP_ROOT/err10a.txt"
CTX10A="$(start_payload aimpl-0123456789abcdef | subagent_context_all "$HOOK_SCRIPT")"
EXPECTED_BLOCK10='<EXTREMELY_IMPORTANT>
Your agent id is aimpl-0123456789abcdef. You share your team lead'"'"'s session, so record your own workflow entry with it, before your first file edit:
  workflow-state record-entry --phase <phase> --key "<TICKET-ID>" --agent "aimpl-0123456789abcdef"
Never run workflow-state bypass, or a dashboard session command other than status, key or heartbeat: they change your team lead'"'"'s state.
Your hooks run in your team lead'"'"'s directory, not yours: give every command and file path in full, starting from your worktree.
Nothing tells you when a background command finishes unless it runs through one of these with your agent id:
  a test suite (waits its turn for the test lock):  test-lock --agent "aimpl-0123456789abcdef" -- <test command>
  anything else (no lock):                          agent-run --agent "aimpl-0123456789abcdef" -- <command>
To run in another directory, put the cd inside the command: test-lock --agent "aimpl-0123456789abcdef" -- bash -c '"'"'cd <dir> && <test command>'"'"'
When it finishes, a message tells you how it ended, even after your turn has ended. The Monitor tool is not available to you.
</EXTREMELY_IMPORTANT>'
printf '%s\n' "$CTX10A" | awk '/^<EXTREMELY_IMPORTANT>$/ { n++ } n == 1 { print } /^<\/EXTREMELY_IMPORTANT>$/ && n == 1 { exit }' \
  >"$TMP_ROOT/block10a.txt"
printf '%s\n' "$EXPECTED_BLOCK10" >"$TMP_ROOT/expected-block10.txt"
check_file "teammate: the agent id block is exactly the expected text" \
  "$TMP_ROOT/expected-block10.txt" "$TMP_ROOT/block10a.txt"
case "$CTX10A" in *"<keep-it-simple>"*) r=yes ;; *) r=no ;; esac
check "teammate: the rules block is still there" "yes" "$r"
check "teammate: four blocks (contract, output style, rules, agent id)" "4" "$(printf '%s' "$CTX10A" | grep -c '<EXTREMELY_IMPORTANT>')"
start_payload aimpl-0123456789abcdef | "$HOOK_SCRIPT" subagent >"$TMP_ROOT/out10b.txt" 2>/dev/null
check_file "teammate: the same text on every run" "$TMP_ROOT/out10a.txt" "$TMP_ROOT/out10b.txt"
start_payload a0123456789abcdef0 | "$HOOK_SCRIPT" subagent >"$TMP_ROOT/out10c.txt" 2>/dev/null
CTX10C="$(extract_context <"$TMP_ROOT/out10c.txt")"
check "sub-agent: one block, the rules only" "1" "$(printf '%s' "$CTX10C" | grep -c '<EXTREMELY_IMPORTANT>')"
case "$CTX10C" in *"agent id"*) r=leaked ;; *) r=absent ;; esac
check "sub-agent: not told an agent id" "absent" "$r"
case "$CTX10C" in *"<workflow-contract>"* | *"<output-style>"*) r=leaked ;; *) r=absent ;; esac
check "sub-agent: no contract or output style" "absent" "$r"

# --- Case 10b: a teammate gets the full rules, in order (FLOW-485) --------------------------------
# $1 = context, the parts joined. Prints yes when the six markers appear in the order the hook
# emits them: the agent id block first, so part 1 holds it.
in_order() {
  local rest="$1" marker
  for marker in "Your agent id is" 'test-lock --agent "' 'agent-run --agent "' "<workflow-contract>" "<output-style>" "<keep-it-simple>"; do
    case "$rest" in *"$marker"*) rest="${rest#*"$marker"}" ;; *) echo "no ($marker)"; return ;; esac
  done
  echo yes
}
check "teammate: id block and background forms, then contract, output style and rules, in order" "yes" \
  "$(in_order "$(start_payload aimpl-0123456789abcdef | subagent_context_all "$HOOK_SCRIPT")")"
# An agent with an id but no metadata and no team config can't be identified: treated the same.
check "unknown agent: the same five parts, in order" "yes" \
  "$(in_order "$(jq -n --arg t "$TMP_ROOT/none.jsonl" \
    '{hook_event_name: "SubagentStart", session_id: "s11", agent_id: "aunknown0123", agent_type: "x", transcript_path: $t}' \
    | subagent_context_all "$HOOK_SCRIPT")")"

# A missing contract degrades a teammate too: exit 0, output style, rules and id block, a warning.
ROOT11="$TMP_ROOT/teammate-no-contract"
make_root "$ROOT11" "-" "STYLE_MARKER_11" "RULES_MARKER_11"
mkdir -p "$ROOT11/hooks/lib"
cp "$(dirname "$HOOK_SCRIPT")/lib/actor.sh" "$ROOT11/hooks/lib/actor.sh"
start_payload aimpl-0123456789abcdef | "$ROOT11/hooks/session-start.sh" subagent >"$TMP_ROOT/out11c.txt" 2>"$TMP_ROOT/err11c.txt"
check "teammate, contract missing: exit 0" "0" "${PIPESTATUS[1]}"
printf 'session-start hook: %s/%s\n' "$ROOT11" "$CONTRACT_WARNING_TAIL" >"$TMP_ROOT/want11c.txt"
check_file "teammate, contract missing: stderr is exactly the contract warning" "$TMP_ROOT/want11c.txt" "$TMP_ROOT/err11c.txt"
CTX11C="$(start_payload aimpl-0123456789abcdef | subagent_context_all "$ROOT11/hooks/session-start.sh")"
case "$CTX11C" in *"Your agent id is"*STYLE_MARKER_11*RULES_MARKER_11*) r=yes ;; *) r=no ;; esac
check "teammate, contract missing: id block, style and rules in order" "yes" "$r"
check "teammate, contract missing: three blocks" "3" "$(printf '%s' "$CTX11C" | grep -c '<EXTREMELY_IMPORTANT>')"

# Pin, not a regression test: session mode is byte-identical to origin/main's hook on the same
# files.
if git -C "$(dirname "$HOOK_SCRIPT")" rev-parse --verify -q origin/main >/dev/null; then
  BASE_ROOT="$TMP_ROOT/base-root"
  mkdir -p "$BASE_ROOT/hooks" "$BASE_ROOT/skills"
  cp -R "$(dirname "$HOOK_SCRIPT")/../skills/workflow-guide" "$BASE_ROOT/skills/workflow-guide"
  cp -R "$(dirname "$HOOK_SCRIPT")/lib" "$BASE_ROOT/hooks/lib"
  git -C "$(dirname "$HOOK_SCRIPT")" show origin/main:hooks/session-start.sh >"$BASE_ROOT/hooks/session-start.sh"
  chmod +x "$BASE_ROOT/hooks/session-start.sh"
  cp "$HOOK_SCRIPT" "$BASE_ROOT/hooks/session-start-new.sh"
  "$BASE_ROOT/hooks/session-start.sh" >"$TMP_ROOT/base-out.txt" 2>/dev/null
  "$BASE_ROOT/hooks/session-start-new.sh" >"$TMP_ROOT/new-out.txt" 2>/dev/null
  check_file "session mode: stdout is byte-identical to origin/main's hook" "$TMP_ROOT/base-out.txt" "$TMP_ROOT/new-out.txt"
fi

# --- Case 11: the context goes out in parts, each under the hook cap (FLOW-492) ----------------
# Claude Code shows the model only a 2,000-character preview of a hook's additionalContext over
# 10,000 characters, so hooks.json runs the hook once per part. ONLY_CASE narrows a run to one
# sub-case (11a..11f).
want_case() { [[ -z "${ONLY_CASE:-}" || "$ONLY_CASE" == "$1" ]]; }
# part_len FILE: decoded additionalContext length.
part_len() {
  python3 -I -c '
import json, sys
with open(sys.argv[1], "rb") as fh:
    print(len(json.loads(fh.read().decode("utf-8"))["hookSpecificOutput"]["additionalContext"]))' "$1"
}
# part_units FILE: decoded additionalContext length in UTF-16 code units, the larger of the two
# lengths (code points, UTF-16 units) a cap could count for text outside the BMP.
part_units() {
  python3 -I -c '
import json, sys
with open(sys.argv[1], "rb") as fh:
    text = json.loads(fh.read().decode("utf-8"))["hookSpecificOutput"]["additionalContext"]
print(len(text.encode("utf-16-le")) // 2)' "$1"
}
# part_body FILE: the decoded context without the part header, no trailing newline added.
part_body() {
  python3 -I -c '
import json, sys
with open(sys.argv[1], "rb") as fh:
    c = json.loads(fh.read().decode("utf-8"))["hookSpecificOutput"]["additionalContext"]
if c.startswith("Workflow rules, part"):
    c = c.split("\n\n", 1)[1] if "\n\n" in c else ""
sys.stdout.write(c)' "$1"
}
# part_context FILE: the whole decoded context.
part_context() {
  python3 -I -c '
import json, sys
with open(sys.argv[1], "rb") as fh:
    sys.stdout.write(json.loads(fh.read().decode("utf-8"))["hookSpecificOutput"]["additionalContext"])' "$1"
}
# part_shape FILE: event | top-level keys | hookSpecificOutput keys | the part header, whole, or -.
part_shape() {
  python3 -I -c '
import json, sys
with open(sys.argv[1], "rb") as fh:
    doc = json.loads(fh.read().decode("utf-8"))
c = doc["hookSpecificOutput"]["additionalContext"]
header = c.split("\n\n", 1)[0] if c.startswith("Workflow rules, part") else "-"
print("|".join([doc["hookSpecificOutput"]["hookEventName"], ",".join(sorted(doc)),
                ",".join(sorted(doc["hookSpecificOutput"])), header]))' "$1"
}
# join_parts FILE...: the bodies of the non-empty parts, a newline between them.
join_parts() {
  python3 -I -c '
import json, sys
out = []
for path in sys.argv[1:]:
    with open(path, "rb") as fh:
        raw = fh.read().decode("utf-8")
    if not raw.strip():
        continue
    c = json.loads(raw)["hookSpecificOutput"]["additionalContext"]
    if c.startswith("Workflow rules, part"):
        c = c.split("\n\n", 1)[1]
    out.append(c)
sys.stdout.buffer.write("\n".join(out).encode("utf-8"))' "$@"
}
# header_of K N: the header of part K of N, one part per run.
header_of() { printf 'Workflow rules, part %d of %d. Read all %d parts as one text, in order.' "$1" "$2" "$2"; }
# run_parts ROOT MODE FIRST LAST PREFIX: runs the hook for each part into PREFIX-N.txt (stdout),
# PREFIX-N.err (stderr) and PREFIX-N.rc (exit status). PARTS_VERSION_CLI and PARTS_LOCALE override
# the version stub and the locale.
run_parts() {
  local root="$1" mode="$2" first="$3" last="$4" prefix="$5" n
  for n in $(seq "$first" "$last"); do
    LC_ALL="${PARTS_LOCALE:-${LC_ALL:-}}" CLAUDE_CODE_EXECPATH="${PARTS_VERSION_CLI:-$VERSION_STUB}" \
      "$root/hooks/session-start.sh" "$mode" "$n" </dev/null >"$prefix-$n.txt" 2>"$prefix-$n.err"
    printf '%s\n' "$?" >"$prefix-$n.rc"
  done
  return 0
}
# check_runs LABEL PREFIX FIRST LAST: every run exited 0 with nothing on stderr.
check_runs() {
  local label="$1" prefix="$2" first="$3" last="$4" n rcs="" want=""
  : >"$prefix-all.err"
  for n in $(seq "$first" "$last"); do
    rcs+="$(cat "$prefix-$n.rc") "
    want+="0 "
    cat "$prefix-$n.err" >>"$prefix-all.err"
  done
  check "$label: every run exits 0" "$want" "$rcs"
  check_file "$label: stderr is empty on every run" "$TMP_ROOT/empty.txt" "$prefix-all.err"
}
# check_shapes LABEL PREFIX N: parts 1..4 of an N-part context have the exact event, keys and header;
# a part past the end prints nothing.
check_shapes() {
  local label="$1" prefix="$2" total="$3" k want got
  for k in 1 2 3 4; do
    if (( k > total )); then
      check_file "$label: part $k prints nothing" "$TMP_ROOT/empty.txt" "$prefix-$k.txt"
      continue
    fi
    want="SessionStart|hookSpecificOutput|additionalContext,hookEventName|-"
    (( total > 1 )) && want="SessionStart|hookSpecificOutput|additionalContext,hookEventName|$(header_of "$k" "$total")"
    got="$(part_shape "$prefix-$k.txt")"
    check "$label: part $k event, keys and header" "$want" "$got"
  done
}
# count_parts PREFIX: how many of parts 1..4 printed anything.
count_parts() {
  local n count=0
  for n in 1 2 3 4; do
    [[ -s "$1-$n.txt" ]] && count=$((count + 1))
  done
  printf '%s' "$count"
}
# Prints a UTF-8 locale this host lists, by the name `locale -a` gives it (macOS spells it
# C.UTF-8, glibc C.utf8): C.UTF-8 or en_US.UTF-8 if listed, else any name ending in .utf-8 or .utf8.
# Under it bash counts characters, so a hook that measured the caller's locale would split differently
# than under C. Fails when the host lists none.
utf8_locale() {
  local candidate listed name lower
  listed="$(locale -a 2>/dev/null)"
  for candidate in c.utf-8 c.utf8 en_us.utf-8 en_us.utf8 ""; do
    while IFS= read -r name; do
      lower="$(printf '%s' "$name" | tr 'A-Z' 'a-z')"
      if [[ -n "$candidate" && "$lower" == "$candidate" ]] || [[ -z "$candidate" && ( "$lower" == *.utf-8 || "$lower" == *.utf8 ) ]]; then
        printf '%s' "$name"
        return 0
      fi
    done <<<"$listed"
  done
  return 1
}

REAL_ROOT="$(cd "$(dirname "$HOOK_SCRIPT")/.." && pwd)"
if want_case 11a; then
  if UTF8_LOCALE="$(utf8_locale)"; then r=yes; else r=no; UTF8_LOCALE=""; fi
  check "11a shipped files: a UTF-8 locale is available on this host" "yes" "$r"
  PARTS_LOCALE="$UTF8_LOCALE" run_parts "$REAL_ROOT" session 1 5 "$TMP_ROOT/p11a"
  check_runs "11a shipped files" "$TMP_ROOT/p11a" 1 5
  count="$(count_parts "$TMP_ROOT/p11a")"
  check_shapes "11a shipped files" "$TMP_ROOT/p11a" "$count"
  check_file "11a shipped files: part 5 prints nothing" "$TMP_ROOT/empty.txt" "$TMP_ROOT/p11a-5.txt"
  # The split does not depend on the caller's locale: every part is the same bytes under C.
  PARTS_LOCALE=C run_parts "$REAL_ROOT" session 1 5 "$TMP_ROOT/p11a-c"
  for n in 1 2 3 4 5; do
    check_file "11a shipped files: part $n is the same under the C locale" "$TMP_ROOT/p11a-$n.txt" "$TMP_ROOT/p11a-c-$n.txt"
  done
  maxlen=0
  for n in 1 2 3 4; do
    [[ -s "$TMP_ROOT/p11a-$n.txt" ]] || continue
    len="$(part_len "$TMP_ROOT/p11a-$n.txt")"
    (( len > maxlen )) && maxlen=$len
  done
  check "11a shipped files: no part over 9,500 characters" "ok" "$([[ "$maxlen" -gt 0 && "$maxlen" -le 9500 ]] && echo ok || echo "$maxlen")"
  join_parts "$TMP_ROOT"/p11a-{1,2,3,4}.txt >"$TMP_ROOT/joined11a.txt"
  check "11a shipped files: joined parts hold each file verbatim" "ok" "$(python3 -I -c '
import sys
with open(sys.argv[1], encoding="utf-8") as fh:
    joined = fh.read()
root = sys.argv[2] + "/skills/workflow-guide/"
missing = []
for name in ("contract.md", "output-style.md", "keep-it-simple.md"):
    with open(root + name, encoding="utf-8") as fh:
        if fh.read().rstrip("\n") not in joined:
            missing.append(name)
print("ok" if not missing else missing)' "$TMP_ROOT/joined11a.txt" "$REAL_ROOT")"
fi

if want_case 11b; then
  ROOT11B="$TMP_ROOT/split-exact"
  X="$(printf 'x%.0s' $(seq 1 2990))"
  CONTRACT11B=""
  for n in 1 2 3 4 5 6; do
    CONTRACT11B+="${CONTRACT11B:+$'\n\n'}$n. RULE_$n $X"
  done
  make_root "$ROOT11B" "$CONTRACT11B" "STYLE_MARKER_11B" "RULES_MARKER_11B"
  run_parts "$ROOT11B" session 1 4 "$TMP_ROOT/p11b"
  check_runs "11b exact split" "$TMP_ROOT/p11b" 1 4
  # Six rules of about 3,000 characters, two to a part, plus the style and rules blocks: three parts.
  check_shapes "11b exact split" "$TMP_ROOT/p11b" 3
  starts_with_x=no
  for n in 1 2 3; do
    [[ "$(part_body "$TMP_ROOT/p11b-$n.txt" | head -c 1)" == x ]] && starts_with_x=yes
  done
  join_parts "$TMP_ROOT"/p11b-{1,2,3,4}.txt >"$TMP_ROOT/joined11b.txt"
  raw11b="$(block_contract "$CONTRACT11B")"$'\n\n'"$(block_style STYLE_MARKER_11B)"$'\n\n'"$(block_rules RULES_MARKER_11B)"
  printf '%s' "${raw11b//\\n/$'\n'}" >"$TMP_ROOT/want11b.txt"
  check_file "11b exact split: the parts joined are the raw context" "$TMP_ROOT/want11b.txt" "$TMP_ROOT/joined11b.txt"
  check "11b exact split: no part starts mid-rule" "no" "$starts_with_x"
fi

if want_case 11c; then
  # More than four parts' worth of rules: part 4 names the files to read, and nothing is written.
  Y="$(printf 'y%.0s' $(seq 1 1000))"
  BIG11C=""
  for n in $(seq 1 50); do
    BIG11C+="${BIG11C:+$'\n\n'}${n}P$Y"
  done
  DATA11C="$TMP_ROOT/data11c"
  TMPDIR11C="$TMP_ROOT/tmpdir11c"
  mkdir -p "$DATA11C" "$TMPDIR11C"
  ROOT11C="$TMP_ROOT/split-overflow"
  make_root "$ROOT11C" "$BIG11C" "STYLE_MARKER_11C" "RULES_MARKER_11C"
  CLAUDE_PLUGIN_DATA="$DATA11C" TMPDIR="$TMPDIR11C" run_parts "$ROOT11C" session 1 4 "$TMP_ROOT/p11c"
  check_runs "11c overflow" "$TMP_ROOT/p11c" 1 4
  for k in 1 2 3; do
    check "11c overflow: part $k event, keys and header" \
      "SessionStart|hookSpecificOutput|additionalContext,hookEventName|$(header_of "$k" 4)" "$(part_shape "$TMP_ROOT/p11c-$k.txt")"
  done
  WG11C="$ROOT11C/skills/workflow-guide"
  check "11c overflow: part 4 event, keys and the whole message" \
    "SessionStart|hookSpecificOutput|additionalContext,hookEventName|Workflow rules, part 4 of 4. The rules continue past what this hook can show. Before anything else, read these files in full with the Read tool: $WG11C/contract.md, $WG11C/output-style.md, $WG11C/keep-it-simple.md." \
    "$(part_shape "$TMP_ROOT/p11c-4.txt")"
  maxlen=0
  for n in 1 2 3; do
    len="$(part_len "$TMP_ROOT/p11c-$n.txt")"
    (( len > maxlen )) && maxlen=$len
  done
  check "11c overflow: parts 1-3 are at most 9,500 characters" "ok" "$([[ "$maxlen" -gt 0 && "$maxlen" -le 9500 ]] && echo ok || echo "$maxlen")"
  check "11c overflow: the hook wrote no file" "" "$(find "$DATA11C" "$TMPDIR11C" -type f)"

  # Text that comes from no file survives the overflow: the version warning in session mode.
  STUB11C="$TMP_ROOT/claude-stub-old-11c"
  printf '#!/bin/bash\necho "2.1.100 (Claude Code)"\n' >"$STUB11C"
  chmod +x "$STUB11C"
  PARTS_VERSION_CLI="$STUB11C" run_parts "$ROOT11C" session 4 4 "$TMP_ROOT/p11c-warn"
  check_runs "11c overflow, version warning" "$TMP_ROOT/p11c-warn" 4 4
  check "11c overflow: part 4 carries the version warning after the file list" \
    "Workflow rules, part 4 of 4. The rules continue past what this hook can show. Before anything else, read these files in full with the Read tool: $WG11C/contract.md, $WG11C/output-style.md, $WG11C/keep-it-simple.md.

This workflow plugin needs Claude Code 2.1.290 or newer, and this session runs 2.1.100. Until Claude Code is updated, a released board answer will not wake this session: check the board yourself with \`dashboard answers\`." \
    "$(part_context "$TMP_ROOT/p11c-warn-4.txt")"

  # Subagent mode names only the file it injects.
  ROOT11C2="$TMP_ROOT/split-overflow-subagent"
  make_root "$ROOT11C2" "-" "-" "$BIG11C"
  cp -R "$REAL_ROOT/hooks/lib" "$ROOT11C2/hooks/lib"
  run_parts "$ROOT11C2" subagent 4 4 "$TMP_ROOT/p11c-sub"
  check_runs "11c overflow, subagent" "$TMP_ROOT/p11c-sub" 4 4
  check "11c overflow: subagent part 4 names only the rules file" \
    "SubagentStart|hookSpecificOutput|additionalContext,hookEventName|Workflow rules, part 4 of 4. The rules continue past what this hook can show. Before anything else, read these files in full with the Read tool: $ROOT11C2/skills/workflow-guide/keep-it-simple.md." \
    "$(part_shape "$TMP_ROOT/p11c-sub-4.txt")"
  # An in-process teammate's agent id block is the first thing in part 1, so an overflow loses
  # nothing of it: part 4 names the rule files a teammate carries, the contract and output style
  # among them, and has no id block of its own.
  ROOT11C3="$TMP_ROOT/split-overflow-teammate"
  make_root "$ROOT11C3" "$BIG11C" "STYLE_MARKER_11C3" "RULES_MARKER_11C3"
  cp -R "$REAL_ROOT/hooks/lib" "$ROOT11C3/hooks/lib"
  for n in 1 4; do
    start_payload aimpl-0123456789abcdef | "$ROOT11C3/hooks/session-start.sh" subagent "$n" >"$TMP_ROOT/p11c-id-$n.txt" 2>"$TMP_ROOT/p11c-id-$n.err"
    printf '%s\n' "$?" >"$TMP_ROOT/p11c-id-$n.rc"
  done
  check_runs "11c overflow, agent id" "$TMP_ROOT/p11c-id" 4 4
  check_runs "11c overflow, agent id part 1" "$TMP_ROOT/p11c-id" 1 1
  WG11C3="$ROOT11C3/skills/workflow-guide"
  check "11c overflow: teammate part 4 names the rule files and nothing else" \
    "Workflow rules, part 4 of 4. The rules continue past what this hook can show. Before anything else, read these files in full with the Read tool: $WG11C3/contract.md, $WG11C3/output-style.md, $WG11C3/keep-it-simple.md." \
    "$(part_context "$TMP_ROOT/p11c-id-4.txt")"
  check "11c overflow: teammate part 1 opens with the agent id block" "$(header_of 1 4)

$EXPECTED_BLOCK10" \
    "$(part_context "$TMP_ROOT/p11c-id-1.txt" | head -n "$(( $(printf '%s\n' "$EXPECTED_BLOCK10" | wc -l) + 2 ))")"
fi

if want_case 11d; then
  STUB11D="$TMP_ROOT/claude-stub-old-11d"
  printf '#!/bin/bash\necho "2.1.100 (Claude Code)"\n' >"$STUB11D"
  chmod +x "$STUB11D"
  PARTS_VERSION_CLI="$STUB11D" run_parts "$REAL_ROOT" session 1 5 "$TMP_ROOT/p11d"
  check_runs "11d systemMessage" "$TMP_ROOT/p11d" 1 5
  has_system_message <"$TMP_ROOT/p11d-1.txt"; check "11d systemMessage: part 1 has it" "0" "$?"
  has_system_message <"$TMP_ROOT/p11d-2.txt"; check "11d systemMessage: part 2 does not" "1" "$?"
  check "11d systemMessage: part 1 keys" \
    "SessionStart|hookSpecificOutput,systemMessage|additionalContext,hookEventName|$(header_of 1 "$(count_parts "$TMP_ROOT/p11d")")" \
    "$(part_shape "$TMP_ROOT/p11d-1.txt")"
fi

if want_case 11e; then
  for arg in 0 x 01 -1; do
    CLAUDE_CODE_EXECPATH="$VERSION_STUB" "$HOOK_SCRIPT" session "$arg" >"$TMP_ROOT/out11e.txt" 2>"$TMP_ROOT/err11e.txt"
    check "11e bad part '$arg': exit 1" "1" "$?"
    check_file "11e bad part '$arg': stdout empty" "$TMP_ROOT/empty.txt" "$TMP_ROOT/out11e.txt"
    printf "session-start hook: part must be a positive integer, got '%s'\n" "$arg" >"$TMP_ROOT/want11e.txt"
    check_file "11e bad part '$arg': stderr is exactly the message" "$TMP_ROOT/want11e.txt" "$TMP_ROOT/err11e.txt"
  done
  CLAUDE_CODE_EXECPATH="$VERSION_STUB" "$HOOK_SCRIPT" session >"$TMP_ROOT/bare11e.txt" 2>"$TMP_ROOT/bare11e.err"
  check "11e bare call: exit 0" "0" "$?"
  CLAUDE_CODE_EXECPATH="$VERSION_STUB" "$HOOK_SCRIPT" session "" >"$TMP_ROOT/empty-arg11e.txt" 2>"$TMP_ROOT/empty-arg11e.err"
  check "11e empty part: exit 0" "0" "$?"
  check_file "11e empty part: stdout is part 1's" "$TMP_ROOT/bare11e.txt" "$TMP_ROOT/empty-arg11e.txt"
  check_file "11e empty part: stderr empty" "$TMP_ROOT/empty.txt" "$TMP_ROOT/empty-arg11e.err"
  check_file "11e bare call: stderr empty" "$TMP_ROOT/empty.txt" "$TMP_ROOT/bare11e.err"
fi

if want_case 11f; then
  # Each supplementary-plane character is one code point, four bytes and two UTF-16 units. Twelve
  # lines of 500 of them hold fewer characters than the part limit, so a hook counting characters
  # would keep them in one part, but more than 10,000 UTF-16 units, so that part would be over.
  ROOT11F="$TMP_ROOT/split-emoji"
  EMOJI11F="$(printf '\xf0\x9f\x98\x80%.0s' $(seq 1 500))"
  CONTRACT11F=""
  for n in $(seq 1 12); do
    CONTRACT11F+="${CONTRACT11F:+$'\n\n'}${n}P $EMOJI11F"
  done
  make_root "$ROOT11F" "$CONTRACT11F" "STYLE_MARKER_11F" "RULES_MARKER_11F"
  if UTF8_LOCALE="$(utf8_locale)"; then r=yes; else r=no; UTF8_LOCALE=""; fi
  check "11f supplementary plane: a UTF-8 locale is available on this host" "yes" "$r"
  PARTS_LOCALE="$UTF8_LOCALE" run_parts "$ROOT11F" session 1 5 "$TMP_ROOT/p11f"
  check_runs "11f supplementary plane" "$TMP_ROOT/p11f" 1 5
  maxunits=0
  for n in 1 2 3 4; do
    [[ -s "$TMP_ROOT/p11f-$n.txt" ]] || continue
    units="$(part_units "$TMP_ROOT/p11f-$n.txt")"
    (( units > maxunits )) && maxunits=$units
  done
  check "11f supplementary plane: no part over 10,000 UTF-16 units" "ok" "$([[ "$maxunits" -gt 0 && "$maxunits" -le 10000 ]] && echo ok || echo "$maxunits")"
  check_file "11f supplementary plane: part 5 prints nothing" "$TMP_ROOT/empty.txt" "$TMP_ROOT/p11f-5.txt"
  join_parts "$TMP_ROOT"/p11f-{1,2,3,4}.txt >"$TMP_ROOT/joined11f.txt"
  raw11f="$(block_contract "$CONTRACT11F")"$'\n\n'"$(block_style STYLE_MARKER_11F)"$'\n\n'"$(block_rules RULES_MARKER_11F)"
  printf '%s' "${raw11f//\\n/$'\n'}" >"$TMP_ROOT/want11f.txt"
  check_file "11f supplementary plane: the parts joined are the raw context" "$TMP_ROOT/want11f.txt" "$TMP_ROOT/joined11f.txt"
fi

# --- Summary ---------------------------------------------------------------
echo
echo "=== Results: $PASS passed, $FAIL failed ==="
[[ "$FAIL" -eq 0 ]]
