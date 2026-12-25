#!/usr/bin/env bash
# Tests bin/test-lock (FLOW-420): agents run by one user take turns running tests.
#
# Every case sets TEST_LOCK_ROOT to its own temp dir, so it exercises the real directory creation and
# ownership check without touching this user's real lock, and neither waits on nor blocks another
# agent's tests. TEST_LOCK_HELD is cleared first: this suite itself normally runs under test-lock, and
# an inherited TEST_LOCK_HELD would make every case below skip the lock entirely and pass without
# testing it.
#
# Each platform exercises only its own locker: flock on Linux (CI), /usr/bin/lockf on macOS.
#
# A channel (stdout, stderr) is compared as raw bytes: each is written to a file and compared with
# cmp, so a missing or extra trailing newline fails.

set -uo pipefail
unset TEST_LOCK_HELD CLAUDE_CODE_SESSION_ID TEST_LOCK_ROOT TEST_LOCK_LONG_SECONDS TEST_LOCK_DASHBOARD TEST_LOCK_MAILBOX TEST_LOCK_SEEN_SECONDS

TEST_LOCK="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")/.." && pwd)/bin/test-lock"
AGENT_RUN="$(dirname "$TEST_LOCK")/agent-run"
TMP_ROOT="$(mktemp -d)"
LOCK_DIR_NAME="claude-agent-tests-$(id -u)"
PASS=0
FAIL=0
# A command that runs until the file it is given exists.
UNTIL_FILE='while [ ! -e "$1" ]; do sleep 0.1; done'

main() {
    trap cleanup EXIT

    # A run with a session id starts a watcher that calls the board. A case with no stub of its own
    # gets this one, which says there is no board, so none reaches a real one.
    printf '#!/usr/bin/env bash\nexit 3\n' > "${TMP_ROOT}/no-board"
    chmod +x "${TMP_ROOT}/no-board"
    export TEST_LOCK_DASHBOARD="${TMP_ROOT}/no-board"

    case_free_lock_runs_the_command
    case_second_run_waits_for_the_first
    case_waiting_run_uses_no_cpu
    case_unrunnable_python3_still_waits
    case_killed_holder_frees_the_lock
    case_terminating_test_lock_stops_the_command
    case_interrupting_test_lock_stops_the_command
    case_sends_no_heartbeat
    case_long_hold_is_flagged_once
    case_long_command_still_posts_a_note
    case_refused_note_is_reported
    case_short_run_is_not_flagged
    case_killed_test_lock_stops_the_long_watch
    case_nested_call_runs_directly
    case_status_names_the_holder
    case_stdin_reaches_the_command
    case_unrunnable_command_exits_like_a_shell
    case_unopenable_lock_runs_unlocked
    case_symlinked_lock_dir_runs_unlocked
    case_failed_wait_keeps_the_holder_record
    case_unlocked_run_is_not_flagged
    case_usage_errors
    case_bad_seconds_are_refused
    case_agent_run_never_takes_the_lock
    case_agent_run_ignores_the_long_setting
    case_agent_run_refusals
    case_agent_run_is_recorded
    case_agent_run_finish_is_recorded_after_the_lock_is_released
    case_agent_run_without_the_lock_is_recorded
    case_agent_run_without_a_session_runs_unrecorded
    case_agent_run_start_refused_runs_unrecorded
    case_agent_with_a_bad_id_is_refused
    case_run_without_agent_records_nothing
    case_board_follows_a_waiting_run
    case_board_joins_a_run_that_has_the_lock
    case_board_never_sees_a_short_run
    case_board_finishes_a_killed_run
    case_slow_board_does_not_keep_the_lock
    case_slow_board_does_not_keep_the_output_open
    case_no_board_stops_the_watcher
    case_failed_finish_is_sent_again
    case_failed_seen_joins_again
    case_runs_that_never_queue_are_not_shown
    case_run_that_loses_its_wait_leaves_the_line
    case_board_gets_the_agent_and_a_command_of_two_lines
    case_bad_seen_setting_is_ignored
    case_clock_set_back_keeps_the_run_in_line
    case_board_puts_a_pane_teammates_run_on_its_leads_node

    wait_for "no run or watcher is left" 40 process_gone "$TEST_LOCK"

    echo "test-lock: ${PASS} passed, ${FAIL} failed"
    [[ ${FAIL} -eq 0 ]]
}

case_free_lock_runs_the_command() {
    local dir="${TMP_ROOT}/free" rc
    mkdir -p "$dir"
    TEST_LOCK_ROOT="$dir" "$TEST_LOCK" -- bash -c 'echo "$TEST_LOCK_HELD" > "$1"; echo out; exit 7' _ "${dir}/held" >"${dir}/out" 2>"${dir}/err"
    rc=$?
    check "free: exits with the command's exit code" "7" "$rc"
    printf 'out\n' > "${dir}/out.expected"
    same_bytes "free: stdout is the command's, byte for byte" "${dir}/out.expected" "${dir}/out"
    printf 'test-lock: lock free — running\ntest-lock: released after Ns, exit 7\n' > "${dir}/err.expected"
    normalise < "${dir}/err" > "${dir}/err.normalised"
    same_bytes "free: stderr is the lock's transcript" "${dir}/err.expected" "${dir}/err.normalised"
    check "free: sets TEST_LOCK_HELD for the command" "1" "$(cat "${dir}/held")"
    check "free: creates the lock directory private to the user" "drwx------" "$(ls -ld "${dir}/${LOCK_DIR_NAME}" | cut -c1-10)"
}

case_second_run_waits_for_the_first() {
    local dir="${TMP_ROOT}/serial" log a_pid
    mkdir -p "$dir"
    log="${dir}/order"
    TEST_LOCK_ROOT="$dir" "$TEST_LOCK" -- bash -c 'echo a-start >> "$1"; sleep 3; echo a-end >> "$1"' _ "$log" 2>/dev/null &
    a_pid=$!
    track "$a_pid"
    wait_for "serial: first run started" 30 test -s "$log" || return
    TEST_LOCK_ROOT="$dir" "$TEST_LOCK" -- bash -c 'echo b >> "$1"' _ "$log" >"${dir}/b-out" 2>"${dir}/b-err"
    check "serial: second run exits 0" "0" "$?"
    wait "$a_pid"
    check "serial: second run ran only after the first finished" "a-start a-end b" "$(tr '\n' ' ' < "$log" | sed 's/ $//')"
    same_bytes "serial: second run prints nothing on stdout" /dev/null "${dir}/b-out"
    printf 'test-lock: waiting — held by %s running `bash -c echo a-start >> "$1"; sleep 3; echo a-end >> "$1" _ %s` (pid N) since TIME\ntest-lock: acquired after Ns — running\ntest-lock: released after Ns, exit 0\n' "$PWD" "$log" > "${dir}/b-err.expected"
    normalise < "${dir}/b-err" > "${dir}/b-err.normalised"
    same_bytes "serial: second run's transcript names the holder, then the turn" "${dir}/b-err.expected" "${dir}/b-err.normalised"
}

# A run waiting its turn must sleep in the kernel, not spin: some waits run an hour, and every waiting
# agent burning a core for all of it starves the run that holds the lock.
case_waiting_run_uses_no_cpu() {
    local dir="${TMP_ROOT}/idle-wait" a_pid b_pid cpu
    mkdir -p "$dir"
    TEST_LOCK_ROOT="$dir" "$TEST_LOCK" -- bash -c 'touch "$1"; sleep 8' _ "${dir}/a-started" 2>/dev/null &
    a_pid=$!
    track "$a_pid"
    wait_for "idle wait: holder started" 30 test -e "${dir}/a-started" || return
    TEST_LOCK_ROOT="$dir" "$TEST_LOCK" -- true 2>"${dir}/b-err" &
    b_pid=$!
    track "$b_pid"
    wait_for "idle wait: second run is waiting" 30 grep -q waiting "${dir}/b-err" || return
    sleep 3
    if cpu="$(tree_cpu_centiseconds "$b_pid")"; then
        check "idle wait: a waiting run spends under 0.5s of CPU in 3s" "under 50" \
            "$(if ((cpu < 50)); then echo "under 50"; else echo "${cpu} centiseconds"; fi)"
    else
        check "idle wait: a waiting run spends under 0.5s of CPU in 3s" "under 50" "unmeasured: ${cpu}"
    fi
    wait "$a_pid"
    wait "$b_pid"
}

# A python3 on PATH that cannot run (a version-manager shim with no version selected, the Command Line
# Tools stub) must not turn a contended wait into an unlocked run.
case_unrunnable_python3_still_waits() {
    local dir="${TMP_ROOT}/broken-python" log a_pid
    mkdir -p "${dir}/bin"
    log="${dir}/order"
    printf '#!/bin/sh\necho "stub python3: no version selected" >&2\nexit 127\n' > "${dir}/bin/python3"
    chmod +x "${dir}/bin/python3"
    TEST_LOCK_ROOT="$dir" "$TEST_LOCK" -- bash -c 'echo a-start >> "$1"; sleep 3; echo a-end >> "$1"' _ "$log" 2>/dev/null &
    a_pid=$!
    track "$a_pid"
    wait_for "broken python3: first run started" 30 test -s "$log" || return
    PATH="${dir}/bin:${PATH}" TEST_LOCK_ROOT="$dir" "$TEST_LOCK" -- bash -c 'echo b >> "$1"' _ "$log" >"${dir}/b-out" 2>"${dir}/b-err"
    check "broken python3: second run exits 0" "0" "$?"
    wait "$a_pid"
    check "broken python3: second run ran only after the first finished" "a-start a-end b" "$(tr '\n' ' ' < "$log" | sed 's/ $//')"
    printf 'test-lock: waiting — held by %s running `bash -c echo a-start >> "$1"; sleep 3; echo a-end >> "$1" _ %s` (pid N) since TIME\ntest-lock: acquired after Ns — running\ntest-lock: released after Ns, exit 0\n' "$PWD" "$log" > "${dir}/b-err.expected"
    normalise < "${dir}/b-err" > "${dir}/b-err.normalised"
    same_bytes "broken python3: transcript holds only test-lock's own lines" "${dir}/b-err.expected" "${dir}/b-err.normalised"
}

