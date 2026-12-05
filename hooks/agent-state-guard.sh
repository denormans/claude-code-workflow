#!/bin/bash
# PreToolUse guard (Bash), FLOW-484: an in-process teammate shares its lead's session id, so the
# commands below would change the lead's recorded work rather than its own. For an in-process
# teammate, and for an agent that can't be identified, it refuses:
#   - `workflow-state record-entry` without --agent naming the caller's own agent id
#   - `workflow-state bypass`, which writes the session's shared state
#   - every `dashboard session` verb that writes the lead's board state (SESSION_VERBS below)
#   - `dashboard item consume --all` and `dashboard item withdraw --all`, which clear every item on
#     the lead's node; `--item <id>` stays allowed
# The main agent, a pane teammate (its own session, no agent_id) and an ordinary sub-agent pass
# untouched. Who is calling comes from the payload, never from the command.

set -euo pipefail

INPUT=$(cat)
if ! command -v jq >/dev/null 2>&1; then
  exit 0
fi
COMMAND=$(printf '%s' "$INPUT" | jq -r '.tool_input.command // empty' 2>/dev/null) || COMMAND=""
AGENT_ID=$(printf '%s' "$INPUT" | jq -r '.agent_id // empty' 2>/dev/null) || AGENT_ID=""

# Cheap checks first: this hook fires on every Bash call.
if [[ -z "$COMMAND" || -z "$AGENT_ID" ]]; then
  exit 0
fi
if [[ "$COMMAND" != *workflow-state* && "$COMMAND" != *dashboard* ]]; then
  exit 0
fi

# Without the helper nothing can be identified, so the agent counts as unknown.
ACTOR_KIND="unknown"
ACTOR_ID=""
ACTOR_LIB="$(dirname "${BASH_SOURCE[0]:-$0}")/lib/actor.sh"
if [[ "$AGENT_ID" =~ ^[A-Za-z0-9_-]+$ ]]; then
  ACTOR_ID="$AGENT_ID"
  if [[ -r "$ACTOR_LIB" ]] && source "$ACTOR_LIB"; then
    identify_actor "$INPUT"
  fi
fi
if [[ "$ACTOR_KIND" != "in-process-teammate" && "$ACTOR_KIND" != "unknown" ]]; then
  exit 0
fi

# Decided in Python, segment by segment, with the shared analyzer below. `|| RESULT=""`: a crash
# falls open, as in the other guards that share it.
if command -v python3 >/dev/null 2>&1; then
  # Read outside the command substitution: macOS's /bin/bash 3.2 can't parse this heredoc inside
  # $( ). read -d '' returns 1 at the heredoc's end, so its status is ignored.
  IFS= read -r -d '' ANALYZER <<'PY' || true
import os, sys
# The command arrives on fd 3, not in argv: Linux refuses a single argument over 128 KiB.
_command = os.fdopen(3, 'rb').read().decode('utf-8', 'surrogateescape')
sys.argv.insert(1, _command[:-1] if _command.endswith('\n') else _command)
import bisect, re, shlex

# FLOW-225 design decision: this segment tokenizer is duplicated, not extracted into a shared
# module, across the Bash guards -- see dashboard-enter-guard.sh (the canonical copy) for the full
# reasoning.

def raw_substitution_spans(command):
    # Defined in all seven hooks for the shared-analyzer byte-identical convention, but only
    # called by the three unconditional hooks (dangerous-command-guard.sh, no-verify-guard.sh,
    # pr-merge-guard.sh) -- dead code in the other four, on purpose; look for the call site in
    # THIS hook's own tail before assuming it's used here.
    #
    # shlex has no notion of command substitution, and by
    # the time a token reaches strip_shell_meta()/normalize_bin(), shlex has ALREADY erased whether
    # it came from a single- or double-quoted span -- both de-quote to the same plain text. A
    # per-token check built on that text cannot tell 'docs: `pkill` is banned' (single-quoted,
    # backtick is LITERAL, bash never runs it) apart from the same text double-quoted (backtick IS
    # a real command substitution, bash executes it) -- confirmed against real bash for both, plus
    # an unquoted form, an escaped backtick outside any quote (also literal), and an apostrophe
    # inside the double-quoted span before the backtick (still a real substitution). An earlier
    # attempt checked spans per shlex TOKEN and had exactly this blind spot -- caught immediately
    # by its own new test suite regressing the single-quoted control from ALLOW to BLOCK, before
    # ever reaching a hook file.
    #
    # This function instead scans the RAW command text directly, the same way strip_comments() and
    # is_outside_quotes() do, tracking single- and double-quote state (and $(...) nesting) with the
    # same backslash-escape-parity rule used everywhere else on this ticket, and extracts a
    # backtick or $(...) span's inner text ONLY when it is found outside a real single quote --
    # single quotes suppress command substitution entirely in real bash, the one quote state that
    # matters for this specific decision. Callers check each returned span with the same bare-
    # word/flag regex their own PARSE_FAILED fallback already uses; a nested substitution's content
    # is still caught by that regex without recursing, since the outer span's extracted text simply
    # contains the inner one.
    #
    # ACCEPTED OVER-BLOCK, measured and stated rather than left implicit:
    # this text-level bare-word check cannot tell a substitution that EXECUTES the guarded word
    # apart from one that merely MENTIONS it in data the substitution reads or searches --
    # confirmed against real bash for a filename containing it ('cat /tmp/pkill-notes.txt'), a
    # grep pattern for it ('grep pkill /var/log/x.log'), and a git log search for it
    # ('git log --grep=pkill'), all with bash NEVER running the guarded command, all now BLOCKED
    # anyway. Deliberate, not an oversight: this is the same trade the PARSE_FAILED fallback
    # already makes everywhere else in this file (bare-word text matching, fails toward
    # blocking), reused here rather than invented fresh.
    #
    # CONSIDERED AND REJECTED: running the segment analyzer recursively on each span's text, so
    # only a genuine COMMAND-POSITION token match would block (the cat-filename and git---grep=
    # cases above would clear, since the word there is embedded in a longer token, not a
    # standalone one). Rejected for two reasons, not merely left undone: first, it would not
    # even close the gap -- the grep-argument case above ('grep pkill ...') has the guarded word
    # as its OWN token, which the anywhere-in-segment matching this file already uses elsewhere
    # (Shape 4, no-verify-guard.sh) would still catch, so the reduction in false positives is
    # partial, not complete. Second, and more decisive on this ticket specifically: it would mean
    # recursively invoking strip_heredocs()/strip_comments()/shlex-tokenize/segment-split inside
    # a span, then re-threading each of the three callers' own DIFFERENT guarded-pattern logic
    # (bare killer word, git+flag, gh+pr+merge+admin) through that recursive result -- new surface
    # area for exactly the class of defect this ticket has hit five times already. The over-block
    # is inconvenient, not dangerous; the recursive alternative's own risk was judged larger than
    # the imprecision it would only partially fix.
    spans = []
    squote = False
    dquote = False
    bs_run = 0
    i = 0
    n = len(command)
    while i < n:
        c = command[i]
        outside = not squote
        if outside and c == '\\':
            bs_run += 1
            i += 1
            continue
        escaped = outside and (bs_run % 2 == 1)
        bs_run = 0
        if escaped:
            i += 1
            continue
        if squote:
            if c == "'":
                squote = False
            i += 1
            continue
        if c == "'" and not dquote:
            squote = True
            i += 1
            continue
        if c == '"':
            dquote = not dquote
            i += 1
            continue
        if c == '$' and i + 1 < n and command[i + 1] == '(':
            depth = 1
            j = i + 2
            start = j
            while j < n and depth > 0:
                if command[j] == '(':
                    depth += 1
                elif command[j] == ')':
                    depth -= 1
                j += 1
            spans.append(command[start:j - 1] if depth == 0 else command[start:])
            i = j
            continue
        if c == '`':
            j = i + 1
            while j < n and command[j] != '`':
                if command[j] == '\\' and j + 1 < n:
                    j += 2
                    continue
                j += 1
            spans.append(command[i + 1:j])
            i = j + 1 if j < n else n
            continue
        i += 1
    return spans

