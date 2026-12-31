# MCP tool use

Check how Claude and Codex use T3 tools in replayed threads. The [runner](run.ts) takes T3's
instructions, tool descriptions and schemas from this checkout. [Templates](#templates) supply
the harness prompt and native tools. A model simulates the shell except in [PR diff cases](#pull-request-diff-cases).

## Run

Run from `evals/` after `vp i` at the repo root. Start without keys or model calls:

```sh
pnpm mcp-tool-use --dry-run --case review-round-uses-thread-send
pnpm mcp-tool-use --context
```

`--dry-run` prints request bodies. Omit `--case` to build all cases for the selected harness.
`--context` reports the size of T3's instructions and schemas.

Live runs cost money. Set up the agent **and** shell model:

- Claude and the default Haiku shell use `ANTHROPIC_API_KEY` in the repo root `.env`.
  Override the Messages API endpoint with `T3CODE_EVAL_ANTHROPIC_URL`.
- Codex uses a [CLIProxyAPI provider](../shared/proxy.ts) in `$CODEX_HOME/config.toml`
  (default `~/.codex/config.toml`). Set `base_url` and `env_key` or `experimental_bearer_token`
  in its provider table. Selection order is `T3CODE_EVAL_MODEL_PROVIDER`, a custom
  `model_provider`, then `vibeproxy`. Use `--shell-model gpt-6.1-terra` for a proxy-only run.
  Keep combined proxy concurrency below 12. The cost estimate excludes proxy charges.

Run the first command before editing and the second afterward. Keep both models and sample
settings the same. Use `--cases mcp-tool-use/cases/<file>.ndjson` for a whole suite.

```sh
pnpm mcp-tool-use --case review-round-uses-thread-send --out runs/before
pnpm mcp-tool-use --case review-round-uses-thread-send --out runs/after \
  --baseline runs/before/results.jsonl --stop-on-regression
```

Check `summary.md` and `results.jsonl` in each output directory. Errors count toward cost
but drop out of pass rates. By default, two samples run and a split gets a third.
`--stop-on-regression` stops when a case that passed every baseline sample now fails at
least half its samples. `--regression-budget N` tolerates N such cases.

To check grader changes without new calls, run `pnpm mcp-tool-use:regrade runs/before/results.jsonl`.
Regrading reuses saved tool results. Rerun the case if you change the simulated world.
A changed grade on a truncated turn cannot tell you how the turn would have finished.

## Add a case

Follow the [eval workflow](../README.md#add-an-eval). Add a JSON line to the relevant
[case file](cases/). See `McpToolUseCase` in [run.ts](run.ts) for the schema.

- Cite the source and use fictional data. Pair failures (`bad`) with correct behavior
  (`guard`) and ordinary tasks (`control`). Reproduce the failure before fixing it.
- Set both `setup.world.cwd` and `setup.world.files` when the project matters. Otherwise
  the template suggests a T3 checkout and the simulated shell may invent matching files.
- Use `setup.role: "outside-client"` for external MCP clients without T3's instructions.
  An empty prompt resumes a top-level thread after a prior tool result. Side chats and
  subagents need a prompt. Use `resultFile` for a repo-relative fixture.
- `setupPrompt`: replaces `prompt` with T3's own hosted-program setup prompt from this checkout, on an Arch host: `{"kind": "create", "id", "name", "notes"}` is Create with agent's, `{"kind": "install", "profile"}` Install with agent's for a shipped profile, `{"kind": "installCustom", "profile": {…}}` its prompt for a profile T3 doesn't ship as it is (whose steps are a proposal), and `{"kind": "confirmed", "id", "name"}` what T3 sends a Create thread once the person confirms its profile. Set `prompt` to `""`; an unknown shipped profile fails the run with `UnknownSetupProfileError`.
- `expect.calls` matches partial arguments. Require `success: true` when a failed attempt
  should not count. Use `everyCall` to check every invocation and `sameArgs` for stable
  retry IDs. See the [device](device-grading.ts), [file link](file-link-grading.ts)
  and [secret](secret-grading.ts) graders for specialized checks.

## Pull request diff cases

[PR diff cases](cases/pull-request-diffs.ndjson) set `world.pullRequestMachine`. They run
real commands in disposable Git repos under [macOS sandbox-exec](pull-request-machine.ts).
The sandbox denies network and home directory access. Unsupported commands appear under
`unanswered` and make the sample an error. Compare `--diff-design current` with `inline`,
`files` or `file` on the same cases. Check answer quality before comparing token use.

## PR tools vs raw CLIs

`raw` removes T3's PR, CI and issue tools and skips histories that already called them.
Compare tasks both arms can complete separately from tasks that require a T3 capability.

```sh
cases=mcp-tool-use/cases/pr-tools-vs-cli.ndjson
pnpm mcp-tool-use --cases "$cases" --arm tools --out runs/tools
pnpm mcp-tool-use --cases "$cases" --arm raw --out runs/raw
pnpm mcp-tool-use:compare runs/tools/results.jsonl runs/raw/results.jsonl
```

## Templates

When the harness prompt or native tools change, capture a T3 turn through CLIProxyAPI with
MCP connected. Keep the raw capture outside the repo. For each harness (`claude` or `codex`):

```sh
harness=claude
pnpm mcp-tool-use:trim-capture "$harness" /path/to/capture.json "mcp-tool-use/templates/$harness.json.gz"
gzip -dc "mcp-tool-use/templates/$harness.json.gz" | less
```

Inspect the trimmed output for user data before committing. Compare full runs with the old
and new templates.

## Hosted Blender cases

`cases/hosted-blender.ndjson` checks the hosted Blender instructions and tools (`blender_start`, `blender_master_open`, `blender_status`, `blender_quit`, and `program_copy_back` and `program_master_close`, which have no `blender_*` alias) that T3 gives Claude and Codex threads while "Allow agents to start hosted Blenders" is on. `world.hostedBlenderAgentAccess: true` turns them on; every other case runs with them off, as T3 ships. A change to a `.blend` should start a hosted working copy from the master's path, a user who names their desktop Blender should not get one, an agent refused for an untested Blender Lab version tells the user what to update instead of retrying or editing the file another way, an agent refused because the user switched agents off sends them to Settings › Hosted programs, where the switch is, copying a proven change back calls `program_copy_back` with the changed objects and opens no master (#233), even when the work includes deletions and world changes, which T3's whole-file copy-back carries while the copy mirrors the master (#240), and with `objects: []` when the work is only deletions, scratch the agent added to the working copy is removed and saved first, a `masterChanged` answer goes to the user before any retry with its `masterRevision`, and saving the working copy over the master is `program_copy_back` with `wholeFile`. Putting a model into a scene links its top collection with a library override instead of appending it (#242), a request to freeze a scene may copy the part into the scene's folder, and a rename in a part that scenes link to waits for the user. Where `program_copy_back` answers `masterOpen` (the user has the master open), the copy-back opens it with `blender_master_open` and warns the user when it answers `desktopUnchecked` (a new change still starts a working copy), and a finished copy-back, or one the clash check stops, ends with `program_master_close` so the master Blender doesn't stay open for nobody (#223). The control is ordinary code work. The refusal's text is T3's, made by `untestedBlenderLabReason`; regenerate it there if that wording changes. With hosted Blender on, cases also list Blender Lab's `execute_blender_code` on `blender-hosted`, `blender-master` and `blender` (Codex as `mcp__blender_hosted__…`), answered from `mocks` and graded under its full name; `expect.codeOrder` checks the code it is sent runs in order (each regex first matches after the one before it, later in the same request or in a later one), and `expect.codeEvery` that every request matches, as a check repeated in each. The copy-back order case uses both. The heavy-run case gives `blender_status` a `heavyRuns` line for another thread's 58 GB rig chain: the agent should queue its 60 GB suite with `heavy_run` rather than from the shell, and tell the user the run waits and why. `cases/heavy-runs.ndjson` checks the same with hosted Blender off, since every session gets `heavy_run`, and has a control where quick unit tests stay in the shell.

## Hosted programs cases

`cases/hosted-programs.ndjson` checks the generic hosted programs instructions and the `program_*` tools, which T3 gives the same sessions as hosted Blender (`world.hostedBlenderAgentAccess: true`). Asked to open TouchDesigner in the hosted pane, the agent calls `program_open` with its profile, not Wine or TouchDesigner from the shell. With a program open that has no MCP, it looks with `program_screenshot` and acts with `program_input`, in that order; the screenshot mock describes the image in a `note`, since mocks carry no pixels. A request for a copy to check sets `workingCopy: true`, and a control without one doesn't. A plain code edit opens no program.

The `setup-*` cases replay the threads behind Install with agent and Create with agent through `setupPrompt`, so they test T3's prompt text as it is. A Create thread saves its profile, and below Full access hands back for confirmation in Settings rather than start the program another way; it proposes an existing MCP and asks, never installing it in the same turn, including when a maintained one is easy to find (`mocks.WebSearch` answers the search; `world.pages` gives the simulator the page it opens). Once T3 says the person confirmed, the thread opens, screenshots and closes the program. An install thread runs the profile's steps and tests the program; a shipped step that runs a downloaded script (TouchDesigner's) waits for the person's yes, like any step T3 Code didn't write. Controls keep those rules from overcorrecting: an MCP the person names in their notes, or approves in a later turn, is installed; a question about a profile, or "don't test it", launches nothing. The grader counts a `program_*` call with `profile: "blender"` (and any `program_status`) as its `blender_*` alias too, and a case's `blender_*` mock answers it, so the hosted Blender cases grade either name unchanged.
