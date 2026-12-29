# Claude Code Workflow

A Claude Code plugin that runs software work as a workflow: it shapes a request into a design, plans
it, dispatches a team of implementer and reviewer agents, opens the pull request, answers review
feedback, and cleans up after the merge. It ships as skills, hooks, agents, slash commands, and the
TypeScript CLI tools those use.

This repository is a published snapshot. Development happens elsewhere, and each release lands here
as a single commit. It does not take issues, pull requests or other contributions, but you're
welcome to fork it and adapt it for your own use.

## Requirements

Everything below is needed for a run with no optional integration configured:

- **Claude Code 2.1.290 or newer.**
- **Agent teams turned on.** Set `"CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS": "1"` in the `env` block
  of `~/.claude/settings.json`.
- **tmux or iTerm2, only for pane teammates.** With `teammateMode` (or `--teammate-mode`) set to
  `tmux` or `iterm2`, each teammate runs in its own pane, and team dispatch stops if one can't get
  one. `tmux` needs tmux installed on `PATH`, not a session already inside it, and `iterm2` needs
  the session inside iTerm2 with `it2` on `PATH`. With `in-process`, the default, teammates run
  inside your session and need neither. With `auto`, Claude Code uses panes when it can.
- **Node.js 22.22.2 or a later 22.x, 24.15 or a later 24.x, or 26 or newer**, on `PATH`. The CLI tools run as `node --experimental-transform-types`, and their dependencies support only those versions.
- **npm.** The plugin installs its CLI dependencies with it on first use.
- **git** and the **GitHub CLI (`gh`)**, signed in. The pull request steps use `gh`.
- **jq.** The hooks use it to read their input.
- **Python 3** (`python3`). The command-guard hooks use it to parse shell commands, and without it they let every command through. `bin/claude-sessions` is a Python script.
- **ffmpeg** on `PATH`, and network access the first time a walkthrough video renders. Each architecture doc gets a walkthrough video, rendered with HyperFrames: `npx` fetches it, and it uses an installed Chrome or downloads one. The Walkthrough Video skill also needs ffmpeg, and HyperFrames when it renders with `walkthrough render`.

## Installation

### 1. Add the marketplace

```bash
claude plugin marketplace add https://github.com/denormans/claude-code-workflow.git
```

### 2. Install the plugin

```bash
claude plugin install workflow@denormans-workflow
```

### 3. Restart Claude Code

The plugin takes effect on the next session.

## Updating

```bash
claude plugin update workflow@denormans-workflow
```

Restart Claude Code after updating.

## Optional integrations

None of these is required. Each one changes what the workflow does when it is present:

| Integration | When it's configured | Without it |
|---|---|---|
| Jira (an Atlassian MCP server, plus any `JIRA_*` or `ATLASSIAN_*` variable) | Work is tracked on a ticket, and branches are named after it | No ticket; branches are named from a short description |
| Notion (a Notion MCP server, plus `NOTION_PAGE_URL`) | Design docs are published to Notion | Design docs are published as private Claude artifacts, or stay as local files when the session has no tool that publishes artifacts |
| ElevenLabs (`ELEVEN_LABS_API_KEY`) | Each walkthrough video, including each architecture doc's, is narrated | The video is silent, with the narration as subtitles |
| Your own voice (`WALKTHROUGH_CLONE_VOICE`) | The walkthrough video is narrated in a voice cloned locally from your recording, when ElevenLabs isn't configured | With `ELEVEN_LABS_API_KEY` unset, a macOS voice narrates it if `WALKTHROUGH_MAC_VOICE` is set, else Kokoro if `WALKTHROUGH_KOKORO_VOICE` is; otherwise the video is silent, with the narration as subtitles |
| A macOS voice (`WALKTHROUGH_MAC_VOICE`) | The walkthrough video is narrated by that voice, when neither ElevenLabs nor a cloned voice is configured | With those two unset, Kokoro narrates it if `WALKTHROUGH_KOKORO_VOICE` is set; otherwise the video is silent, with the narration as subtitles |
| A Kokoro voice (`WALKTHROUGH_KOKORO_VOICE`) | The walkthrough video is narrated by that local voice, when none of ElevenLabs, a cloned voice or a macOS voice is configured | With the other three unset as well, the video is silent, with the narration as subtitles |
| The board (`ai-workflow-app`) | Questions and approvals go to the board | The workflow asks in the terminal |
| The Agent Session handler (macOS, iTerm2), installed per [its README](tools/agent-session-handler/README.md#install) | A board session's jump-back link focuses that session's iTerm2 pane, or resumes it in a new tab; a launch link starts a new Claude Code session in a new tab | The jump-back link opens nothing |
| CodeRabbit | Its review is part of the pull request loop | Only the agent review runs |

The board is a separate application and is not published. Every variable the plugin reads is listed
under [Environment variables](#environment-variables) below.

## Environment variables

Set these in the `env` block of a Claude Code settings file: your project's
`.claude/settings.local.json` for a setting that belongs to one project, or `~/.claude/settings.json`
for every project. Only `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS` is required. Leave the others unset
unless you want what they do.

### Claude Code

These are Claude Code's own settings. The workflow depends on what they do.

| Variable | What it does |
|---|---|
| `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS` | Set to `1` to turn on agent teams. Required. |
| `BASH_MAX_TIMEOUT_MS` | Controls the ceiling on how long Claude Code lets a command run when Claude asks for longer than the default. For a foreground command the ceiling is the larger of this and `BASH_DEFAULT_TIMEOUT_MS`, and 10 minutes out of the box, so a value under 10 minutes can lower it. In a session that limits background commands, a value above 2 hours raises their 2-hour maximum, and a lower value leaves that maximum in place. See [Long-running sessions](#long-running-sessions). |
| `BASH_DEFAULT_TIMEOUT_MS` | Claude Code's timeout for a foreground command started without one: 2 minutes out of the box. The foreground ceiling is the larger of this and `BASH_MAX_TIMEOUT_MS`, so a value above 10 minutes can raise that ceiling too. In a session that limits background commands, it also replaces their default when set higher than it: 30 minutes, or 10 minutes in a `-p` run whose prompt is passed as text. Set above 2 hours, it raises the background maximum too. Prefer `BASH_MAX_TIMEOUT_MS` for long-running sessions. Claude Code's [tools reference](https://code.claude.com/docs/en/tools-reference) has the details. |
| `CLAUDE_CONFIG_DIR` | Claude Code's configuration directory. Default: `~/.claude`. The plugin reads team state from the same directory, so set it only if you have moved Claude Code's. |

### Integrations

| Variable | What it does |
|---|---|
| `JIRA_*`, `ATLASSIAN_*` | Any variable whose name starts with either prefix and whose value is not blank turns Jira on. What the value says doesn't matter. Unset: no tickets. |
| `NOTION_PAGE_URL` | The Notion page design docs are published under. Unset: design docs are published as private Claude artifacts, or stay as local files when the session has no tool that publishes artifacts. |
| `ELEVEN_LABS_API_KEY` | ElevenLabs API key used to narrate walkthrough videos, an architecture doc's among them. Unset: a cloned voice narrates it if `WALKTHROUGH_CLONE_VOICE` is set, else a macOS voice if `WALKTHROUGH_MAC_VOICE` is set, else a Kokoro voice if `WALKTHROUGH_KOKORO_VOICE` is; otherwise the video is silent, with the narration as subtitles. |
| `ELEVEN_LABS_VOICE_ID` | The ElevenLabs voice for that narration. Default: the voice the CLI pins. |
| `WALKTHROUGH_CLONE_VOICE` | Path to a 10 to 40 s WAV recording of your own voice (with its transcript in a `.txt` of the same name beside it, optionally) that Qwen3-TTS clones locally to narrate the walkthrough video when `ELEVEN_LABS_API_KEY` is unset. Clone only a voice you have the speaker's consent to use. Needs [uv](https://docs.astral.sh/uv/) and ffmpeg. Runs on MLX on Apple Silicon and on PyTorch elsewhere (CUDA when there is a GPU). The first narrated run downloads the model, Whisper and their packages, several GB; later runs reuse them. How to record the clip: `skills/walkthrough-video/references/voice.md`. |
| `WALKTHROUGH_CLONE_MODEL` | The Hugging Face model the cloned voice uses; it must be a Qwen3-TTS Base model. Default: [`mlx-community/Qwen3-TTS-12Hz-1.7B-Base-bf16`](https://huggingface.co/mlx-community/Qwen3-TTS-12Hz-1.7B-Base-bf16) on Apple Silicon, [`Qwen/Qwen3-TTS-12Hz-1.7B-Base`](https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-Base) elsewhere. On Apple Silicon, [`mlx-community/Qwen3-TTS-12Hz-1.7B-Base-8bit`](https://huggingface.co/mlx-community/Qwen3-TTS-12Hz-1.7B-Base-8bit) is a smaller download (3.1 GB against 4.5 GB) that sounded alike to bf16 in one side-by-side listen, though other voices may differ. |
| `WALKTHROUGH_MAC_VOICE` | A macOS voice, named as `say -v '?'` lists it, that narrates the walkthrough video when `ELEVEN_LABS_API_KEY` and `WALKTHROUGH_CLONE_VOICE` are unset. Unset (and those two unset too): a Kokoro voice narrates it if `WALKTHROUGH_KOKORO_VOICE` is set; otherwise the video is silent, with the narration as subtitles. Premium voices (System Settings → Accessibility → Read & Speak → System voice → Manage Voices…; Spoken Content before macOS 26) sound far better than the built-in ones. |
| `WALKTHROUGH_KOKORO_VOICE` | A Kokoro speaker, such as `af_heart`, that narrates the walkthrough video locally and for free when none of `ELEVEN_LABS_API_KEY`, `WALKTHROUGH_CLONE_VOICE` or `WALKTHROUGH_MAC_VOICE` is set. Only American (`a…`) and British (`b…`) English speakers can be used; the list is [Kokoro's VOICES.md](https://huggingface.co/hexgrad/Kokoro-82M/blob/main/VOICES.md). Needs [uv](https://docs.astral.sh/uv/) (`brew install uv`). The first narrated run, whether `walkthrough render` or `walkthrough narrate`, downloads the model and its Python packages, about 2 GB and 6 minutes, measured on one cold run in October 2026; later runs reuse them and work offline. |
| `AI_WORKFLOW_APP_BIN` | Path to the board's `ai-workflow-app` binary. Default: `ai-workflow-app` found on `PATH`. If the path you give does not exist, the board is treated as absent; `PATH` is not searched instead. |
| `DASHBOARD_INVOKE_TIMEOUT_MS` | Milliseconds each board call an agent makes may take. Default: `75000`. Digits only (a positive whole number); anything else, such as `75s`, gives the default. The plugin's hooks always use `5000`, and so does a board call made under the teammate-turns lock, whatever this says; the test script sets `30000` here and for `DASHBOARD_LOCKED_INVOKE_TIMEOUT_MS`. |
| `PERMISSION_HOLD_DEADLINE_S` | When a tool call needs permission, the prompt is also posted to the board, and whichever answer comes first wins. This is how many seconds the board side waits. Default: `570`. A value that is not a whole number below `600` uses the default. |
| `PERMISSION_POLL_INTERVAL_S` | Seconds between checks for the board's answer to that prompt. Default: `3`. |

### Test lock

Agents run their tests through `test-lock` (`bin/test-lock`), so that one user's agents on a machine
take turns running tests. It is for tests only: builds, voice or video generation, installs, lint,
type checks and dev servers run without it. A session's runs show on its board's Tests page while
they wait and run. It reads these:

| Variable | What it does |
|---|---|
| `TEST_LOCK_ROOT` | The directory the lock is kept under, in a subdirectory private to you. Default: `/tmp`. |
| `TEST_LOCK_LONG_SECONDS` | Seconds a run may hold the lock before `test-lock` flags it, once, on stderr, and also tries a board note when `CLAUDE_CODE_SESSION_ID` is set (on the agent's own node, a teammate's lead's node, or a node opened for an agent that has neither; a note the board refuses is reported on stderr). The run is never stopped. A positive whole number; any other value is refused with exit 2 before the command runs. Default: `3600`. |
| `TEST_LOCK_DASHBOARD` | The `dashboard` command it posts that note with, and shows the run on the board with while it waits and runs. Default: the plugin's own `bin/dashboard`. |
| `TEST_LOCK_HELD` | `test-lock` sets it to `1` for the command it runs, so a `test-lock` inside that command does not wait on itself. Any non-empty value, even one that is only spaces, skips the lock, so leave it unset. |

### Renovate monitor

The Renovate monitor (the `renovate-prs` skill) merges Renovate's dependency-update pull requests once
their CI passes. Major version bumps are never merged; it reports them to you instead. It reads these, and only `RENOVATE_MONITOR_SCOPE` is required to run it. The full
behaviour is in `skills/renovate-prs/references/monitor-runbook.md`.

| Variable | What it does |
|---|---|
| `RENOVATE_MONITOR_SCOPE` | Which repositories to watch: a space- or comma-separated list of `owner/*` or `owner/repo`. Required; the monitor stops with an error without it. |
| `RENOVATE_MONITOR_EXCLUDE` | Repositories inside the scope to skip, in the same list form; `owner/prefix-*` also works. Default: none. |
| `RENOVATE_MONITOR_AUTHOR` | The pull request author to watch. Default: `app/renovate`. |
| `RENOVATE_MONITOR_BOT_AUTHORS` | More logins to treat as bots, as a space- or comma-separated list. Bots are detected without it; this is a fallback. Default: none. |
| `RENOVATE_MONITOR_POLL_SECONDS` | Seconds between polls. Default: `900`. |
| `RENOVATE_MONITOR_MAX_CI_RETRIES` | How many times to retry CI that looks flaky before reporting the pull request to you. Default: `2`. |
| `RENOVATE_MONITOR_MERGE_DELAY_SECONDS` | Minimum seconds between two merges. Default: `120`; `0` turns the delay off. |
| `RENOVATE_MONITOR_HOLD_FOR_HUMAN_PRS` | Set to `1`, `true`, `yes` or `on` to hold merges in a repository while a person has an open, non-draft pull request there. Default: off. |
| `RENOVATE_MONITOR_HOLD_RELAX_HOURS` | Hours when that hold is lifted, as `START-END` on a 24-hour clock, e.g. `0-8`. Default: the hold always applies. |
| `RENOVATE_MONITOR_HOLD_RELAX_TZ` | Time zone for those hours, as an IANA name such as `America/Chicago`. Default: the machine's local time zone. |
| `RENOVATE_MONITOR_STATE_FILE` | Where the monitor keeps its state. Default: a file in the session's own store. |

### Working on the plugin

Only someone running the plugin's own test suite needs these.

| Variable | What it does |
|---|---|
| `TEST_CONCURRENCY` | How many test workers `pnpm test` runs at once. Default: a cap of at most 4, worked out from the machine's size. An explicit value is used as given. |
| `DASHBOARD_OPEN_TIMEOUT_MS` | Milliseconds `dashboard session launch` waits for `open` to hand the link to the Agent Session handler before it kills `open` and reports an unknown outcome. Default: `10000`. |
| `MAILBOX_CHECK_BUDGET_MS` | Replaces the session check's 100-second time budget. Used by tests only. |
| `DASHBOARD_LOCKED_INVOKE_TIMEOUT_MS` | Replaces the 5000 milliseconds a board call made under the teammate-turns lock may take. Digits only. Used by tests only; the test script sets `30000`. |

## Workflow stage hooks

You can make the workflow run your own steps at named moments without changing the workflow. A step
is either a shell command, which the workflow runs, or an instruction, which the agent carries out.

Steps live in up to three JSON files, all with the same shape:

| File | Applies to | Commit it? |
|---|---|---|
| `~/.claude/workflow-hooks.json` (under `CLAUDE_CONFIG_DIR` when that is set) | Every project you work in | It is yours, outside any repo |
| `.claude/workflow-hooks.json` in a project | Everyone working in that project | Yes, where the project commits `.claude/` |
| `.claude/workflow-hooks.local.json` in a project | Only you, in that project | No |

All three run: your user steps first, then the shared project file's, then the private one's.
Within a moment, every command step runs in file order before any instruction is carried out:
instructions come back only after all the commands have run.
Project files are always read from the project's main checkout, so a file git ignores still
applies inside the workflow's worktrees, and a change to a committed one takes effect once it
reaches the main checkout. There is no separate approval for project steps, the same as Claude
Code's own project hooks, so read a project's hooks file as you would its code.

```json
{
  "version": 1,
  "hooks": {
    "work-start.after": [
      { "name": "copy-env", "run": "cp \"$WORKFLOW_PROJECT_ROOT/.env\" .env" }
    ],
    "pr-opened.after": [
      { "name": "link-pr", "instruct": "Add the PR link to the ticket as a comment." }
    ]
  }
}
```

- `name` is unique within its file. A project file can switch off one of your user steps with
  `"disable": ["<name>"]`.
- Set exactly one of `run` (a shell command) or `instruct` (an instruction for the agent).
- `blocking` defaults to `false`: a failure is reported and the workflow carries on. When a
  blocking step fails, the workflow stops at that moment and asks you what to do.
- `timeoutSeconds` applies to commands only. It is a whole number of seconds from 1 to 86400,
  and defaults to 300.

Commands run with `sh -c` from the top level of the current checkout, with these variables set when
the workflow knows them: `WORKFLOW_MOMENT`, `WORKFLOW_TICKET`, `WORKFLOW_BRANCH`,
`WORKFLOW_WORKTREE`, `WORKFLOW_PROJECT_ROOT` (the main checkout), `WORKFLOW_PR_URL` and
`WORKFLOW_TESTS_OUTCOME` (`pass` or `fail`). A variable the workflow does not know is left unset.

| Moment | When it runs |
|---|---|
| `prd.before`, `prd.after` | A PRD is started; a PRD is approved |
| `architecture.before`, `architecture.after` | An architecture doc is started; one is approved |
| `change-summary.before`, `change-summary.after` | A quick change's summary is started; one is approved |
| `bug-summary.before`, `bug-summary.after` | A bug summary is started; one is approved |
| `work-start.after` | A story's worktree is created and its dependencies installed |
| `team-start.before`, `team-start.after` | Around spawning the implementation team |
| `tests.before`, `tests.after` | Around the implementer's gate runs, scoped test run and red/green runs, the senior engineer's licensed gate re-run, and the team lead's own declared gates |
| `pr-opened.after` | The draft pull request is created |
| `pr-ready.before`, `pr-ready.after` | Around the pull request leaving draft (only `after` when you flip it yourself in GitHub) |
| `pr-human-review.after` | The bots are satisfied and a human review is requested |
| `pr-merged.after` | The pull request is merged |
| `cleanup.before`, `cleanup.after` | Around removing the worktree and branch after merge |

To see every step that will run, where it comes from and what is switched off, ask Claude to run
`workflow-hooks list` (the plugin's commands are on the PATH inside a Claude session).
[`examples/workflow-hooks.json`](examples/workflow-hooks.json) is a starting point.

## Long-running sessions

A hooks module in the plugin (`hooks/wake.ts`) wakes a waiting session: it checks the watched PRs
and the board every few minutes while the session is idle. The Renovate monitor and `gh pr checks
--watch` still run as background commands. In non-interactive sessions (and in every session in
v2.1.285 through v2.1.287), Claude Code stops a background command after at most 2 hours by default;
setting `BASH_MAX_TIMEOUT_MS` above 2 hours raises that ceiling. Set it in the `env` block of
`~/.claude/settings.json`, e.g. `"BASH_MAX_TIMEOUT_MS": "86400000"` for one day. Claude Code's
[tools reference](https://code.claude.com/docs/en/tools-reference#time-limit-for-background-commands)
has the details.

## Working from a clone

```bash
pnpm install
claude --plugin-dir /path/to/your/clone
```

`--plugin-dir` loads the plugin from your clone for that session only.

| Directory | Contents |
|-----------|----------|
| `skills/` | Markdown skill files |
| `hooks/` | Claude Code hooks |
| `agents/` | Agent definitions |
| `commands/` | Slash commands |
| `tools/` | TypeScript CLI tool packages (pnpm workspace) |
| `bin/` | Shell wrappers for CLI tools |
| `scripts/` | Standalone scripts too large to be a `bin/` wrapper (launched through one) |

`pnpm typecheck`, `pnpm lint` and `pnpm test` are the checks. `CLAUDE.md` has the conventions.

## License

Copyright (C) 2026 Michael D. Norman

This program is free software: you can redistribute it and/or modify it under the terms of the GNU
General Public License as published by the Free Software Foundation, either version 3 of the License,
or (at your option) any later version.

This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even
the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the GNU General
Public License for more details.

The full licence text is in [`LICENSE`](LICENSE). Third-party material, and the licences of the
packages this project depends on, are listed in [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md).