case_killed_holder_frees_the_lock() {
    local dir="${TMP_ROOT}/killed" a_pid
    mkdir -p "$dir"
    write_worker "${dir}/worker.sh" "${dir}/started"
    TEST_LOCK_ROOT="$dir" "$TEST_LOCK" -- "${dir}/worker.sh" 2>/dev/null &
    a_pid=$!
    track "$a_pid"
    wait_for "killed: holder's command started" 30 test -e "${dir}/started" || return
    kill -KILL "$a_pid"
    wait "$a_pid" 2>/dev/null
    # The worker is still alive, and it must not be holding the lock: it never inherited fd 9.
    (TEST_LOCK_ROOT="$dir" "$TEST_LOCK" -- true 2>/dev/null; echo "$?" > "${dir}/next-rc") &
    wait_for "killed: next run got the lock" 30 test -s "${dir}/next-rc" || return
    check "killed: next run ran its command" "0" "$(cat "${dir}/next-rc")"
}

case_terminating_test_lock_stops_the_command() {
    local dir="${TMP_ROOT}/term" a_pid rc
    mkdir -p "$dir"
    write_worker "${dir}/worker.sh" "${dir}/started"
    TEST_LOCK_ROOT="$dir" "$TEST_LOCK" -- "${dir}/worker.sh" >"${dir}/out" 2>"${dir}/err" &
    a_pid=$!
    track "$a_pid"
    wait_for "term: command started" 30 test -e "${dir}/started" || return
    kill -TERM "$a_pid"
    wait "$a_pid"
    rc=$?
    wait_for "term: command is gone" 30 no_process_matching "${dir}/worker.sh"
    check "term: exits with the command's exit code" "143" "$rc"
    same_bytes "term: prints nothing on stdout" /dev/null "${dir}/out"
    printf 'test-lock: lock free — running\ntest-lock: released after Ns, exit 143\n' > "${dir}/err.expected"
    normalise < "${dir}/err" > "${dir}/err.normalised"
    same_bytes "term: stderr is the lock's transcript" "${dir}/err.expected" "${dir}/err.normalised"
}

case_interrupting_test_lock_stops_the_command() {
    local dir="${TMP_ROOT}/int" a_pid rc
    mkdir -p "$dir"
    write_perl_worker "${dir}/worker.sh" "${dir}/started" "${dir}/pid"
    # A background job starts with SIGINT ignored, and test-lock inherits that unless it is restored.
    perl -e '$SIG{INT}=$SIG{QUIT}="DEFAULT"; exec @ARGV' env TEST_LOCK_ROOT="$dir" "$TEST_LOCK" -- "${dir}/worker.sh" 2>/dev/null &
    a_pid=$!
    track "$a_pid"
    wait_for "int: command started" 30 test -e "${dir}/started" || return
    kill -INT "$a_pid"
    wait_for "int: test-lock exited" 30 no_process "$a_pid" || return
    wait "$a_pid"
    rc=$?
    wait_for "int: command is gone" 30 no_process "$(cat "${dir}/pid")"
    check "int: exits 130" "130" "$rc"
}

# TEST_LOCK_BEAT_SECONDS set an earlier release's heartbeat interval; at 1 a heartbeat would land
# within this case's few seconds of waiting and running.
case_sends_no_heartbeat() {
    local dir="${TMP_ROOT}/no-heartbeat" a_pid
    mkdir -p "$dir"
    write_dashboard_stub "${dir}/dashboard" "${dir}/calls" "${dir}/running"
    TEST_LOCK_ROOT="$dir" "$TEST_LOCK" -- bash -c 'touch "$1"; sleep 4' _ "${dir}/a-started" 2>/dev/null &
    a_pid=$!
    track "$a_pid"
    wait_for "no heartbeat: holder started" 30 test -e "${dir}/a-started" || return
    CLAUDE_CODE_SESSION_ID=sess-b TEST_LOCK_BEAT_SECONDS=1 TEST_LOCK_DASHBOARD="${dir}/dashboard" \
        TEST_LOCK_ROOT="$dir" "$TEST_LOCK" -- bash -c 'touch "$1"; sleep 3' _ "${dir}/running" 2>"${dir}/err"
    check "no heartbeat: the run exits 0" "0" "$?"
    wait "$a_pid"
    check "no heartbeat: the run waited for the lock" "1" "$(grep -c 'test-lock: waiting' "${dir}/err")"
    check "no heartbeat: the run had the lock" "1" "$(grep -c 'test-lock: acquired after' "${dir}/err")"
    check "no heartbeat: no heartbeat or note is posted" "absent" "$([[ -e "${dir}/calls" ]] && echo present || echo absent)"
}

case_long_hold_is_flagged_once() {
    local dir="${TMP_ROOT}/long" rc
    mkdir -p "$dir"
    write_dashboard_stub "${dir}/dashboard" "${dir}/calls" "${dir}/never"
    CLAUDE_CODE_SESSION_ID=sess-long TEST_LOCK_LONG_SECONDS=1 TEST_LOCK_DASHBOARD="${dir}/dashboard" \
        TEST_LOCK_ROOT="$dir" "$TEST_LOCK" -- sleep 4 >"${dir}/out" 2>"${dir}/err"
    rc=$?
    check "long hold: exits with the command's exit code" "0" "$rc"
    same_bytes "long hold: stdout is the command's" /dev/null "${dir}/out"
    printf 'test-lock: lock free — running\ntest-lock: still running after Ns — sleep 4\ntest-lock: released after Ns, exit 0\n' > "${dir}/err.expected"
    normalise < "${dir}/err" > "${dir}/err.normalised"
    same_bytes "long hold: flagged once on stderr" "${dir}/err.expected" "${dir}/err.normalised"
    printf 'waiting item add --type info --prompt One test run has held the test lock for Ns, so every other agent'"'"'s tests are waiting behind it.\n\n`sleep 4` in `%s`\n' "$PWD" > "${dir}/calls.expected"
    normalise < "${dir}/calls" > "${dir}/calls.normalised"
    same_bytes "long hold: posts one board note, whole" "${dir}/calls.expected" "${dir}/calls.normalised"
}

case_long_command_still_posts_a_note() {
    local dir="${TMP_ROOT}/long-command" argument
    mkdir -p "$dir"
    write_dashboard_stub "${dir}/dashboard" "${dir}/calls" "${dir}/never"
    argument="$(printf 'x%.0s' $(seq 1 2000))"
    CLAUDE_CODE_SESSION_ID=sess-long-command TEST_LOCK_LONG_SECONDS=1 TEST_LOCK_DASHBOARD="${dir}/dashboard" \
        TEST_LOCK_ROOT="$dir" "$TEST_LOCK" -- bash -c 'sleep 4' _ "$argument" >/dev/null 2>/dev/null
    printf '`bash -c sleep 4 _ %s...` in `%s`\n' "$(printf 'x%.0s' $(seq 1 382))" "$PWD" > "${dir}/line.expected"
    check "long command: the note holds the command cut to 400 characters" "1" \
        "$(grep -cFx -f "${dir}/line.expected" "${dir}/calls")"
}

case_refused_note_is_reported() {
    local dir="${TMP_ROOT}/refused" rc
    mkdir -p "$dir"
    printf '#!/usr/bin/env bash\nexit 3\n' > "${dir}/dashboard"
    chmod +x "${dir}/dashboard"
    CLAUDE_CODE_SESSION_ID=sess-refused TEST_LOCK_LONG_SECONDS=1 TEST_LOCK_DASHBOARD="${dir}/dashboard" \
        TEST_LOCK_ROOT="$dir" "$TEST_LOCK" -- sleep 4 >"${dir}/out" 2>"${dir}/err"
    rc=$?
    check "refused note: exits with the command's exit code" "0" "$rc"
    same_bytes "refused note: stdout is the command's" /dev/null "${dir}/out"
    printf 'test-lock: lock free — running\ntest-lock: still running after Ns — sleep 4\ntest-lock: could not post the board note\ntest-lock: released after Ns, exit 0\n' > "${dir}/err.expected"
    normalise < "${dir}/err" > "${dir}/err.normalised"
    same_bytes "refused note: says the note was not posted" "${dir}/err.expected" "${dir}/err.normalised"
}