def strip_shell_meta(tok):
    # A subshell/negation/substitution operator ('(', '$(', backtick, '!') is not in
    # punctuation_chars, so it fuses onto an adjacent word instead of becoming its own token:
    # '(dashboard', '$(dashboard' never equal 'dashboard'. Strip both ends before comparing
    # (FLOW-225 blind spot B).
    while True:
        if tok.startswith('$('):
            tok = tok[2:]
        elif tok[:1] in ('(', '`', '!'):
            tok = tok[1:]
        else:
            break
    while tok[-1:] in (')', '`'):
        tok = tok[:-1]
    return tok

def normalize_bin(tok):
    # Basename so a path to the binary ('/usr/bin/dashboard') still matches.
    return strip_shell_meta(tok).rsplit('/', 1)[-1]

INTERPRETERS = {'bash', 'sh', 'zsh', 'ksh', 'dash', 'eval', 'perl', 'ruby', 'xargs'}

def is_interpreter(tok):
    name = normalize_bin(tok)
    return name in INTERPRETERS or name.startswith('python')

def line_fragments(line):
    # A FIFTH escape-blind
    # site, independent of the four already closed. This function used to split the raw line on
    # anything outside [A-Za-z0-9_./], quote- and escape-blind by construction -- an interpreter
    # name broken by a backslash ('b\ash') or a quote ('"b"ash') disintegrated into fragments that
    # match nothing in INTERPRETERS, so line_has_interpreter() read the opener line as consumer-
    # free and strip_heredocs() deleted the body as inert data -- while bash pipes that same body
    # to a real shell that runs it. Confirmed against real bash for both the backslash-split and
    # quote-split shapes.
    #
    # Ported, not re-derived: the same backslash-escape-parity rule as strip_comments() and
    # is_outside_quotes() (see either for the mechanism), carrying the FULL $(...) stack from
    # is_outside_quotes() too -- not just the squote/dquote flags -- because this function's own
    # "quote-naive on purpose" trade-off (below) depends on it. A first attempt using only
    # squote/dquote flags broke that trade-off: an opener line whose closing quote genuinely lives
    # several lines later would let the FIRST quote character swallow the rest of the line into one
    # fragment, hiding a data-sink name like 'cat' inside "$(cat <<'EOF'" the same way the escaped
    # forms hide an interpreter -- caught by testing that exact case from the paragraph below before
    # trusting this fix, not by inspection. The stack fixes it: a '$(' pushes a FRESH, unquoted
    # context (real shell semantics -- quoting does not cross a $() boundary), so a data-sink or
    # interpreter name inside one is still recognized as its own fragment even while the line's own
    # outer quote never closes on this line.
    #
    # Quote-naive REMAINS the right call for a quote that is still open at end of line with no
    # $(...) to reset it: the opener line is very often the FIRST line of a construct whose closing
    # quote lives several lines later (e.g. "$(cat <<'EOF' ... EOF)" ), so shlex.split on just this
    # one line routinely raises on an unterminated quote for perfectly legitimate data heredocs.
    # Trailing content swallowed into one fragment this way matches nothing in INTERPRETERS or
    # DATA_SINKS either, which only ever pushes toward NOT stripping -- the safe direction, same
    # trade this file makes everywhere else.
    fragments = []
    current = []
    stack = [{'squote': False, 'dquote': False}]
    bs_run = 0
    i = 0
    n = len(line)
    while i < n:
        c = line[i]
        top = stack[-1]
        outside = not top['squote'] and not top['dquote']
        if outside and c == '\\':
            bs_run += 1
            i += 1
            continue
        escaped = outside and (bs_run % 2 == 1)
        bs_run = 0
        if escaped:
            current.append(c)
            i += 1
            continue
        if top['squote']:
            if c == "'":
                top['squote'] = False
            else:
                current.append(c)
            i += 1
            continue
        if top['dquote']:
            if c == '\\' and i + 1 < n:
                current.append(line[i + 1])
                i += 2
                continue
            if c == '"':
                top['dquote'] = False
                i += 1
                continue
            if c == '$' and i + 1 < n and line[i + 1] == '(':
                stack.append({'squote': False, 'dquote': False})
                i += 2
                continue
            current.append(c)
            i += 1
            continue
        if c == "'":
            top['squote'] = True
            i += 1
            continue
        if c == '"':
            top['dquote'] = True
            i += 1
            continue
        if c == '$' and i + 1 < n and line[i + 1] == '(':
            stack.append({'squote': False, 'dquote': False})
            i += 2
            continue
        if c == ')' and len(stack) > 1:
            stack.pop()
            i += 1
            continue
        if re.match(r'[A-Za-z0-9_./]', c):
            current.append(c)
            i += 1
            continue
        if current:
            fragments.append(''.join(current))
            current = []
        i += 1
    if current:
        fragments.append(''.join(current))
    return fragments
