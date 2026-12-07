#!/bin/bash
# Test script for tools/it2-shim/it2 (FLOW-494).
# Puts the shim ahead of a fake it2 that saves its arguments, one per line, and drives the shim the
# way Claude Code's iTerm2 backend calls it2: `session run [-s <pane>] <command>`.

set -uo pipefail

SHIM="$(cd "$(dirname "$0")/.." && pwd)/tools/it2-shim/it2"
SHIM_DIR="$(dirname "$SHIM")"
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

FAKE_DIR="$TMP_ROOT/fake"
ARGS_FILE="$TMP_ROOT/args"
SHIM_TMP="$TMP_ROOT/tmp"
mkdir -p "$FAKE_DIR" "$SHIM_TMP"
cat > "$FAKE_DIR/it2" <<EOF
#!/bin/bash
printf '%s\n' "\$@" > "$ARGS_FILE"
exit "\${FAKE_EXIT:-0}"
EOF
chmod +x "$FAKE_DIR/it2"

# Runs the shim with the fake it2 next on PATH, its exit status in RC.
run_shim() {
  PATH="$SHIM_DIR:$FAKE_DIR:/usr/bin:/bin" TMPDIR="$SHIM_TMP" "$SHIM" "$@"
  RC=$?
}

# Sets CMD to a command of exactly <n> bytes that writes FILL a's to $TMP_ROOT/out when run.
make_command() {
  local n="$1" prefix="printf %s '" suffix="' > '$TMP_ROOT/out'"
  FILL=$((n - ${#prefix} - ${#suffix}))
  CMD="$prefix$(head -c "$FILL" /dev/zero | tr '\0' a)$suffix"
}

run_shim session run -s pane-1 "echo hi"
check "a short session run: exits 0" "0" "$RC"
check "a short session run reaches it2 unchanged" "$(printf '%s\n' session run -s pane-1 "echo hi")" "$(cat "$ARGS_FILE")"

run_shim session list
check "a call that is not session run reaches it2 unchanged" "$(printf '%s\n' session list)" "$(cat "$ARGS_FILE")"

FAKE_EXIT=3 run_shim session list
check "it2's exit status comes back through the shim" "3" "$RC"

make_command 900
check "the at-limit command is 900 bytes" "900" "$(printf '%s' "$CMD" | wc -c | tr -d ' ')"
run_shim session run -s pane-1 "$CMD"
check "a 900-byte session run reaches it2 unchanged" "$(printf '%s\n' session run -s pane-1 "$CMD")" "$(cat "$ARGS_FILE")"

make_command 1500
run_shim session run -s pane-1 "$CMD"
check "a long session run: exits 0" "0" "$RC"
GOT=()
while IFS= read -r line; do GOT+=("$line"); done < "$ARGS_FILE"
check "a long session run keeps its options" "session run -s pane-1" "${GOT[*]:0:4}"
check "a long session run still passes one command" "5" "${#GOT[@]}"
TYPED="${GOT[4]:-}"
FILE=""
if [[ "$TYPED" =~ ^sh\ \'([^\']+)\'$ ]]; then FILE="${BASH_REMATCH[1]}"; fi
check "the typed command is sh '<file>' in the shim's TMPDIR" "$SHIM_TMP" "$(dirname "$FILE")"
check "the saved file is readable by its owner only" "-rw-------" "$(ls -l "$FILE" | cut -c1-10)"
bash -c "$TYPED"
check "running the typed command runs the original command" "$(head -c "$FILL" /dev/zero | tr '\0' a)" "$(cat "$TMP_ROOT/out")"
[[ ! -e "$FILE" ]]
check "running the typed command deletes the saved file" "0" "$?"

QUOTE_TMP="$TMP_ROOT/q'x"
mkdir -p "$QUOTE_TMP"
make_command 1500
rm -f "$TMP_ROOT/out" "$ARGS_FILE"
PATH="$SHIM_DIR:$FAKE_DIR:/usr/bin:/bin" TMPDIR="$QUOTE_TMP" "$SHIM" session run -s pane-1 "$CMD"
check "a long session run in a TMPDIR holding a quote: exits 0" "0" "$?"
TYPED="$(tail -n 1 "$ARGS_FILE")"
bash -c "$TYPED"
check "the typed command for a path holding a quote runs the original command" "$(head -c "$FILL" /dev/zero | tr '\0' a)" "$(cat "$TMP_ROOT/out")"
check "the typed command for a path holding a quote deletes the saved file" "" "$(ls -A "$QUOTE_TMP")"

# Asserts a run's stdout and stderr files hold exactly the expected bytes.
check_streams() {
  local label="$1" expected_err="$2" out="$3" err="$4"
  printf '%s\n' "$expected_err" > "$TMP_ROOT/expected-err"
  cmp -s "$TMP_ROOT/expected-err" "$err"
  check "$label: stderr is exactly the message" "0" "$?"
  [[ ! -s "$out" ]]
  check "$label: stdout is empty" "0" "$?"
}

# The shim's PATH holds only the tools it runs before exiting, so no real it2 on this host is found.
BARE_DIR="$TMP_ROOT/bare"
mkdir -p "$BARE_DIR"
for tool in bash env dirname; do ln -s "$(command -v "$tool")" "$BARE_DIR/$tool"; done
PATH="$SHIM_DIR:$BARE_DIR" "$SHIM" session list > "$TMP_ROOT/out-1" 2> "$TMP_ROOT/err-1"
check "with no other it2 on PATH: exits 127" "127" "$?"
check_streams "with no other it2 on PATH" "it2 shim: no other it2 on PATH" "$TMP_ROOT/out-1" "$TMP_ROOT/err-1"

make_command 1500
rm -f "$ARGS_FILE"
PATH="$SHIM_DIR:$FAKE_DIR:/usr/bin:/bin" TMPDIR="$TMP_ROOT/no-such-dir" "$SHIM" session run -s pane-1 "$CMD" > "$TMP_ROOT/out-2" 2> "$TMP_ROOT/err-2"
check "a long session run whose save fails: exits 1" "1" "$?"
check_streams "a long session run whose save fails" "it2 shim: could not save the launch command to a temp file" "$TMP_ROOT/out-2" "$TMP_ROOT/err-2"
[[ ! -e "$ARGS_FILE" ]]
check "a long session run whose save fails never calls it2" "0" "$?"

echo ""
echo "Results: $PASS passed, $FAIL failed"
[[ "$FAIL" -eq 0 ]]