case_short_run_is_not_flagged() {
    local dir="${TMP_ROOT}/short"
    mkdir -p "$dir"
    write_dashboard_stub "${dir}/dashboard" "${dir}/calls" "${dir}/never"
    CLAUDE_CODE_SESSION_ID=sess-short TEST_LOCK_LONG_SECONDS=30 TEST_LOCK_DASHBOARD="${dir}/dashboard" \
        TEST_LOCK_ROOT="$dir" "$TEST_LOCK" -- sleep 1 >/dev/null 2>"${dir}/err"
    check "short run: exits with the command's exit code" "0" "$?"
    printf 'test-lock: lock free — running\ntest-lock: released after Ns, exit 0\n' > "${dir}/err.expected"
    normalise < "${dir}/err" > "${dir}/err.normalised"
    same_bytes "short run: the transcript has the lock line and no flag" "${dir}/err.expected" "${dir}/err.normalised"
    check "short run: no board note" "absent" "$([[ -e "${dir}/calls" ]] && echo present || echo absent)"
}

case_killed_test_lock_stops_the_long_watch() {
    local dir="${TMP_ROOT}/long-kill" a_pid
    mkdir -p "$dir"
    ln -s "$TEST_LOCK" "${dir}/test-lock-under-watch"
    write_worker "${dir}/worker.sh" "${dir}/started"
    TEST_LOCK_LONG_SECONDS=300 TEST_LOCK_ROOT="$dir" "${dir}/test-lock-under-watch" -- "${dir}/worker.sh" 2>/dev/null &
    a_pid=$!
    track "$a_pid"
    wait_for "long kill: the run started" 30 test -e "${dir}/started" || return
    kill -KILL "$a_pid"
    wait "$a_pid" 2>/dev/null
    wait_for "long kill: no process of the killed test-lock is left" 15 process_gone "${dir}/test-lock-under-watch"
}

case_nested_call_runs_directly() {
    local dir="${TMP_ROOT}/nested" a_pid
    mkdir -p "$dir"
    TEST_LOCK_ROOT="$dir" "$TEST_LOCK" -- bash -c 'touch "$1"; sleep 10' _ "${dir}/a-started" 2>/dev/null &
    a_pid=$!
    track "$a_pid"
    wait_for "nested: holder started" 30 test -e "${dir}/a-started" || return
    (TEST_LOCK_HELD=1 TEST_LOCK_ROOT="$dir" "$TEST_LOCK" -- echo ran > "${dir}/out" 2> "${dir}/err"; echo "$?" > "${dir}/rc") &
    wait_for "nested: ran without waiting on the held lock" 5 test -s "${dir}/rc"
    check "nested: exits 0" "0" "$(cat "${dir}/rc" 2>/dev/null)"
    printf 'ran\n' > "${dir}/out.expected"
    same_bytes "nested: command output" "${dir}/out.expected" "${dir}/out"
    same_bytes "nested: prints nothing of its own" /dev/null "${dir}/err"
    kill "$a_pid" 2>/dev/null
    wait "$a_pid" 2>/dev/null
}

case_status_names_the_holder() {
    local dir="${TMP_ROOT}/status" a_pid rc
    mkdir -p "$dir"
    TEST_LOCK_ROOT="$dir" "$TEST_LOCK" status > "${dir}/out" 2> "${dir}/err"
    rc=$?
    same_bytes "status: free lock prints nothing on stderr" /dev/null "${dir}/err"
    printf 'free\n' > "${dir}/out.expected"
    same_bytes "status: free lock prints free" "${dir}/out.expected" "${dir}/out"
    check "status: exits 0 when free" "0" "$rc"
    TEST_LOCK_ROOT="$dir" "$TEST_LOCK" -- bash -c 'touch "$1"; sleep 10' _ "${dir}/a-started" 2>/dev/null &
    a_pid=$!
    track "$a_pid"
    wait_for "status: holder started" 30 test -e "${dir}/a-started" || return
    TEST_LOCK_ROOT="$dir" "$TEST_LOCK" status > "${dir}/held-out" 2> "${dir}/held-err"
    rc=$?
    same_bytes "status: held lock prints nothing on stderr" /dev/null "${dir}/held-err"
    printf 'held by %s running `bash -c touch "$1"; sleep 10 _ %s` (pid N) since TIME — held for N\n' "$PWD" "${dir}/a-started" > "${dir}/held-out.expected"
    normalise < "${dir}/held-out" > "${dir}/held-out.normalised"
    same_bytes "status: held lock names the holder" "${dir}/held-out.expected" "${dir}/held-out.normalised"
    check "status: exits 0 when held" "0" "$rc"
    printf '%s running `bash -c touch "$1"; sleep 10 _ %s` (pid N) since TIME\n' "$PWD" "${dir}/a-started" > "${dir}/record.expected"
    normalise < "${dir}/${LOCK_DIR_NAME}/holder" > "${dir}/record.normalised"
    same_bytes "status: the holder record is the single line every test-lock version reads" "${dir}/record.expected" "${dir}/record.normalised"
    printf '%s running `older test-lock` (pid 1) since 2020-01-01 00:00:00\n' "$PWD" > "${dir}/${LOCK_DIR_NAME}/holder"
    TEST_LOCK_ROOT="$dir" "$TEST_LOCK" status > "${dir}/dated-out" 2> "${dir}/dated-err"
    printf 'held by %s running `older test-lock` (pid N) since TIME — held for N\n' "$PWD" > "${dir}/dated-out.expected"
    sed -E 's/\(pid 1\)/(pid N)/' "${dir}/dated-out" | normalise > "${dir}/dated-out.normalised"
    same_bytes "status: a record with a start time prints how long it has been held" "${dir}/dated-out.expected" "${dir}/dated-out.normalised"
    printf '%s running `older test-lock` (pid 1)\n' "$PWD" > "${dir}/${LOCK_DIR_NAME}/holder"
    TEST_LOCK_ROOT="$dir" "$TEST_LOCK" status > "${dir}/old-out" 2> "${dir}/old-err"
    printf 'held by %s running `older test-lock` (pid 1)\n' "$PWD" > "${dir}/old-out.expected"
    same_bytes "status: a record with no start time prints no held-for figure" "${dir}/old-out.expected" "${dir}/old-out"
    local tomorrow
    tomorrow="$(date -v+1d '+%Y-%m-%d %H:%M:%S' 2>/dev/null || date -d tomorrow '+%Y-%m-%d %H:%M:%S')"
    printf '%s running `older test-lock` (pid 1) since %s\n' "$PWD" "$tomorrow" > "${dir}/${LOCK_DIR_NAME}/holder"
    TEST_LOCK_ROOT="$dir" "$TEST_LOCK" status > "${dir}/future-out" 2> "${dir}/future-err"
    printf 'held by %s running `older test-lock` (pid 1) since %s\n' "$PWD" "$tomorrow" > "${dir}/future-out.expected"
    same_bytes "status: a start time later than now prints no held-for figure" "${dir}/future-out.expected" "${dir}/future-out"
    kill "$a_pid" 2>/dev/null
    wait "$a_pid" 2>/dev/null
}

case_stdin_reaches_the_command() {
    local dir="${TMP_ROOT}/stdin"
    mkdir -p "$dir"
    printf 'hi\n' | TEST_LOCK_ROOT="$dir" "$TEST_LOCK" -- cat >"${dir}/out" 2>"${dir}/err"
    check "stdin: exits 0" "0" "${PIPESTATUS[1]}"
    printf 'hi\n' > "${dir}/out.expected"
    same_bytes "stdin: the command reads test-lock's stdin" "${dir}/out.expected" "${dir}/out"
    printf 'test-lock: lock free — running\ntest-lock: released after Ns, exit 0\n' > "${dir}/err.expected"
    normalise < "${dir}/err" > "${dir}/err.normalised"
    same_bytes "stdin: stderr is the lock's transcript" "${dir}/err.expected" "${dir}/err.normalised"
}

case_unrunnable_command_exits_like_a_shell() {
    local dir="${TMP_ROOT}/unrunnable" rc
    mkdir -p "$dir"
    TEST_LOCK_ROOT="$dir" "$TEST_LOCK" -- no-such-command-xyz >"${dir}/out" 2>"${dir}/err"
    rc=$?
    check "unrunnable: a missing command exits 127" "127" "$rc"
    printf 'test-lock: lock free — running\ntest-lock: cannot run no-such-command-xyz: No such file or directory\ntest-lock: released after Ns, exit 127\n' > "${dir}/err.expected"
    normalise < "${dir}/err" > "${dir}/err.normalised"
    same_bytes "unrunnable: stderr says which command could not run" "${dir}/err.expected" "${dir}/err.normalised"
    same_bytes "unrunnable: a missing command prints nothing on stdout" /dev/null "${dir}/out"
    printf 'not a program\n' > "${dir}/plain"
    TEST_LOCK_ROOT="$dir" "$TEST_LOCK" -- "${dir}/plain" >"${dir}/plain-out" 2>"${dir}/plain-err"
    check "unrunnable: a command that is not executable exits 126" "126" "$?"
    same_bytes "unrunnable: a non-executable command prints nothing on stdout" /dev/null "${dir}/plain-out"
    printf 'test-lock: lock free — running\ntest-lock: cannot run %s: Permission denied\ntest-lock: released after Ns, exit 126\n' "${dir}/plain" > "${dir}/plain-err.expected"
    normalise < "${dir}/plain-err" > "${dir}/plain-err.normalised"
    same_bytes "unrunnable: stderr says the command is not executable" "${dir}/plain-err.expected" "${dir}/plain-err.normalised"
}