WRAPPERS = {'env', 'nohup', 'setsid', 'timeout', 'time', 'stdbuf', 'nice', 'sudo', 'doas', 'command', 'exec'}

def consumer_words(line):
    # The word that actually reads a heredoc's body: the first real command word on the opener
    # line (after skipping leading VAR=value assignments), and the first word of each pipeline
    # stage after it -- 'cat <<EOF | bash' redirects the heredoc into cat's stdin, but cat's own
    # stdout is what's piped into bash's stdin next, and bash EXECUTES whatever it reads from
    # stdin by default. Quote-naive on purpose, matching line_fragments()'s own trade-off and for
    # the same reason: the opener line can have a quote that closes several lines later, and a
    # plain whitespace/pipe split still finds the right WORD POSITIONS without needing to resolve
    # that quote.
    #
    # Also skips a run of known WRAPPER commands before
    # taking the consumer word, the same way it already skips VAR=value assignments -- a NAMED
    # interpreter is caught anywhere on the opener line (line_has_interpreter() scans every
    # fragment), but an OPAQUE one was checked only in consumer position, so
    # 'cat <<EOF | env $CMD' walked straight through: 'env' is not itself an interpreter, is not
    # opaque, and consumer_words() stopped there without ever looking at '$CMD'. Same interpreter,
    # same pipeline stage, opposite verdict, decided only by whether the name happened to be
    # spelled out or wrapped. Confirmed against real bash for 'env $CMD' and 'nohup $CMD'.
    #
    # This WRAPPERS set is the same list FLOW-225's old KILLER_AT_COMMAND_POSITION regex carried
    # before this ticket deleted it -- its resurrection here is legitimate where its original use
    # was not. As an EXHAUSTIVE gate on command position (the old design), anything missing from
    # the list became a fail-open. As a SKIP list (this one), anything missing from it just leaves
    # the word in consumer position, still checked by line_has_interpreter()/the opaque check --
    # an incomplete skip list costs precision, not safety, the opposite failure direction.
    #
    # Not covered here: a wrapper that takes its OWN argument before the real consumer
    # ('timeout 5 $SHELL', 'nice -n 10 $SHELL') hides an opaque consumer from this function, since
    # only the bare wrapper NAME is skipped. dangerous-command-guard.sh reads every word of the
    # whole command outside the heredoc bodies instead of resolving a consumer, so it blocks these shapes;
    # the other guards sharing this function do not.
    words = []
    for stage in line.split('|'):
        stage = stage.strip()
        parts = stage.split()
        i = 0
        while i < len(parts):
            if re.match(r'^[A-Za-z_][A-Za-z0-9_]*=', parts[i]):
                i += 1
                continue
            if parts[i] in WRAPPERS:
                i += 1
                continue
            break
        if i < len(parts):
            words.append(parts[i])
    return words

def is_opaque_expansion(word):
    w = word
    if len(w) >= 2 and w[0] in ('"', "'") and w[-1] == w[0]:
        w = w[1:-1]
    return w.startswith('$') or w.startswith('`')

def line_has_interpreter(line):
    # Imprecise word boundaries only make this MORE likely to (safely) decline to strip, never less.
    if any(is_interpreter(f) for f in line_fragments(line)):
        return True
    # INTERPRETERS is a fixed enumeration, and an
    # enumeration cannot be completed against a value only known at runtime -- $SHELL, ${CMD}, a
    # command substitution used as the consumer, or any other opaque expansion in CONSUMER POSITION
    # reads as "not a known interpreter" and its heredoc body was stripped as inert data, even
    # though bash resolves it to a real interpreter and executes the body for real. Confirmed
    # exploitable against real bash for nine opaque forms in consumer/pipeline-target position
    # ($SHELL, ${SHELL}, a quoted "$SHELL", $CMD, $CMD with an argument, $X, ${X}, a $(...)
    # substitution, and a backtick substitution).
    #
    # Fixed by deciding on the DECISION, not the enumeration: this cannot be resolved by name, so
    # any opaque expansion found specifically at a CONSUMER POSITION (this function's own
    # consumer_words(), not every word on the line) is treated as POSSIBLY an interpreter and
    # declines to strip -- failing toward blocking, this file's governing trade throughout.
    # Deliberately scoped to consumer position only, not the whole line: an earlier, unproven
    # version of this fix keyed on "does the line contain any unresolvable expansion at all" and
    # measured against real bash before being adopted -- it would have false-blocked six legitimate
    # forms that carry an expansion in a REDIRECT TARGET or PATH, not the consumer (cat <<EOF >
    # "$FILE"; >> $LOG; > ${DIR}/f; > out-$(date +%s).txt; > /tmp/$USER.txt; and a leading
    # VAR=value assignment before the real consumer, EDITOR=$CMD cat <<EOF > f) -- none of those
    # six has an expansion in consumer position, so none is affected by this narrower version,
    # confirmed unchanged against real bash before adopting it either.
    for word in consumer_words(line):
        if is_opaque_expansion(word):
            return True
    return False