case_unopenable_lock_runs_unlocked() {
    local dir="${TMP_ROOT}/no-such-root" rc
    TEST_LOCK_ROOT="$dir" "$TEST_LOCK" -- bash -c 'exit 4' >"${TMP_ROOT}/unopenable-out" 2>"${TMP_ROOT}/unopenable-err"
    rc=$?
    check "unopenable: exits with the command's exit code" "4" "$rc"
    same_bytes "unopenable: prints nothing on stdout" /dev/null "${TMP_ROOT}/unopenable-out"
    printf 'test-lock: cannot open %s/%s/lock — running unlocked\n' "$dir" "$LOCK_DIR_NAME" > "${TMP_ROOT}/unopenable-err.expected"
    same_bytes "unopenable: warns it is running unlocked" "${TMP_ROOT}/unopenable-err.expected" "${TMP_ROOT}/unopenable-err"
}

case_symlinked_lock_dir_runs_unlocked() {
    local dir="${TMP_ROOT}/symlink" rc
    mkdir -p "${dir}/real"
    ln -s "${dir}/real" "${dir}/${LOCK_DIR_NAME}"
    TEST_LOCK_ROOT="$dir" "$TEST_LOCK" -- bash -c 'exit 5' >"${dir}/out" 2>"${dir}/err"
    rc=$?
    check "symlink: exits with the command's exit code" "5" "$rc"
    same_bytes "symlink: prints nothing on stdout" /dev/null "${dir}/out"
    printf 'test-lock: cannot open %s/%s/lock — running unlocked\n' "$dir" "$LOCK_DIR_NAME" > "${dir}/err.expected"
    same_bytes "symlink: warns it is running unlocked" "${dir}/err.expected" "${dir}/err"
    check "symlink: wrote nothing through the link" "" "$(ls "${dir}/real")"
}

# A flock on PATH that finds the lock held and then fails to wait, so the run falls back to unlocked
# while another run's holder record is in place. find_locker prefers flock, so this stands in for
# the locker on either platform.
case_failed_wait_keeps_the_holder_record() {
    local dir="${TMP_ROOT}/failed-wait" rc
    mkdir -p "${dir}/bin" "${dir}/${LOCK_DIR_NAME}"
    chmod 700 "${dir}/${LOCK_DIR_NAME}"
    printf '#!/bin/sh\nexit 1\n' > "${dir}/bin/flock"
    chmod +x "${dir}/bin/flock"
    printf 'other holder\n' > "${dir}/${LOCK_DIR_NAME}/holder"
    PATH="${dir}/bin:${PATH}" TEST_LOCK_ROOT="$dir" "$TEST_LOCK" -- bash -c 'exit 6' >"${dir}/out" 2>"${dir}/err"
    rc=$?
    check "failed wait: exits with the command's exit code" "6" "$rc"
    same_bytes "failed wait: prints nothing on stdout" /dev/null "${dir}/out"
    printf 'test-lock: waiting — held by other holder\ntest-lock: could not take the lock — running unlocked\ntest-lock: released after Ns, exit 6\n' > "${dir}/err.expected"
    normalise < "${dir}/err" > "${dir}/err.normalised"
    same_bytes "failed wait: warns it is running unlocked" "${dir}/err.expected" "${dir}/err.normalised"
    check "failed wait: the holder record still names the original holder" "other holder" "$(cat "${dir}/${LOCK_DIR_NAME}/holder")"
}

case_unlocked_run_is_not_flagged() {
    local dir="${TMP_ROOT}/unlocked-long"
    mkdir -p "${dir}/bin" "${dir}/${LOCK_DIR_NAME}"
    chmod 700 "${dir}/${LOCK_DIR_NAME}"
    printf '#!/bin/sh\nexit 1\n' > "${dir}/bin/flock"
    chmod +x "${dir}/bin/flock"
    write_dashboard_stub "${dir}/dashboard" "${dir}/calls" "${dir}/never"
    PATH="${dir}/bin:${PATH}" CLAUDE_CODE_SESSION_ID=sess-unlocked TEST_LOCK_LONG_SECONDS=1 \
        TEST_LOCK_DASHBOARD="${dir}/dashboard" TEST_LOCK_ROOT="$dir" "$TEST_LOCK" -- sleep 3 >/dev/null 2>"${dir}/err"
    check "unlocked long run: exits with the command's exit code" "0" "$?"
    printf 'test-lock: waiting — held by another test run\ntest-lock: could not take the lock — running unlocked\ntest-lock: released after Ns, exit 0\n' > "${dir}/err.expected"
    normalise < "${dir}/err" > "${dir}/err.normalised"
    same_bytes "unlocked long run: the transcript says it ran unlocked and has no flag" "${dir}/err.expected" "${dir}/err.normalised"
    check "unlocked long run: no board note" "absent" "$([[ -e "${dir}/calls" ]] && echo present || echo absent)"
}

case_usage_errors() {
    local dir="${TMP_ROOT}/usage"
    mkdir -p "$dir"
    "$TEST_LOCK" >/dev/null 2>&1
    check "usage: no arguments exits 2" "2" "$?"
    "$TEST_LOCK" -- >/dev/null 2>&1
    check "usage: no command exits 2" "2" "$?"
    TEST_LOCK_ROOT="$dir" "$TEST_LOCK" --beat sess-x -- touch "${dir}/ran" >"${dir}/out" 2>"${dir}/err"
    check "usage: --beat is not an option: exits 2" "2" "$?"
    same_bytes "usage: --beat is not an option: nothing on stdout" /dev/null "${dir}/out"
    printf 'usage: test-lock -- <command> [args...]\n       test-lock --agent <agent id> -- <command> [args...]\n       test-lock --agent <agent id> --no-lock -- <command> [args...]   (used by agent-run; not for direct use)\n       test-lock status\n\nFor running tests only. Never put a build, voice or video generation, an install, lint, a type check or a dev server behind it.\nWhen tests need a build, build first, then lock only the tests.\n' > "${dir}/err.expected"
    same_bytes "usage: --beat is not an option: prints the usage" "${dir}/err.expected" "${dir}/err"
    check "usage: --beat is not an option: never runs the command" "absent" "$([[ -e "${dir}/ran" ]] && echo present || echo absent)"
    "$TEST_LOCK" pnpm test >/dev/null 2>&1
    check "usage: a command without -- exits 2" "2" "$?"
}

case_bad_seconds_are_refused() {
    local dir="${TMP_ROOT}/bad-seconds" value rc marker
    mkdir -p "$dir"
    for value in 0900 abc ""; do
        marker="${dir}/ran-${#value}-${value:-empty}"
        env "TEST_LOCK_LONG_SECONDS=${value}" TEST_LOCK_ROOT="$dir" "$TEST_LOCK" -- touch "$marker" > "${dir}/out" 2> "${dir}/err"
        rc=$?
        check "seconds: TEST_LOCK_LONG_SECONDS='${value}' exits 2" "2" "$rc"
        same_bytes "seconds: TEST_LOCK_LONG_SECONDS='${value}' prints nothing on stdout" /dev/null "${dir}/out"
        printf "test-lock: TEST_LOCK_LONG_SECONDS must be a positive whole number of seconds, got '%s'\n" "$value" > "${dir}/err.expected"
        same_bytes "seconds: TEST_LOCK_LONG_SECONDS='${value}' names the variable and its value" "${dir}/err.expected" "${dir}/err"
        check "seconds: TEST_LOCK_LONG_SECONDS='${value}' never runs the command" "absent" "$([[ -e "$marker" ]] && echo present || echo absent)"
    done
}

# A command that marks when it has started, then outlives any case that does not stop it. Its output
# goes nowhere, so a sleep it leaves behind cannot hold this suite's stdout open, and it records its
# own pid and its sleep's so cleanup can kill exactly those, by number.
write_worker() {
    printf '#!/usr/bin/env bash\nexec >/dev/null 2>&1\ntouch "%s"\nsleep 60 &\necho "$$ $!" >> "%s"\nwait\n' \
        "$2" "${TMP_ROOT}/pids" > "$1"
    chmod +x "$1"
}

# A command that is killed by SIGINT on any bash, since it is a perl loop with default dispositions.
# It becomes the perl process by exec, so the pid it records is the loop's own.
write_perl_worker() {
    printf '#!/usr/bin/env bash\necho "$$" > "%s"\necho "$$" >> "%s"\ntouch "%s"\nexec perl -e '"'"'sleep 1 while 1'"'"'\n' \
        "$3" "${TMP_ROOT}/pids" "$2" > "$1"
    chmod +x "$1"
}

# A stand-in for bin/dashboard that records each call and whether the command had started yet.
# `test-run` calls go to <calls>.test-run, one line each, and these files beside <calls> change how
# one is answered: <calls>.hold delays the answer while it exists, <calls>.fail-<verb> fails the next
# call of that verb, and <calls>.exit holds the status of every call.
write_dashboard_stub() {
    {
        printf '#!/usr/bin/env bash\ncalls=%q\nrunning=%q\n' "$2" "$3"
        cat <<'STUB'

if [[ "$1" == test-run ]]; then
    call="$*"
    newline=$'\n'
    printf '%s\n' "${call//$newline/\\n}" >> "${calls}.test-run"

    while [[ -e "${calls}.hold" ]]; do sleep 0.1; done
    if [[ -e "${calls}.fail-$2" ]]; then rm -f "${calls}.fail-$2"; exit 1; fi
    [[ ! -e "${calls}.exit" ]] || exit "$(cat "${calls}.exit")"
    exit 0
fi

if [[ -e "$running" ]]; then state=running; else state=waiting; fi
echo "${state} $*" >> "$calls"
STUB
    } > "$1"

    chmod +x "$1"
}

# Records a pid the suite backgrounded, so cleanup kills it even when its case fails.
track() {
    echo "$1" >> "${TMP_ROOT}/pids"
}

# --agent (FLOW-485) records the run through `mailbox agent-run`, here a stub that appends its
# arguments to a log, prints a run id for `start`, and refuses `start` when STUB_FAIL_START is set.
make_mailbox_stub() {
    local dir="$1"
    mkdir -p "$dir"
    printf '%s\n' '#!/bin/bash' \
        'printf "%s\n" "$*" >> "$STUB_LOG"' \
        'if [[ "$2" == start ]]; then [[ -z "${STUB_FAIL_START:-}" ]] || exit 1; echo run-1; fi' \
        'if [[ "$2" == finish && -n "${STUB_STATUS_FILE:-}" ]]; then "$STUB_TEST_LOCK" status > "$STUB_STATUS_FILE"; fi' > "${dir}/mailbox-stub"
    chmod +x "${dir}/mailbox-stub"
}

normalise_pid() {
    sed -E 's/--pid [0-9]+/--pid N/'
}

# agent-run records a run exactly as test-lock --agent does, but never takes the lock: while another
# run holds it, agent-run starts at once, and a test-lock inside it still waits.
case_agent_run_never_takes_the_lock() {
    local dir="${TMP_ROOT}/agent-run-nolock" holder_pid ended_while_held=yes
    make_mailbox_stub "$dir"
    mkfifo "${dir}/release"
    # The holder keeps the lock until the case writes to the fifo, so nothing here races a timer.
    TEST_LOCK_ROOT="$dir" "$TEST_LOCK" -- sh -c 'touch "$1"; read _ < "$2"' _ "${dir}/holder-started" "${dir}/release" 2>/dev/null &
    holder_pid=$!
    track "$holder_pid"
    wait_for "agent-run: holder started" 30 test -e "${dir}/holder-started" || return

    (CLAUDE_CODE_SESSION_ID=lead-1 STUB_LOG="${dir}/log" TEST_LOCK_MAILBOX="${dir}/mailbox-stub" TEST_LOCK_ROOT="$dir" \
        "$AGENT_RUN" --agent aimpl-1 -- sh -c 'exit 3' >"${dir}/out" 2>"${dir}/err"; echo $? > "${dir}/rc") &
    track "$!"
    # The only timing assertion: agent-run finishes while the lock is still held, within 20 s.
    wait_for "agent-run: finishes while another run holds the lock" 20 test -s "${dir}/rc" || ended_while_held=no
    check "agent-run: starts and ends while another run holds the lock" "yes" "$ended_while_held"

    (CLAUDE_CODE_SESSION_ID=lead-1 STUB_LOG="${dir}/log2" TEST_LOCK_MAILBOX="${dir}/mailbox-stub" TEST_LOCK_ROOT="$dir" \
        "$AGENT_RUN" --agent aimpl-1 -- "$TEST_LOCK" -- true >"${dir}/out2" 2>"${dir}/err2"; echo $? > "${dir}/rc2") &
    track "$!"
    wait_for "agent-run: a test-lock inside it waits" 20 grep -q 'test-lock: waiting' "${dir}/err2"

    printf x > "${dir}/release"
    wait_for "agent-run: the nested test-lock runs once the holder lets go" 30 test -s "${dir}/rc2"
    wait_for "agent-run: its exit code is written" 30 test -s "${dir}/rc"

    check "agent-run: exits with the command's exit code" "3" "$(cat "${dir}/rc")"
    check "agent-run: prints no waiting line" "0" "$(grep -c 'waiting' "${dir}/err")"
    printf 'agent-run start --session lead-1 --agent aimpl-1 --label sh -c exit 3 --kind command --pid N\nagent-run finish --session lead-1 --run run-1 --exit 3\n' > "${dir}/log.expected"
    normalise_pid < "${dir}/log" > "${dir}/log.normalised"
    same_bytes "agent-run: start as a command run, then finish with the exit code, are recorded" "${dir}/log.expected" "${dir}/log.normalised"
    check "agent-run: the nested test-lock waited for the lock" "1" "$(grep -c 'test-lock: waiting' "${dir}/err2")"
}

# The no-lock path doesn't use the long-run setting, so a bad one doesn't stop agent-run from
# recording.
case_agent_run_ignores_the_long_setting() {
    local dir="${TMP_ROOT}/agent-run-settings" rc
    make_mailbox_stub "$dir"
    CLAUDE_CODE_SESSION_ID=lead-1 STUB_LOG="${dir}/log" TEST_LOCK_MAILBOX="${dir}/mailbox-stub" TEST_LOCK_ROOT="$dir" \
        TEST_LOCK_LONG_SECONDS=0 "$AGENT_RUN" --agent aimpl-1 -- true >"${dir}/out" 2>"${dir}/err"
    rc=$?
    check "agent-run: an invalid long setting doesn't stop it: exit" "0" "$rc"
    check "agent-run: an invalid long setting doesn't stop it: recorded" "2" "$(wc -l < "${dir}/log" | tr -d ' ')"
}

case_agent_run_refusals() {
    local dir="${TMP_ROOT}/agent-run-refusals" rc
    mkdir -p "$dir"
    TEST_LOCK_ROOT="$dir" "$TEST_LOCK" --no-lock -- true >"${dir}/out" 2>"${dir}/err"
    rc=$?
    check "test-lock --no-lock without --agent: exits 2" "2" "$rc"
    check "test-lock --no-lock without --agent: prints usage" "1" "$(grep -c '^usage: test-lock' "${dir}/err")"
    "$AGENT_RUN" --agent aimpl-1 true >"${dir}/out" 2>"${dir}/err"
    rc=$?
    check "agent-run without --: exits 64" "64" "$rc"
    check "agent-run without --: prints its usage" "usage: agent-run --agent <agent id> -- <command> [args...]" "$(cat "${dir}/err")"
}

case_agent_run_is_recorded() {
    local dir="${TMP_ROOT}/agent-run" rc
    make_mailbox_stub "$dir"
    CLAUDE_CODE_SESSION_ID=lead-1 STUB_LOG="${dir}/log" TEST_LOCK_MAILBOX="${dir}/mailbox-stub" TEST_LOCK_ROOT="$dir" \
        "$TEST_LOCK" --agent aimpl-1 -- bash -c 'exit 7' >"${dir}/out" 2>"${dir}/err"
    rc=$?
    check "agent run: exits with the command's exit code" "7" "$rc"
    printf 'agent-run start --session lead-1 --agent aimpl-1 --label bash -c exit 7 --kind test --pid N\nagent-run finish --session lead-1 --run run-1 --exit 7\n' > "${dir}/log.expected"
    normalise_pid < "${dir}/log" > "${dir}/log.normalised"
    same_bytes "agent run: start then finish with the exit code are recorded" "${dir}/log.expected" "${dir}/log.normalised"
}

case_agent_run_finish_is_recorded_after_the_lock_is_released() {
    local dir="${TMP_ROOT}/agent-run-order"
    make_mailbox_stub "$dir"
    CLAUDE_CODE_SESSION_ID=lead-1 STUB_LOG="${dir}/log" STUB_TEST_LOCK="$TEST_LOCK" STUB_STATUS_FILE="${dir}/status" \
        TEST_LOCK_MAILBOX="${dir}/mailbox-stub" TEST_LOCK_ROOT="$dir" \
        "$TEST_LOCK" --agent aimpl-1 -- bash -c 'exit 0' >"${dir}/out" 2>"${dir}/err"
    printf 'free\n' > "${dir}/status.expected"
    same_bytes "agent run: the lock is free when the finish is recorded" "${dir}/status.expected" "${dir}/status"
}

case_agent_run_without_the_lock_is_recorded() {
    local dir="${TMP_ROOT}/agent-run-unlocked" rc
    make_mailbox_stub "$dir"
    CLAUDE_CODE_SESSION_ID=lead-1 STUB_LOG="${dir}/log" TEST_LOCK_MAILBOX="${dir}/mailbox-stub" TEST_LOCK_ROOT="${dir}/no-such-root" \
        "$TEST_LOCK" --agent aimpl-1 -- bash -c 'exit 4' >"${dir}/out" 2>"${dir}/err"
    rc=$?
    check "agent run, lock unopenable: exits with the command's exit code" "4" "$rc"
    printf 'agent-run start --session lead-1 --agent aimpl-1 --label bash -c exit 4 --kind test --pid N\nagent-run finish --session lead-1 --run run-1 --exit 4\n' > "${dir}/log.expected"
    normalise_pid < "${dir}/log" > "${dir}/log.normalised"
    same_bytes "agent run, lock unopenable: both records are still made" "${dir}/log.expected" "${dir}/log.normalised"
}

case_agent_run_without_a_session_runs_unrecorded() {
    local dir="${TMP_ROOT}/agent-run-nosession" rc
    make_mailbox_stub "$dir"
    STUB_LOG="${dir}/log" TEST_LOCK_MAILBOX="${dir}/mailbox-stub" TEST_LOCK_ROOT="$dir" \
        "$TEST_LOCK" --agent aimpl-1 -- bash -c 'exit 6' >"${dir}/out" 2>"${dir}/err"
    rc=$?
    check "agent run, no session: exits with the command's exit code" "6" "$rc"
    printf 'test-lock: --agent needs CLAUDE_CODE_SESSION_ID — running unrecorded, so nothing will tell you when this ends\n' > "${dir}/line.expected"
    grep 'needs CLAUDE_CODE_SESSION_ID' "${dir}/err" > "${dir}/line" || true
    same_bytes "agent run, no session: says it runs unrecorded" "${dir}/line.expected" "${dir}/line"
    check "agent run, no session: the mailbox is never called" "absent" "$([[ -e "${dir}/log" ]] && echo present || echo absent)"
}