# line_has_interpreter() alone is a BLOCKLIST, so its failure
# axis is membership -- a consumer name absent from the set (an env-var interpreter like $SHELL /
# ${INTERP}, or an interpreter this list never named: node, deno, bun, awk, php, lua, tclsh, ...)
# reads as "not an interpreter" and gets stripped, executing right through the guard. Chasing
# interpreter names is unbounded and can never reach $SHELL. Invert it for the STRIP decision:
# strip only when the consumer is a known DATA-SINK (an allowlist), not merely when no known
# interpreter was spotted. An unrecognized consumer declines to strip and costs a false-block --
# the accepted trade for this ticket, not an oversight; growing this set requires evidence of real
# usage (grepped, not guessed), never speculative padding. Keep line_has_interpreter() too, ANDed
# in: a whitelisted consumer piped into an interpreter later on the same line (cat <<EOF | bash)
# must still decline.
DATA_SINKS = {'cat'}  # the only data-sink command word observed feeding a heredoc in this repo's
                       # tracked, non-test-fixture files -- re-derive with (run from the repo root):
                       #   git grep -hoE "^[[:space:]]*[A-Za-z0-9_./-]+[^<]*<<-?['\"]?[A-Za-z_]" -- ':!hooks/test-*.sh' | awk '{print $1}' | sort -u
                       # (test-*.sh excluded: they contain this fix's own adversarial bash/sh/eval
                       # heredoc fixtures, not real usage. Captures the LINE's first word, not the
                       # word adjacent to '<<' -- an earlier version of this check matched adjacency
                       # and was blind to 'cat >&2 <<EOF', 10 of this repo's 11 production heredocs,
                       # since '2' sits between '>&' and '<<'; that is fixed here, not repeated.)
                       # The python3 heredoc lines in these hooks also match; python3 runs its heredoc as code, so it is never a sink.

def is_data_sink(tok):
    return normalize_bin(tok) in DATA_SINKS

def line_has_data_sink(line):
    return any(is_data_sink(f) for f in line_fragments(line))

def is_outside_quotes(line, pos):
    # Track quote state with a stack so a command substitution $(...) inside a double-quoted
    # string starts a FRESH parsing context (real shell semantics: quoting does not cross into a
    # $() boundary) -- otherwise a legitimate heredoc used to build a quoted "$(cat <<'EOF' ...)"
    # argument would be misread as "inside quotes" and treated as free text.
    #
    # Escape-blindness. This is the SECOND copy of the same
    # state machine as strip_comments() (see strip_comments()'s own Escape-blindness paragraph below for the full story) -- the
    # duplication note below explains why the fix could not simply move with a single edit: a
    # change meant for one must be applied to BOTH by hand, and a previous fix touched only the other
    # copy. An escaped quote outside any quoting ('\'' or '\"') is a literal quote character in
    # real bash, not a real quote-open; treating it as one here desyncs this function's tracked
    # nesting from bash's real one, which strip_heredocs() (the only caller) relies on to decide
    # whether a '<<' opener is genuinely outside quotes. Confirmed exploitable end to end: a
    # heredoc opener that is really INSIDE a quoted string (bash never treats it as an opener at
    # all) was read as a live opener here, so strip_heredocs() deleted the following lines --
    # killer included -- before the tokenizer ever ran. No parse failure, no fallback, nothing
    # reaches the token stream at all. Fixed with the SAME rule as strip_comments(), ported here
    # rather than re-derived: backslash-escape parity is tracked incrementally in the same single
    # pass, and a quote-open character is treated as escaped only when an ODD number of
    # backslashes immediately precedes it.
    stack = [{'squote': False, 'dquote': False}]
    i = 0
    n = len(line)
    bs_run = 0
    while i < pos and i < n:
        c = line[i]
        top = stack[-1]
        outside = not top['squote'] and not top['dquote']
        if outside and c == '\\':
            bs_run += 1
            i += 1
            continue
        escaped = outside and (bs_run % 2 == 1)
        bs_run = 0
        if top['squote']:
            if c == "'":
                top['squote'] = False
            i += 1
            continue
        if top['dquote']:
            if c == '\\' and i + 1 < n:
                i += 2
                continue
            if c == '"':
                top['dquote'] = False
                i += 1
                continue
            if c == '$' and i + 1 < n and line[i + 1] == '(':
                stack.append({'squote': False, 'dquote': False})
                i += 2
                continue
            i += 1
            continue
        if c == "'" and not escaped:
            top['squote'] = True
            i += 1
            continue
        if c == '"' and not escaped:
            top['dquote'] = True
            i += 1
            continue
        # UNPROVEN, kept anyway for consistency with the escape-parity rule applied everywhere
        # else in this function: no concrete exploit was constructed for an escaped '$(' or
        # ')' here (checked against real bash for '\$(ls)', '$(ls\)', a real '$(ls)', and
        # '\$x' -- all measure identically with or without this guard). Not a confirmed row
        # like the quote-open fix above it -- do not extend this pattern further without a
        # concrete reproduction the way the quote-open and comment-boundary ones got.
        if c == '$' and not escaped and i + 1 < n and line[i + 1] == '(':
            stack.append({'squote': False, 'dquote': False})
            i += 2
            continue
        if c == ')' and not escaped and len(stack) > 1:
            stack.pop()
            i += 1
            continue
        i += 1
    top = stack[-1]
    return not top['squote'] and not top['dquote']
CASE_RE = re.compile(r'\bcase\b')
HEREDOC_RE = re.compile(r"(?<!<)<<(-?)\s*(['\"]?)([A-Za-z_][A-Za-z0-9_]*)\2")