case_agent_run_start_refused_runs_unrecorded() {
    local dir="${TMP_ROOT}/agent-run-refused" rc
    make_mailbox_stub "$dir"
    CLAUDE_CODE_SESSION_ID=lead-1 STUB_FAIL_START=1 STUB_LOG="${dir}/log" TEST_LOCK_MAILBOX="${dir}/mailbox-stub" TEST_LOCK_ROOT="$dir" \
        "$TEST_LOCK" --agent aimpl-1 -- bash -c 'exit 3' >"${dir}/out" 2>"${dir}/err"
    rc=$?
    check "agent run, start refused: the command still runs and its code is returned" "3" "$rc"
    printf 'test-lock: could not record this run — running unrecorded, so nothing will tell you when this ends\n' > "${dir}/line.expected"
    grep 'could not record this run' "${dir}/err" > "${dir}/line" || true
    same_bytes "agent run, start refused: says it runs unrecorded" "${dir}/line.expected" "${dir}/line"
    check "agent run, start refused: no finish is recorded" "1" "$(wc -l < "${dir}/log" | tr -d ' ')"
}

case_agent_with_a_bad_id_is_refused() {
    local dir="${TMP_ROOT}/agent-bad-id" marker
    mkdir -p "$dir"
    marker="${dir}/ran"
    TEST_LOCK_ROOT="$dir" "$TEST_LOCK" --agent 'a b' -- touch "$marker" >/dev/null 2>&1
    check "agent: a bad id exits 2" "2" "$?"
    check "agent: a bad id never runs the command" "absent" "$([[ -e "$marker" ]] && echo present || echo absent)"
    "$TEST_LOCK" --agent >/dev/null 2>&1
    check "agent: no id exits 2" "2" "$?"
}

case_run_without_agent_records_nothing() {
    local dir="${TMP_ROOT}/no-agent"
    make_mailbox_stub "$dir"
    CLAUDE_CODE_SESSION_ID=lead-1 STUB_LOG="${dir}/log" TEST_LOCK_MAILBOX="${dir}/mailbox-stub" TEST_LOCK_ROOT="$dir" \
        "$TEST_LOCK" -- bash -c 'exit 0' >/dev/null 2>&1
    check "no --agent: the mailbox is never called" "absent" "$([[ -e "${dir}/log" ]] && echo present || echo absent)"
}

# Runs test-lock as session sess-board, its board calls going to <dir>/calls.test-run. It runs from
# $2, a path to test-lock, so a case can find the processes of its own run.
board_run() {
    local dir="$1" test_lock="$2"
    shift 2

    CLAUDE_CODE_SESSION_ID=sess-board TEST_LOCK_DASHBOARD="${dir}/dashboard" TEST_LOCK_ROOT="$dir" "$test_lock" "$@"
}

# A case's own directory, with its board stub and its own path to test-lock.
board_case() {
    mkdir -p "$1"
    write_dashboard_stub "${1}/dashboard" "${1}/calls" "${1}/never"
    ln -s "$TEST_LOCK" "${1}/test-lock-under-watch"
}

# The recorded `test-run` calls with the run key and the times made steady, and the pid left out.
run_calls() {
    sed -E 's/ --run-pid [0-9]+//; s/--run sess-board-[0-9]+-[0-9]+/--run KEY/; s/(--(joined|started)-at) [0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z/\1 TIME/g' "${1}/calls.test-run"
}

# has_calls <dir> <verb> <count>
has_calls() {
    [[ -f "${1}/calls.test-run" ]] && (($(grep -c "^test-run ${2} " "${1}/calls.test-run") >= $3))
}

pipes_left() {
    ls "${1}/${LOCK_DIR_NAME}" | grep -c '^board-'
}

# The run's watcher is gone too, since it runs from the same path.
wait_for_watcher_gone() {
    wait_for "$1: no process of the run is left" 30 process_gone "${2}/test-lock-under-watch"
}

case_board_follows_a_waiting_run() {
    local dir="${TMP_ROOT}/board-waiting" a_pid b_pid
    board_case "$dir"

    TEST_LOCK_ROOT="$dir" "$TEST_LOCK" -- sh -c "$UNTIL_FILE" _ "${dir}/release-a" 2>/dev/null &
    a_pid=$!
    track "$a_pid"
    wait_for "board waiting: holder started" 30 test -s "${dir}/${LOCK_DIR_NAME}/holder" || return

    board_run "$dir" "${dir}/test-lock-under-watch" -- sh -c "$UNTIL_FILE" _ "${dir}/release-b" 2>/dev/null &
    b_pid=$!
    track "$b_pid"

    wait_for "board waiting: the waiting run joins" 30 has_calls "$dir" join 1
    check "board waiting: no start before the run has the lock" "1" "$(wc -l < "${dir}/calls.test-run" | tr -d ' ')"

    touch "${dir}/release-a"
    wait_for "board waiting: the run starts" 30 has_calls "$dir" start 1

    touch "${dir}/release-b"
    wait "$a_pid"
    wait "$b_pid"
    wait_for "board waiting: the run finishes" 30 has_calls "$dir" finish 1
    wait_for_watcher_gone "board waiting" "$dir"

    printf 'test-run join --run KEY --joined-at TIME --command=sh -c %s _ %s\ntest-run start --run KEY --started-at TIME\ntest-run finish --run KEY\n' "$UNTIL_FILE" "${dir}/release-b" > "${dir}/runs.expected"
    run_calls "$dir" > "${dir}/runs"
    same_bytes "board waiting: join, start and finish, in that order" "${dir}/runs.expected" "${dir}/runs"

    check "board waiting: every call names the same run" "1" "$(awk '{ print $4 }' "${dir}/calls.test-run" | sort -u | wc -l | tr -d ' ')"
    check "board waiting: no board- pipe is left" "0" "$(pipes_left "$dir")"
}

case_board_joins_a_run_that_has_the_lock() {
    local dir="${TMP_ROOT}/board-free" a_pid
    board_case "$dir"

    board_run "$dir" "${dir}/test-lock-under-watch" -- sh -c "$UNTIL_FILE" _ "${dir}/release" 2>/dev/null &
    a_pid=$!
    track "$a_pid"

    wait_for "board free: the run joins" 30 has_calls "$dir" join 1

    touch "${dir}/release"
    wait "$a_pid"
    wait_for_watcher_gone "board free" "$dir"

    printf 'test-run join --run KEY --joined-at TIME --command=sh -c %s _ %s --started-at TIME\ntest-run finish --run KEY\n' "$UNTIL_FILE" "${dir}/release" > "${dir}/runs.expected"
    run_calls "$dir" > "${dir}/runs"
    same_bytes "board free: joins with the start time and sends no start" "${dir}/runs.expected" "${dir}/runs"
}

case_board_never_sees_a_short_run() {
    local dir="${TMP_ROOT}/board-short"
    board_case "$dir"

    board_run "$dir" "${dir}/test-lock-under-watch" -- true 2>/dev/null
    wait_for_watcher_gone "board short" "$dir"

    check "board short: a run over at once is never sent" "absent" "$([[ -e "${dir}/calls.test-run" ]] && echo present || echo absent)"
    check "board short: no board- pipe is left" "0" "$(pipes_left "$dir")"
}

# SIGKILL to test-lock alone while its command keeps running, then to its whole process group, then
# to it and every process that descends from it, as a stopped background command does, then to a run
# that is still waiting for the lock. The watcher must be in neither the group nor the descendants.
case_board_finishes_a_killed_run() {
    local target dir a_pid holder_pid
    for target in process group tree waiting; do
        dir="${TMP_ROOT}/board-killed-${target}"
        board_case "$dir"
        write_worker "${dir}/worker.sh" "${dir}/started"

        if [[ "$target" == waiting ]]; then
            TEST_LOCK_ROOT="$dir" "$TEST_LOCK" -- sh -c "$UNTIL_FILE" _ "${dir}/release" 2>/dev/null &
            holder_pid=$!
            track "$holder_pid"
            wait_for "board killed ${target}: holder started" 30 test -s "${dir}/${LOCK_DIR_NAME}/holder" || continue
        fi

        perl -e 'setpgrp(0, 0); exec @ARGV' env CLAUDE_CODE_SESSION_ID=sess-board TEST_LOCK_DASHBOARD="${dir}/dashboard" \
            TEST_LOCK_ROOT="$dir" "${dir}/test-lock-under-watch" -- "${dir}/worker.sh" 2>/dev/null &
        a_pid=$!
        track "$a_pid"

        wait_for "board killed ${target}: the run joins" 30 has_calls "$dir" join 1 || continue

        if [[ "$target" == group ]]; then
            kill -KILL -- "-${a_pid}"
        elif [[ "$target" == tree ]]; then
            kill -KILL $(process_tree "$a_pid")
        else
            kill -KILL "$a_pid"
        fi
        wait "$a_pid" 2>/dev/null

        wait_for "board killed ${target}: the run finishes on the board" 15 has_calls "$dir" finish 1

        if [[ "$target" == tree ]]; then
            wait_for "board killed ${target}: the command died with it" 15 process_gone "${dir}/worker.sh"
        fi
        if [[ "$target" == process ]]; then
            check "board killed ${target}: the command is still running" "yes" \
                "$(pgrep -f -- "${dir}/worker.sh" >/dev/null && echo yes || echo no)"
        fi
        if [[ "$target" == waiting ]]; then
            touch "${dir}/release"
            wait "$holder_pid"
        fi

        check "board killed ${target}: no board- pipe is left" "0" "$(pipes_left "$dir")"
    done
}

case_slow_board_does_not_keep_the_lock() {
    local dir="${TMP_ROOT}/board-slow-lock" a_pid
    board_case "$dir"
    touch "${dir}/calls.hold"

    board_run "$dir" "${dir}/test-lock-under-watch" -- sh -c "$UNTIL_FILE" _ "${dir}/release" 2>/dev/null &
    a_pid=$!
    track "$a_pid"

    wait_for "slow board: the watcher is held in a call" 30 has_calls "$dir" join 1

    touch "${dir}/release"
    wait "$a_pid"

    check "slow board: the lock is free as soon as test-lock exits" "free" "$(TEST_LOCK_ROOT="$dir" "$TEST_LOCK" status)"

    rm "${dir}/calls.hold"
    wait_for_watcher_gone "slow board lock" "$dir"
}

# Descriptor 3 stands for the others up to 9 that a caller passes down.
case_slow_board_does_not_keep_the_output_open() {
    local dir="${TMP_ROOT}/board-slow-pipe"
    board_case "$dir"
    touch "${dir}/calls.hold"

    (board_run "$dir" "${dir}/test-lock-under-watch" -- sh -c "$UNTIL_FILE" _ "${dir}/release" 2>&1 3>&1 | cat > "${dir}/out"; touch "${dir}/eof") &
    track "$!"

    wait_for "slow board: the watcher is held in a call" 30 has_calls "$dir" join 1

    touch "${dir}/release"
    wait_for "slow board: a reader of the run's output gets end of file" 15 test -e "${dir}/eof"

    rm "${dir}/calls.hold"
    wait_for_watcher_gone "slow board output" "$dir"
}

case_no_board_stops_the_watcher() {
    local dir="${TMP_ROOT}/board-none" rc
    board_case "$dir"
    echo 3 > "${dir}/calls.exit"

    board_run "$dir" "${dir}/test-lock-under-watch" -- sleep 6 >"${dir}/out" 2>"${dir}/err"
    rc=$?

    wait_for_watcher_gone "no board" "$dir"

    check "no board: exits with the command's exit code" "0" "$rc"
    same_bytes "no board: nothing on stdout" /dev/null "${dir}/out"
    printf 'test-lock: lock free — running\ntest-lock: released after Ns, exit 0\n' > "${dir}/err.expected"
    normalise < "${dir}/err" > "${dir}/err.normalised"
    same_bytes "no board: stderr is the lock's transcript alone" "${dir}/err.expected" "${dir}/err.normalised"
    check "no board: one call, then the watcher stops" "1" "$(wc -l < "${dir}/calls.test-run" | tr -d ' ')"
}

case_failed_finish_is_sent_again() {
    local dir="${TMP_ROOT}/board-finish-fails" a_pid
    board_case "$dir"
    touch "${dir}/calls.fail-finish"

    board_run "$dir" "${dir}/test-lock-under-watch" -- sh -c "$UNTIL_FILE" _ "${dir}/release" 2>/dev/null &
    a_pid=$!
    track "$a_pid"

    wait_for "failed finish: the run joins" 30 has_calls "$dir" join 1

    touch "${dir}/release"
    wait "$a_pid"
    wait_for "failed finish: it is sent again" 30 has_calls "$dir" finish 2
    wait_for_watcher_gone "failed finish" "$dir"

    check "failed finish: and not a third time" "3" "$(wc -l < "${dir}/calls.test-run" | tr -d ' ')"
}

# The second join comes after the watcher's 30 s wait before it retries.
case_failed_seen_joins_again() {
    local dir="${TMP_ROOT}/board-seen" a_pid
    board_case "$dir"

    TEST_LOCK_SEEN_SECONDS=1 board_run "$dir" "${dir}/test-lock-under-watch" -- sh -c "$UNTIL_FILE" _ "${dir}/release" 2>/dev/null &
    a_pid=$!
    track "$a_pid"

    wait_for "seen: a running run is seen" 30 has_calls "$dir" seen 1
    touch "${dir}/calls.fail-seen"
    wait_for "seen: a failed one leads to another join" 60 has_calls "$dir" join 2
    wait_for "seen: then to another start" 30 has_calls "$dir" start 1

    touch "${dir}/release"
    wait "$a_pid"
    wait_for_watcher_gone "seen" "$dir"

    printf 'join --started-at\nseen\njoin\nstart\n' > "${dir}/verbs.expected"
    awk '{ print $2 ($2 == "join" && /--started-at/ ? " --started-at" : "") }' "${dir}/calls.test-run" | uniq | head -4 > "${dir}/verbs"
    same_bytes "seen: the second join carries no start time, and a start follows it" "${dir}/verbs.expected" "${dir}/verbs"
}

case_runs_that_never_queue_are_not_shown() {
    local dir="${TMP_ROOT}/board-unqueued"
    board_case "$dir"

    # A lock directory the watcher's pipe could be made in.
    mkdir -m 700 "${dir}/${LOCK_DIR_NAME}"

    TEST_LOCK_HELD=1 board_run "$dir" "$TEST_LOCK" -- sleep 3 2>/dev/null
    check "unqueued: the nested run ran" "0" "$?"
    check "unqueued: a nested run sends nothing" "absent" "$([[ -e "${dir}/calls.test-run" ]] && echo present || echo absent)"

    # A directory where the lock file belongs, so the lock cannot be opened but a pipe can be made.
    mkdir "${dir}/${LOCK_DIR_NAME}/lock"

    board_run "$dir" "$TEST_LOCK" -- sleep 3 2>/dev/null
    check "unqueued: the run without the lock ran" "0" "$?"
    check "unqueued: a run without the lock sends nothing" "absent" "$([[ -e "${dir}/calls.test-run" ]] && echo present || echo absent)"

    rmdir "${dir}/${LOCK_DIR_NAME}/lock"
    make_mailbox_stub "$dir"

    CLAUDE_CODE_SESSION_ID=sess-board TEST_LOCK_DASHBOARD="${dir}/dashboard" TEST_LOCK_ROOT="$dir" STUB_LOG="${dir}/log" \
        TEST_LOCK_MAILBOX="${dir}/mailbox-stub" "$AGENT_RUN" --agent aimpl-1 -- sleep 3 2>/dev/null
    check "unqueued: the agent-run run ran" "0" "$?"
    check "unqueued: an agent-run run sends nothing" "absent" "$([[ -e "${dir}/calls.test-run" ]] && echo present || echo absent)"
}

# A flock on PATH that finds the lock held, then fails to wait after the run has joined.
case_run_that_loses_its_wait_leaves_the_line() {
    local dir="${TMP_ROOT}/board-lost-wait" a_pid
    board_case "$dir"
    mkdir -p "${dir}/bin"
    printf '#!/bin/sh\n[ "$1" = -n ] && exit 1\nwhile [ ! -e "%s" ]; do sleep 0.1; done\nexit 1\n' "${dir}/fail-wait" > "${dir}/bin/flock"
    chmod +x "${dir}/bin/flock"

    PATH="${dir}/bin:${PATH}" board_run "$dir" "${dir}/test-lock-under-watch" -- sh -c "$UNTIL_FILE" _ "${dir}/release" 2>/dev/null &
    a_pid=$!
    track "$a_pid"

    wait_for "lost wait: the waiting run joins" 30 has_calls "$dir" join 1

    touch "${dir}/fail-wait"
    wait_for "lost wait: the run finishes on the board while its command runs" 30 has_calls "$dir" finish 1

    touch "${dir}/release"
    wait "$a_pid"
    wait_for_watcher_gone "lost wait" "$dir"

    printf 'test-run join --run KEY --joined-at TIME --command=sh -c %s _ %s\ntest-run finish --run KEY\n' "$UNTIL_FILE" "${dir}/release" > "${dir}/runs.expected"
    run_calls "$dir" > "${dir}/runs"
    same_bytes "lost wait: the run leaves the line" "${dir}/runs.expected" "${dir}/runs"
}

# A command that holds a line break goes as a token of its own.
case_board_gets_the_agent_and_a_command_of_two_lines() {
    local dir="${TMP_ROOT}/board-agent" a_pid
    board_case "$dir"
    make_mailbox_stub "$dir"

    STUB_LOG="${dir}/log" TEST_LOCK_MAILBOX="${dir}/mailbox-stub" \
        board_run "$dir" "${dir}/test-lock-under-watch" --agent aimpl-1 -- bash -c "${UNTIL_FILE}"$'\ntrue' _ "${dir}/release" 2>/dev/null &
    a_pid=$!
    track "$a_pid"

    wait_for "agent: the run joins" 30 has_calls "$dir" join 1

    touch "${dir}/release"
    wait "$a_pid"
    wait_for_watcher_gone "agent" "$dir"

    printf 'test-run join --run KEY --joined-at TIME --command bash -c %s\\ntrue _ %s --agent aimpl-1 --started-at TIME\ntest-run finish --run KEY\n' \
        "$UNTIL_FILE" "${dir}/release" > "${dir}/runs.expected"
    run_calls "$dir" > "${dir}/runs"
    same_bytes "agent: join carries the agent and the whole command" "${dir}/runs.expected" "${dir}/runs"
}