def strip_heredocs(command):
    # A heredoc BODY is data only when
    # its consumer is a known DATA-SINK and no interpreter appears anywhere on the opener line, and
    # a '<<' is only a real heredoc opener when it occurs OUTSIDE any quoted span. Getting any of
    # these wrong is dangerous in a different direction: treating an interpreter-fed heredoc (or
    # one fed to an unrecognized, unwhitelisted consumer) as data lets its body run right through
    # the guard; treating a quoted '<<' as a real opener can delete real command text between it
    # and an unrelated later line that happens to equal the (fake) delimiter. The governing rule
    # for all three: when unsure, do NOT strip -- leaving text for the tokenizer to see fails
    # toward blocking, the safe direction for a guard; stripping is only the safe choice when every
    # check is affirmatively clear.
    lines = command.split('\n')
    n = len(lines)

    # O(n^2) for a run of unterminated data-sink heredoc
    # openers. Each opener that never finds its delimiter used to scan every remaining line
    # looking for one, the same cost class already fixed in strip_comments -- a per-candidate O(n)
    # scan, repeated once per candidate. Fixed by precomputing a content -> sorted line-index map
    # once (raw, and tab-stripped for the '<<-' dash form) and bisecting into it, so an
    # unterminated opener no longer costs O(n) all by itself.
    raw_index = {}
    dash_index = {}
    for idx, ln in enumerate(lines):
        raw_index.setdefault(ln, []).append(idx)
        dash_index.setdefault(ln.lstrip('\t'), []).append(idx)

    # Fail closed. Stripping a body is the only thing in this function that can create an allow;
    # leaving it in only gives the tokenizer more text to refuse. A body is stripped only when:
    #  - the opener's line starts outside every quote and ambiguous is unset (quote state is
    #    carried across kept lines, never across a stripped body), the line before it does not
    #    end in a backslash, and the line itself does not end in one;
    #  - its '<<' is outside every quote, and the delimiter is the whole word after it;
    #  - no '$(' is opened after the '<<' on that line, even one that closes on the same line, the
    #    substitution depth at the end of the line equals the depth at the '<<', and the line ends
    #    outside every quote;
    #  - the line names a data sink and no interpreter, and a delimiter line follows;
    #  - inside a substitution, no body line starts with the delimiter.
    # The scanner models quotes and $( ... ) nesting. A $'...', ${...}, $[, (( or $((, <( or >(,
    # a # outside quotes, a backtick, a case inside $( ... ), or any opener that is kept sets
    # ambiguous for the rest of the command: no later body is stripped. The second return value
    # says the view is unreliable: a line containing '<<' was met once ambiguous was set, so the
    # guard then refuses any command that names a protected command.
    quote = None
    ambiguous = False
    unreliable = False
    frames = []
    parens = 0
    mark_clean = False
    mark_depth = 0
    mark_stable = False

    def scan_line(text, mark=-1):
        nonlocal quote, ambiguous, parens, mark_clean, mark_depth, mark_stable
        escaped = False
        mark_clean = False
        mark_depth = 0
        pushed = False
        mark_seen = False
        mark_pushed = False
        k = 0
        size = len(text)
        while k < size:
            c = text[k]
            if k == mark:
                mark_clean = quote is None
                mark_depth = len(frames)
                mark_seen = True
            k += 1
            if quote == "'":
                if c == "'":
                    quote = None
                continue
            if escaped:
                escaped = False
                continue
            if c == '\\':
                escaped = True
            elif c == '`':
                ambiguous = True
            elif c == '$':
                nxt = text[k:k + 1]
                if nxt == '{' or nxt == '[' or (nxt == "'" and quote is None):
                    ambiguous = True
                elif nxt == '(':
                    frames.append((quote, parens))
                    quote = None
                    parens = 0
                    pushed = True
                    mark_pushed = mark_pushed or mark_seen
                    k += 1
            elif quote == '"':
                if c == '"':
                    quote = None
            elif c == "'" or c == '"':
                quote = c
            elif c == '(':
                if text[k - 2:k - 1] in ('(', '<', '>') or text[k:k + 1] == '(':
                    ambiguous = True
                parens += 1
            elif c == ')':
                if parens > 0:
                    parens -= 1
                elif frames:
                    quote, parens = frames.pop()
            elif c == '#':
                ambiguous = True
        mark_stable = len(frames) == mark_depth and not mark_pushed
        if (pushed or frames) and CASE_RE.search(text):
            ambiguous = True

    def ends_in_backslash(text):
        return (len(text) - len(text.rstrip('\\'))) % 2 == 1

    result = []
    i = 0
    while i < n:
        line = lines[i]
        start_clean = quote is None and not ambiguous \
            and not (i > 0 and ends_in_backslash(lines[i - 1]))
        m = None
        for candidate in HEREDOC_RE.finditer(line):
            if not is_outside_quotes(line, candidate.start()):
                continue
            # An escaped
            # '<' right before '<<' ('\<<EOF') is a literal character in real bash, not a heredoc
            # opener at all -- confirmed against real bash for backslash counts 0-4 -- so the
            # following lines are never absorbed as a body; they run as ordinary, separate
            # commands. is_outside_quotes() answers a different question (is this position inside
            # a QUOTE) and says "outside" correctly here, since there is no quoting in play at
            # all; escaping the operator itself is a separate axis this loop was not checking.
            # Same parity rule as every other site on this ticket, applied to the characters
            # immediately preceding the match instead of a quote/trigger character: an ODD run of
            # backslashes right before the match means it is escaped. Bounded, not a rescan risk:
            # the backslash run counted here is local to and never overlaps a NEXT candidate's own
            # run within the same line, so the total cost across every candidate in one line is at
            # most that line's own length, not the whole remaining command.
            bs_count = 0
            j = candidate.start() - 1
            while j >= 0 and line[j] == '\\':
                bs_count += 1
                j -= 1
            if bs_count % 2 == 1:
                continue
            m = candidate
            break
        # The delimiter is the whole word after '<<': NAME, 'NAME' or "NAME", ended by whitespace,
        # end of line or an unquoted ; | & < > ). Any other word shape is kept, never parsed.
        whole_word = m is not None and line[m.end():m.end() + 1] in ('', ' ', '\t', ';', '|', '&', '<', '>', ')')
        opener_clean = start_clean and whole_word and not ends_in_backslash(line)
        scan_line(line, m.start() if m is not None else -1)
        if opener_clean and mark_clean and mark_stable and quote is None and not ambiguous \
                and line_has_data_sink(line) and not line_has_interpreter(line):
            dash = m.group(1) == '-'
            delim = m.group(3)
            index = dash_index if dash else raw_index
            candidates = index.get(delim, [])
            pos = bisect.bisect_right(candidates, i)
            if pos < len(candidates):
                close_idx = candidates[pos]
                # Inside a substitution bash ends a body at any line that starts with the
                # delimiter and holds a ')' later. The cases are not told apart: such a body is
                # kept, and the opener with it.
                starts_with_delim = mark_depth > 0 and any(
                    (lines[body_idx].lstrip('\t') if dash else lines[body_idx]).startswith(delim)
                    for body_idx in range(i + 1, close_idx))
                if not starts_with_delim:
                    result.append(line)
                    i = close_idx + 1
                    continue
        if m is not None:
            ambiguous = True
        if ambiguous and '<<' in line:
            unreliable = True
        result.append(line)
        i += 1
    return '\n'.join(result), unreliable
def strip_comments(command):
    # Quote state must be evaluated across the
    # WHOLE command, not per line -- is_outside_quotes() builds a fresh stack every call, so a
    # quote opened on an earlier physical line was invisible when checking a '#' on a later one,
    # and a '#' inside a multi-line quoted string read as a real comment starter, discarding a
    # genuine command that followed once the string closed.
    #
    # Quote state must be evaluated over the
    # ACCUMULATED OUTPUT kept so far, not the original command -- a quote character INSIDE a
    # comment that gets stripped must not poison the quote state at a later '#', since bash never
    # lets a stripped comment affect quoting ('# don't' followed on a later line by '# it's': the
    # apostrophe in the first comment is gone once it is stripped, so it cannot leave the second
    # comment looking quoted). Checking against the ORIGINAL command let exactly that happen,
    # producing an unbalanced-quote ValueError that fell open on a real invocation. Per-line
    # evaluation got this particular shape right by accident; whole-command evaluation
    # against the wrong string did not. is_outside_quotes() itself needed no change --
    # it already treats '\n' as an ordinary character. '\n' is also a word-start character here,
    # alongside space and tab. (The trigger set grew further after this: ';', '|', and
    # '&' were added as word-start characters too -- see the Escape-blindness paragraph below for
    # the full current set and the escape-awareness it needed.) The start of a new physical line is a word boundary.
    #
    # O(n^2). The previous implementation called
    # is_outside_quotes() once per '#', and that function RE-DERIVES the entire quote stack from
    # scratch on every call (a fresh O(i) scan), for O(n) '#' characters in the worst case (one
    # per line). A large file written through a heredoc reproduces this: 8000 comment lines took
    # 22.35s, long enough to trip a harness timeout on a routine command. Fixed by tracking the
    # SAME quote-state stack incrementally, one character at a time, in a single pass -- state is
    # already correct by the time a '#' is reached, no re-derivation, O(n) overall.
    #
    # This duplicates is_outside_quotes()'s state machine rather than calling it, because the two
    # need to stay independent: is_outside_quotes() is used by strip_heredocs elsewhere in this
    # file, and sharing the state machine here would let a change meant for one silently move the
    # other. THE COST OF THAT INDEPENDENCE: a fix to one copy does not reach the
    # other automatically, and an escape-parity fix (below) was applied ONLY here, leaving
    # is_outside_quotes() with the identical defect, live and exploitable, until it was caught
    # (see is_outside_quotes()'s own Escape-blindness paragraph above for the mechanism and payload). BOTH copies carry the escape-parity
    # rule -- a future change to that rule belongs in both functions by hand; there
    # is no shared helper to edit once. A stripped (discarded) comment's characters never advance this
    # stack, which preserves the invariant that a comment's own quote characters must not
    # affect quote state at a later position -- by construction: the stack simply never advances
    # past a character that was never kept.
    #
    # Escape-blindness. The trigger-set fix (adding ';', '|', '&' to the comment-boundary trigger
    # set) and the PRE-EXISTING
    # quote-open checks below both inspected a raw neighbouring character with no notion of
    # backslash-escaping -- an ESCAPED trigger character ('\;', '\|', '\&', '\ ') is a literal
    # character in real bash, not an operator, so the '#' right after it starts no comment at all;
    # an ESCAPED quote ('\'' or '\"') outside any quoting is a literal quote character in real
    # bash, not a real quote-open. Both were treated as the real thing. The quote-open miss is the
    # more serious of the two: it can desync our tracked quote nesting from bash's real one by
    # exactly one transition (an escaped quote closes OUR fictitious context one quote early),
    # after which a '#' we see as "outside" is genuinely inside a real bash string to bash itself
    # -- confirmed exploitable end to end: a real invocation placed after that point was silently
    # erased from the token stream with no parse failure to trip the safety-net fallback.
    #
    # Fixed by tracking backslash-escape parity incrementally in the same single pass (no backward
    # rescanning, which would reintroduce the O(n^2) cost documented above): a run of consecutive
    # backslashes outside any quote is counted as it is scanned, and a trigger character or a
    # quote-open character is treated as escaped only when an ODD number of backslashes
    # immediately precedes it -- an escaped backslash pairs off (even count) and leaves the
    # following character genuinely unescaped, matching real bash's own escaping rule.
    #
    # NOT fixed here, by deliberate choice: '(' and ')' are NOT in the trigger set above, even
    # though bash treats a '#' right after either as a real comment start too (confirmed against
    # real bash: both '(ls)#c<newline><killer>' and 'echo $(ls)#c; <killer>' block correctly
    # here, matching bash, with no change needed). The reason is that ')' is ambiguous in a way
    # ';', '|', and '&' are not: a ')' can close a real group/subshell (a boundary, like the
    # operators above) OR end a '$(...)' command substitution fused into the MIDDLE of a
    # surrounding word (not a boundary at all) -- and this character-level scan, unlike the
    # tokenizer below, cannot tell those two apart. Adding ')' as an unconditional trigger would
    # risk treating the command-substitution case as a comment start when it is not one --
    # stripping real command text bash would actually run, the dangerous over-strip direction
    # this file spends the rest of its comments avoiding. Leaving it out costs nothing observed
    # so far: bash already runs a '#' right after ')' as a comment in the boundary case, and
    # this scan's failure to strip it there only leaves extra text for the tokenizer to see,
    # which fails toward BLOCKING -- the safe direction, not a live gap.
    stack = [{'squote': False, 'dquote': False}]
    n = len(command)
    result = []
    bs_run = 0
    prev_escaped = False
    i = 0
    while i < n:
        c = command[i]
        top = stack[-1]
        outside = not top['squote'] and not top['dquote']
        if outside and c == '\\':
            bs_run += 1
            result.append(c)
            i += 1
            continue
        escaped = outside and (bs_run % 2 == 1)
        bs_run = 0
        if c == '#' and outside and (len(result) == 0 or (result[-1] in (' ', '\t', '\n', ';', '|', '&') and not prev_escaped)):
            nl = command.find('\n', i)
            if nl == -1:
                break
            i = nl
            continue
        if top['squote']:
            if c == "'":
                top['squote'] = False
            result.append(c)
            i += 1
            continue
        if top['dquote']:
            if c == '\\' and i + 1 < n:
                result.append(c)
                result.append(command[i + 1])
                i += 2
                continue
            if c == '"':
                top['dquote'] = False
                result.append(c)
                i += 1
                continue
            if c == '$' and i + 1 < n and command[i + 1] == '(':
                stack.append({'squote': False, 'dquote': False})
                result.append(c)
                result.append(command[i + 1])
                i += 2
                continue
            result.append(c)
            i += 1
            continue
        if c == "'" and not escaped:
            top['squote'] = True
            result.append(c)
            i += 1
            continue
        if c == '"' and not escaped:
            top['dquote'] = True
            result.append(c)
            i += 1
            continue
        # UNPROVEN, kept anyway for consistency -- see is_outside_quotes()'s matching guard
        # for the checked-but-not-confirmed shapes. Do not extend this pattern further without
        # a concrete reproduction.
        if c == '$' and not escaped and i + 1 < n and command[i + 1] == '(':
            stack.append({'squote': False, 'dquote': False})
            result.append(c)
            result.append(command[i + 1])
            i += 2
            continue
        if c == ')' and not escaped and len(stack) > 1:
            stack.pop()
            result.append(c)
            i += 1
            continue
        result.append(c)
        prev_escaped = escaped
        i += 1
    return ''.join(result)