case_bad_seen_setting_is_ignored() {
    local value dir a_pid rc
    for value in 0 abc; do
        dir="${TMP_ROOT}/board-bad-seen-${value}"
        board_case "$dir"

        TEST_LOCK_SEEN_SECONDS="$value" board_run "$dir" "${dir}/test-lock-under-watch" -- sh -c "$UNTIL_FILE" _ "${dir}/release" >"${dir}/out" 2>"${dir}/err" &
        a_pid=$!
        track "$a_pid"

        wait_for "bad seen ${value}: the run joins" 30 has_calls "$dir" join 1

        touch "${dir}/release"
        wait "$a_pid"
        rc=$?
        wait_for "bad seen ${value}: the run finishes on the board" 15 has_calls "$dir" finish 1
        wait_for_watcher_gone "bad seen ${value}" "$dir"

        check "bad seen ${value}: exits with the command's exit code" "0" "$rc"
        same_bytes "bad seen ${value}: nothing on stdout" /dev/null "${dir}/out"
        printf 'test-lock: lock free — running\ntest-lock: released after Ns, exit 0\n' > "${dir}/err.expected"
        normalise < "${dir}/err" > "${dir}/err.normalised"
        same_bytes "bad seen ${value}: stderr is the lock's transcript alone" "${dir}/err.expected" "${dir}/err.normalised"
        check "bad seen ${value}: the board hears join and finish only" "2" "$(wc -l < "${dir}/calls.test-run" | tr -d ' ')"
    done
}

# A `read` exported into test-lock that, once the run has joined, sets the clock the watcher counts in
# back 100 s whenever a wait ends without a line, as a wall clock set back during the wait would.
case_clock_set_back_keeps_the_run_in_line() {
    local dir="${TMP_ROOT}/board-clock" a_pid

    board_case "$dir"

    (
        read() {
            local rc

            builtin read "$@"
            rc=$?

            ((rc == 0)) || [[ ! -e "$JOIN_RECORD" ]] || SECONDS=$((SECONDS - 100))

            return "$rc"
        }
        export -f read

        JOIN_RECORD="${dir}/calls.test-run" TEST_LOCK_SEEN_SECONDS=1 \
            board_run "$dir" "${dir}/test-lock-under-watch" -- sh -c "$UNTIL_FILE" _ "${dir}/release" 2>/dev/null
    ) &
    a_pid=$!
    track "$a_pid"

    wait_for "clock set back: the live run joins" 30 has_calls "$dir" join 1
    wait_for "clock set back: the watcher acts on a wait that ended after the join" 30 has_calls "$dir" '[a-z]*' 2

    check "clock set back: the live run is still in line" "no" "$(has_calls "$dir" finish 1 && echo yes || echo no)"

    touch "${dir}/release"
    wait "$a_pid"
    wait_for "clock set back: the run finishes on the board" 15 has_calls "$dir" finish 1
    wait_for_watcher_gone "clock set back" "$dir"

    printf 'join\nseen\nfinish\n' > "${dir}/verbs.expected"
    awk '{ print $2 }' "${dir}/calls.test-run" | uniq > "${dir}/verbs"
    same_bytes "clock set back: the board hears join, seen, then finish" "${dir}/verbs.expected" "${dir}/verbs"
}

# A pane teammate with no board node of its own. The dashboard CLI is the real one, so its lead lookup
# walks the real process tree, and the board app beneath it is a stub.
case_board_puts_a_pane_teammates_run_on_its_leads_node() {
    local dir="${TMP_ROOT}/board-mate" repo a_pid

    repo="$(dirname "$(dirname "$TEST_LOCK")")"
    board_case "$dir"
    mkdir "${dir}/home"
    HOME="${dir}/home" node --experimental-transform-types --input-type=module -e \
        "const registry = await import(process.argv[1]); registry.upsertRegistryNode('lead-sess', { internalId: 'lead-node', externalId: 'lead-sess:lead-node', key: null, parentId: null })" \
        "${repo}/tools/cli/src/dashboard/registry.ts" 2>/dev/null
    printf '#!/usr/bin/env bash\necho "$*" >> %q\n' "${dir}/board-calls" > "${dir}/app"
    # Stays the run's parent, with a command line that reads as a teammate of lead-sess.
    printf '#!/usr/bin/env bash\nshift 8\n"$@"\nexit $?\n' > "${dir}/teammate"
    chmod +x "${dir}/app" "${dir}/teammate"

    HOME="${dir}/home" CLAUDE_CODE_SESSION_ID=sess-mate TEST_LOCK_DASHBOARD="${repo}/bin/dashboard" \
        AI_WORKFLOW_APP_BIN="${dir}/app" TEST_LOCK_ROOT="$dir" \
        "${dir}/teammate" --agent-id impl@team-x --agent-name impl --team-name team-x --parent-session-id lead-sess \
        "${dir}/test-lock-under-watch" -- sh -c "$UNTIL_FILE" _ "${dir}/release" 2>/dev/null &
    a_pid=$!
    track "$a_pid"

    wait_for "pane teammate: the run joins" 30 grep -qs '^test-run join ' "${dir}/board-calls"

    check "pane teammate: it joins on the lead's node" "1" "$(grep -c -- '--session=lead-node' "${dir}/board-calls")"

    touch "${dir}/release"
    wait "$a_pid"
    wait_for "pane teammate: the run finishes on the board" 30 grep -qs '^test-run finish ' "${dir}/board-calls"
    wait_for_watcher_gone "pane teammate" "$dir"
}

# The CPU time a process and its children have used so far, in hundredths of a second.
tree_cpu_centiseconds() {
    local total=0 pid t cs children

    children="$(pgrep -P "$1")" || { echo "no child of ${1} to measure"; return 1; }

    for pid in "$1" $children; do
        t="$(ps -o time= -p "$pid" | tr -d ' ')"
        [[ -n "$t" ]] || { echo "ps printed no CPU time for ${pid}"; return 1; }
        cs="$(cpu_centiseconds "$t")" || { echo "unparseable CPU time '${t}' for ${pid}"; return 1; }
        total=$((total + cs))
    done

    echo "$total"
}

# ps prints CPU time as [dd-][hh:]mm:ss[.ss]: macOS shows hundredths, Linux whole seconds.
cpu_centiseconds() {
    awk '$0 !~ /^([0-9]+-)?([0-9]+:)*[0-9]+(\.[0-9]+)?$/ { exit 1 }
    {
        days = 0
        if (index($0, "-")) {
            days = substr($0, 1, index($0, "-") - 1)
            $0 = substr($0, index($0, "-") + 1)
        }
        n = split($0, part, ":")
        secs = 0
        for (i = 1; i <= n; i++) {
            secs = secs * 60 + part[i]
        }
        printf "%d\n", (days * 86400 + secs) * 100 + 0.5
    }' <<< "$1"
}

no_process() {
    ! kill -0 "$1" 2>/dev/null
}

no_process_matching() {
    ! pgrep -f "$1" >/dev/null
}

# Durations, pids and times vary run to run; everything else in a transcript is compared as it is.
normalise() {
    sed -E 's/(after) [0-9]+s/\1 Ns/; s/\(pid [0-9]+\)/(pid N)/; s/since [0-9]{4}-[0-9]{2}-[0-9]{2} [0-9:]{8}/since TIME/; s/held for [0-9hms]+/held for N/; s/lock for [0-9hms]+,/lock for Ns,/'
}

process_gone() {
    ! pgrep -f -- "$1" >/dev/null
}

# The pid given and every process that descends from it, found by walking parents.
process_tree() {
    ps -A -o pid=,ppid= | awk -v root="$1" '
        { parent[$1] = $2 }

        END {
            for (pid in parent) {
                for (at = pid; at != root && at in parent; at = parent[at]) {
                }

                if (at == root) {
                    print pid
                }
            }
        }'
}

wait_for() {
    local label="$1" deadline=$(($(date +%s) + $2))
    shift 2
    until "$@"; do
        if (($(date +%s) >= deadline)); then
            echo "FAIL: timed out waiting for: ${label}"
            FAIL=$((FAIL + 1))
            return 1
        fi
        sleep 0.1
    done
}

check() {
    if [[ "$2" == "$3" ]]; then
        echo "PASS: $1"
        PASS=$((PASS + 1))
    else
        echo "FAIL: $1"
        echo "  expected: $2"
        echo "  actual:   $3"
        FAIL=$((FAIL + 1))
    fi
}

same_bytes() {
    if cmp -s "$2" "$3"; then
        echo "PASS: $1"
        PASS=$((PASS + 1))
    else
        echo "FAIL: $1"
        echo "  expected bytes:"
        od -c "$2" | sed 's/^/    /'
        echo "  actual bytes:"
        od -c "$3" | sed 's/^/    /'
        FAIL=$((FAIL + 1))
    fi
}

cleanup() {
    [[ -f "${TMP_ROOT}/pids" ]] && xargs kill < "${TMP_ROOT}/pids" 2>/dev/null
    rm -rf "$TMP_ROOT"
}

main "$@"