# shlex strips quotes, so a quoted '(' or ';' would reach the splitting below looking like an
# unquoted one. Those characters, and a newline, are swapped for private-use ones while they are
# quoted or escaped, and swapped back in each token. A backslash-newline outside single quotes is
# a line continuation and is removed, as bash joins the two lines.
QUOTED_SYNTAX = {'(': '', ')': '', ';': '', '&': '', '|': '',
                 '\n': ''}
UNQUOTED_SYNTAX = {masked: char for char, masked in QUOTED_SYNTAX.items()}

def mask_quoted_syntax(text):
    out = []
    quote = None
    i = 0
    while i < len(text):
        c = text[i]
        if c == '\\' and quote != "'" and i + 1 < len(text):
            if text[i + 1] == '\n':
                i += 2
                continue
            out.append(c)
            out.append(QUOTED_SYNTAX.get(text[i + 1], text[i + 1]))
            i += 2
            continue
        if quote is None:
            if c in ('"', "'"):
                quote = c
            out.append(c)
        elif c == quote:
            quote = None
            out.append(c)
        else:
            out.append(QUOTED_SYNTAX.get(c, c))
        i += 1
    return ''.join(out)

def unmask_quoted_syntax(token):
    return ''.join(UNQUOTED_SYNTAX.get(char, char) for char in token)

PARSE_FAILED = False
HEREDOC_TEXT, VIEW_UNRELIABLE = strip_heredocs(sys.argv[1])
try:
    lex = shlex.shlex(
        mask_quoted_syntax(strip_comments(HEREDOC_TEXT)),
        posix=True, punctuation_chars='&|;()\n')
    lex.whitespace_split = True
    lex.whitespace = lex.whitespace.replace('\n', '')
    lex.commenters = ''
    tokens = list(lex)
except ValueError:
    # A bash -n gate here (an earlier attempt at this same gate)
    # allowed too much. Its premise -- "if bash cannot parse the WHOLE command, nothing in it can
    # execute" -- is false: bash is a STREAMING parser, so it executes each complete command as it
    # reads the input, and a syntax error further down does not undo what already ran. A killer on
    # line 1 followed by an unrelated syntax error on line 2 genuinely executes the killer, yet
    # `bash -n` reports the whole script as unparseable, and the gate allowed it -- confirmed
    # against real bash before removing the gate (a marker on line 1 prints, THEN bash reports the
    # later error). The `bash -n` subprocess call, and the soft dependency on a `bash` binary on
    # PATH that came with it, are removed entirely.
    #
    # The trade this makes, stated rather than left implicit: a command shlex cannot tokenize now
    # gets its raw text checked for the guarded signature as a bare word, unconditionally, by each
    # hook's own tail -- no gate distinguishes "genuinely unrunnable" from "partially executes"
    # any more, because that distinction cannot be made reliably from parse-failure alone. This
    # closes the partial-execution class but gives up precisely allowing a command that mentions
    # the guarded word and truly cannot run at all (e.g. a bare unterminated quote with nothing
    # before it) -- that now blocks too. Anywhere-in-text fails toward BLOCKING; the removed gate
    # failed toward ALLOWING in a case that could really execute. For a guard, the former is the
    # safe direction, and blocking a message that merely mentions the word is the accepted price
    # already paid everywhere else in this file for the same trade.
    tokens = []
    PARSE_FAILED = True

SYNTAX_CHARS = set('&|;()\n')

def is_boundary(tok):
    # An unquoted run of operator, grouping and line-break characters is one token in
    # punctuation_chars mode (e.g. '&&\n', or ')' ending a '(group)'). Tokens are still masked here,
    # so a quoted or escaped one is not made only of these characters and is not a boundary.
    return tok != '' and all(char in SYNTAX_CHARS for char in tok)

segments = [[]]
for tok in tokens:
    if is_boundary(tok):
        segments.append([])
    else:
        segments[-1].append(unmask_quoted_syntax(tok))

own_id = sys.argv[2]
# Every `dashboard session` verb that writes the lead's board state. Left out on purpose: status and
# key read it, and heartbeat only keeps the lead's node alive while a teammate works.
SESSION_VERBS = {'enter', 'leave', 'pause', 'resume', 'end', 'turn-start', 'turn-end', 'wait',
                 'repair', 'refresh-return', 'launch-title', 'launch'}

# The protected word must follow directly, separated only by whitespace, quotes or backslashes.
PROTECTED_MENTION = re.compile(
    r'\bworkflow-state[\s\'"\\]+(bypass|record-entry)\b'
    r'|\bdashboard[\s\'"\\]+session[\s\'"\\]+(' + '|'.join(sorted(SESSION_VERBS)) + r')\b'
    r'|\bdashboard[\s\'"\\]+item[\s\'"\\]+(consume|withdraw)\b')

if VIEW_UNRELIABLE and PROTECTED_MENTION.search(sys.argv[1]):
    print('BLOCK')
    print('complex')
    sys.exit(0)

if PARSE_FAILED:
    text = sys.argv[1]
    if re.search(r'\bworkflow-state\b', text) or re.search(r'\bdashboard\s+session\b', text) \
            or re.search(r'\bdashboard\s+item\s+(consume|withdraw)\b.*--all\b', text, re.S):
        print('BLOCK')
        print('unparseable')
    sys.exit(0)

def agent_flag(args):
    for i, arg in enumerate(args):
        if arg == '--agent' and i + 1 < len(args):
            return args[i + 1]
        if arg.startswith('--agent='):
            return arg[len('--agent='):]
    return None

def refusal(seg):
    for i in range(len(seg) - 1):
        name = normalize_bin(seg[i])
        if name == 'workflow-state':
            verb = seg[i + 1]
            if verb == 'bypass':
                return 'bypass'
            if verb == 'record-entry':
                flag = agent_flag(seg[i + 2:])
                if own_id == '' or flag is None:
                    return 'record-entry'
                if flag != own_id:
                    return 'record-entry-other'
        if name == 'dashboard' and seg[i + 1] == 'session' and i + 2 < len(seg) \
                and seg[i + 2] in SESSION_VERBS:
            return 'session'
        if name == 'dashboard' and seg[i + 1] == 'item' and i + 2 < len(seg) \
                and seg[i + 2] in ('consume', 'withdraw') \
                and any(arg == '--all' or arg.startswith('--all=') for arg in seg[i + 3:]):
            return 'item-all'
    return None

for seg in segments:
    reason = refusal(seg)
    if reason is not None:
        print('BLOCK')
        print(reason)
        sys.exit(0)
PY
  RESULT=$(python3 -c "$ANALYZER" "$ACTOR_ID" 2>/dev/null 3<<<"$COMMAND") || RESULT=""
else
  RESULT=""
fi

if [[ "$(printf '%s' "$RESULT" | sed -n '1p')" != "BLOCK" ]]; then
  exit 0
fi

case "$(printf '%s' "$RESULT" | sed -n '2p')" in
  record-entry | record-entry-other)
    if [[ -z "$ACTOR_ID" ]]; then
      DETAIL="Your agent id is malformed, so you can't record a workflow entry. Report this to your team lead."
    else
      DETAIL="Record your own entry instead:
  workflow-state record-entry --phase <phase> --key \"<TICKET-ID>\" --agent \"${ACTOR_ID}\""
    fi
    if [[ "$(printf '%s' "$RESULT" | sed -n '2p')" == "record-entry-other" ]]; then
      WHY="workflow-state record-entry --agent must name your own agent id; another id would write that agent's workflow entry."
    else
      WHY="workflow-state record-entry without your own --agent id would replace your team lead's workflow entry."
    fi
    ;;
  bypass)
    WHY="workflow-state bypass records an exception for the whole session, your team lead included."
    DETAIL="Only your team lead can record one. Ask them if you need it."
    ;;
  session)
    WHY="This dashboard session command changes your team lead's board session."
    DETAIL="Your team lead runs these. Report to them instead."
    ;;
  item-all)
    WHY="dashboard item consume --all and withdraw --all would clear your team lead's items."
    DETAIL="Act on your own item with --item \"<id>\" instead."
    ;;
  complex)
    WHY="This command is too complex for the guard to check, and it names a command that changes your team lead's state."
    DETAIL="Run the protected command on its own, in a separate call."
    ;;
  *)
    WHY="This command could not be parsed, and it names a command that changes your team lead's state."
    DETAIL="Split it into simpler commands."
    ;;
esac

if [[ "$ACTOR_KIND" == "in-process-teammate" ]]; then
  HEADER="REFUSED: you share your team lead's session."
else
  HEADER="REFUSED: this hook could not identify which agent you are, so it treats you as sharing your team lead's session."
fi

cat >&2 <<EOF
${HEADER}

${WHY}
${DETAIL}
EOF
exit 2
