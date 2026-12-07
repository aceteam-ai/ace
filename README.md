# @aceteam/ace

[![npm version](https://img.shields.io/npm/v/@aceteam/ace.svg)](https://www.npmjs.com/package/@aceteam/ace)
[![License: Elastic-2.0](https://img.shields.io/badge/License-Elastic--2.0-green.svg)](LICENSE)

AceTeam CLI for the control plane and local workflows.

## Contributing commits

Do not add `Co-authored-by:` attribution trailers to commits or pull request
titles and bodies, including trailers naming your own accounts or aliases.
The required `No co-author trailers` CI job checks every commit in the pull
request and the text GitHub may use for its default squash message. If it
fails, amend the named commits or reword the pull request, then push again.
Repository administrators must add that job to the main branch ruleset's
required checks. Merge operators should also supply an explicit squash
subject and an empty squash body.

## Harness presence hooks

After configuring the `aceteam` MCP server, install liveness hooks with
`ace hooks install --harness claude-code`, `--harness codex`, or
`--harness antigravity` (see below).
User scope is the default. Add `--scope project` for one repo, or `--name`
for a dedicated launcher. Names otherwise derive from each session's cwd.
`ace hooks status --harness claude-code` lists bindings and checks MCP setup.
Use `ace hooks install --harness codex --dry-run` to see the exact planned
changes and resulting hooks file without writing it. Run
`ace hooks uninstall --harness codex` to remove only AceTeam MCP hooks;
`--scope project` works for install, status, and uninstall.

### Waking an idle Codex session

`ace hooks wake --harness-session-id <uuid> --state idle --pending <n>` queues
one constant wake message with `codex queue`, so an idle Codex session pulls its
inbox on its own Stop hook. The thread must be given as a UUID; session names are
rejected. `--state` and `--pending` come from the control plane's session
listing, because `codex queue` itself does not report whether a thread is idle.
Anything other than `idle` with pending messages is refused without calling
Codex. Failures return one typed code (`invalid_session_id`, `not_idle`,
`nothing_pending`, `codex_unavailable`, `session_not_found`, `unreachable`,
`timeout`, `queue_failed`) and exit 1. With `--json`, success prints
`{"status":"queued"}` on stdout and a refusal prints
`{"error":{"code":"not_idle","message":"..."}}` on stderr, where `code` is one of
the strings above. `--quiet` suppresses the success line. A usage error (missing
option, a `--pending` that is not a decimal integer) exits 2 and, with `--json`,
prints `{"error":{"code":2,"message":"..."}}` with a numeric code, like the rest
of the CLI. Branch on the exit status first: 0 queued, 1 typed wake error, 2
usage. The timeout kills the whole codex process group. There is no terminal,
tmux, or keystroke fallback, and no retry; callers own scheduling.

The installer preserves unrelated settings and hooks, prints changed
bindings, and reports `no changes` on a repeat run. Hooks reuse the existing
MCP connection and contain no credentials. User input records busy; Stop
drains pending messages before declaring idle. Both harnesses refresh busy
presence after supported tool completions, including local tools. MCP hooks
reuse the connection without triggering other hooks. Claude Code additionally
observes permission and input notifications. The permission notification
covers ordinary and sandbox network prompts. It asks the server to keep an open
`human:input` block (`preserve_blocked_on`), so a notification during a question
cannot replace it. `PermissionRequest` is not hooked: it would replace an open
question and also fires when a call is auto-denied with no dialog.
These notifications need the companion blocked-state backend slice
(aceteam-ai/aceteam#15597 for the preserve hint).

Claude Code also declares `human:input` before `AskUserQuestion`. Its existing
successful-tool completion heartbeat clears that declaration after an answer,
including successful MCP tools that requested elicitation. Stop's idle signal
also clears it. These observers never supply an answer or change a permission
decision. The blocked-state backend is aceteam-ai/aceteam#10479, part of
aceteam-ai/aceteam#10470. Actual question and elicitation event sequences still
require operator-driven live verification. Esc cancellation, and a denial or
Esc on a permission dialog, have no confirmed cleanup hook; the stale block remains
until the next prompt. A failed approved tool also keeps it until the next
successful tool or Stop. Codex remains declaration-only.

Codex requires operator trust review before changed hooks can run. Its
current MCP runtime does not support SessionEnd, so the installer omits
that binding and removes an older AceTeam SessionEnd binding on upgrade.
Claude Code's SessionStart MCP hook has no client
context and its SessionEnd MCP hook opens a fresh connection that cannot
unregister the lease. The installer omits both Claude bindings and removes
them from existing installations. Dead sessions age out by lease TTL until
aceteam-ai/aceteam#14132 supplies a supported teardown path. No hook
answers a permission or trust prompt. Live transport identity and fleet
acceptance remain verification gates for the companion backend change,
aceteam-ai/aceteam#10469.

Heartbeat hooks use `format: "hook"`, which requires the server capability in
aceteam-ai/aceteam#14149. An idle Codex session receives a peer message at
its next turn end; these hooks do not wake it, so supervisor nudges remain
necessary. Codex records hook trust per file, event, index and content hash
in `~/.codex/config.toml` under `[hooks.state]`. The generated input includes
`machine=<hostname>`, so review trust interactively on each host. Configure
the AceTeam MCP server for the lane's cwd and run `ace hooks status --harness
codex` before using the hooks. Status checks configuration, not live MCP
connectivity. If Claude Code reports that the server is disconnected, use
`/mcp` to reconnect it; queued messages remain available afterward.

### Antigravity CLI (`agy`)

`ace hooks install --harness antigravity` installs presence hooks for the
Antigravity CLI. It takes the same `--scope`, `--name`, `--dry-run`, `status`
and `uninstall` options. The hooks need an `ace login` and `ace` on the
`PATH` of the shell that runs agy.

Verified against agy 1.5.25 (hook documentation embedded in the binary, its
`/hooks` listing, and live `agy -p` runs with logging hooks):

- agy does not read hooks from `settings.json` (`--settings` rejects a
  `hooks` key). It reads `hooks.json`: `<workspace>/.agents/hooks.json` (live
  verified) and the user file `~/.gemini/config/hooks.json` (from the agy
  changelog; not live verified here). `--scope user` and `--scope project`
  write those two files.
- The file is an object of named hooks. This installer owns one entry named
  `aceteam`. Other entries, and any handler you add inside `aceteam`, are
  kept on install, upgrade and uninstall. Uninstall removes only handlers
  whose command starts with `ace hooks run --harness antigravity`, in any
  entry.
- Events: `SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`,
  `PostInvocation`, `Stop`. A `UserPromptSubmit` entry is silently dropped
  from `hooks.json`. There is no notification, permission or session-end
  event.
- Only `type: "command"` handlers run, with a payload on stdin and a JSON
  reply on stdout. Keys are camelCase. Every payload carries
  `conversationId`, `rootConversationId`, `cwd`, `workspacePaths`,
  `modelName`, `lastUserInput`, `hookEventName`, `transcriptPath` and
  `artifactDirectoryPath`. `PreInvocation` adds `invocationNum` (0 for the
  first model call of a turn) and `initialNumSteps`. Tool events add
  `stepIdx` and `toolCall` (`id`, `name`, `args`). `Stop` adds
  `executionNum`, `terminationReason` (`NO_TOOL_CALL`, `USER_CANCELED`,
  `ERROR` and others), `fullyIdle`, `continuationActive` and `error`.
  Subagent payloads also carry `parentConversationId`.
- Replies: `Stop` continues the agent only with
  `{"decision":"continue","reason":"..."}`. A `PreToolUse` reply is read as a
  permission decision, and `{}` denied the tool in a live run, so its handler
  must print nothing. Other events accept `{}`. Failed or timed-out hooks
  fail open. The default timeout is 30 seconds.

What the hooks do, with each handler running `ace hooks run`, which calls
the control plane with the stored login (the hook file holds no credentials):

| Event | Heartbeat |
| --- | --- |
| `SessionStart` | registers the session (harness `antigravity`, machine, cwd, conversation id) |
| `PreInvocation` | busy, on the first model call of a turn only |
| `PreToolUse`, `PostToolUse` | busy; `PreToolUse` discards stdout |
| `Stop` | drains the session inbox and returns the next queued item as `continue`; marks idle when the inbox is empty and no background task runs; on `USER_CANCELED`, `ERROR`, or while `continuationActive` it only marks idle, so a continuation is requested once per turn and a failed turn claims nothing |

Subagent activity is reported on the root conversation, and subagent turn
boundaries are ignored. Each hook call abandons its network request about
1.5 seconds before agy's timeout and always exits 0. The `continue` reason is capped at 8000 characters with control and bidirectional characters removed. A multi-organization OAuth login restores its selected organization and retries once, but only when a failed call finds the connection in a different organization; other failures are never retried. The generated `PreToolUse` command uses `>/dev/null`, so the hooks target POSIX shells. Because agy has no
permission or notification event, sessions are never reported as blocked on
`human:permission`. Idle presence after a turn is the only wake signal: like
Codex, agy receives queued messages at its next turn end.

## Install

```bash
# From npm (once published)
npm install -g @aceteam/ace

# Or run without installing
npx @aceteam/ace

# Or build from source
git clone https://github.com/aceteam-ai/ace.git
cd ace
pnpm install && pnpm build
node dist/index.js          # run directly
npm link                    # or install globally as `ace`
```

## Quick Start

Run `ace` (or `npx @aceteam/ace`) to open the launcher with Chat, Code, Work, and agent harnesses. No setup wizard or provider login is required to browse. Without a configured local provider, supported tasks show clearly labeled prerecorded samples; no model is called.
```bash
# 1. Set up Python venv, install dependencies, create config
ace init

# 2. Browse available workflow templates
ace workflow list-templates

# 3. Create a workflow from a template
ace workflow create hello-llm -o my-workflow.json

# 4. Run it
ace workflow run my-workflow.json --input prompt="Explain AI in one sentence"
```

## Control plane

`ace login` opens the provider menu. Choose AceTeam Fabric to configure the
existing local workflow runner, or AceTeam control plane for browser
authorization. `ace login --browser` goes directly to browser authorization.
After approving the connection, the CLI saves a renewable session in
`~/.ace/config.yaml`. Select the
multi-org checkbox on the consent screen if you need `ace org use`. A single-org
API key also works for read and tool calls:

```bash
ace login --browser
ace whoami --json
ace org list
ace org use "My organization"
ace mcp --list forge
ace mcp --schema forge_pr_list --json
ace mcp forge_pr_list --json '{"owner":"aceteam-ai","repo":"ace"}'
printf '%s\n' '{"owner":"aceteam-ai","repo":"ace"}' | ace mcp forge_pr_list --json -
ace mcp forge_pr_list --arg owner=aceteam-ai --arg repo=ace
ace agent list
ace agent ask "Researcher" "Summarize this week's customer feedback"
ace logout

# For a single organization in a script. The key also configures Fabric.
ace login --api-key-env ACETEAM_API_KEY
```

API-key connections cannot switch organizations. Browser login with multi-org
consent is required for `ace org use`. The selected organization is restored
on later commands, including after an OAuth token refresh. API-key login saves
the Fabric credential even if control-plane verification fails, then exits
with an error so a script does not mistake the control-plane session for ready.

`ace agent ask` sends one independent, governed turn to the selected agent.
Use an agent ID from `ace agent list` if names collide. The control plane
returns the response or its approval status when the turn finishes; the current
agent MCP tool does not stream tokens or keep a conversation history.
A refused turn exits 4. With `--json` the error includes the server's stable
`kind` (`forbidden`, `not_found`, `conflict`, `transient` or `internal`), for
example `{"error":{"code":4,"kind":"forbidden","message":"..."}}`.

`--json` emits machine-readable output on every command, and `--quiet`
suppresses successful output. For `ace mcp`, `--json` alone selects JSON
output; `--json '{...}'` supplies tool arguments, and `--json -` reads a JSON
object from standard input (up to 1 MiB). Invalid input exits
with status 2, authentication failures with 3, and control-plane failures
with 4. The config file is restricted to its owner. Set `ACE_CONFIG_DIR`
to use a different config directory. A custom `--mcp-url` requires HTTPS,
except for a local HTTP server on `localhost`, `127.0.0.1`, or `::1`.
Commands that prompt for input require normal terminal output.

Shell completion is available for Bash, Zsh, and Fish. Add the matching line
to your shell setup, or save the Fish script to its completion directory:

```bash
eval "$(ace completion bash)" # ~/.bashrc
eval "$(ace completion zsh)"  # ~/.zshrc
ace completion fish > ~/.config/fish/completions/ace.fish
```

In Zsh, run `compinit` before the `eval` line so `compdef` is available.

Completion suggests commands and flags from the installed CLI. Use
`ace mcp --list` to discover live tool names.

The first live local run provisions Python and workflow dependencies as needed.
Progress appears in the workspace, and Esc cancels the operation. Browse with
arrow keys, use Enter to select, and open keyboard help with `?` (Tab while
entering text). Settings and provider setup are available from the home menu.

For a native coding conversation, choose **Code**. Select Codex and a workspace, then start a new session or explicitly resume a saved one using its own sign-in and permissions, with conversation, activity, changes, and explicit approval panels. See [native session controls and requirements](docs/native-sessions.md) and [launcher controls and registry](docs/launcher.md).


## How It Works

```
ace CLI (TypeScript)
  │
  ├── ace ──────────────────> Open Chat/Code/Work launcher
  │                            provision runtime on first live run
  ├── ace init ──────────────> Set up the managed Python runtime
  │
  ├── ace workflow create ──> Pick a bundled template, customize params,
  │                            write workflow JSON
  │
  └── ace workflow run ─────> Validate input, show real-time progress
                                │
                                ▼
                         Ace local Python runner
                                │
                                ▼
                         workflow-engine v2 RC (DAG execution)
                           └── aceteam-nodes (LLM via aceteam-aep, APICall)
```

The TypeScript CLI handles file validation, Python detection, and output formatting. The local Python runner loads the versioned graph through workflow-engine and mounts aceteam-nodes entry points. The LLM node uses aceteam-aep for provider calls.

## Requirements

- Node.js 18+
- A terminal for the interactive workspace; explicit CLI commands also support non-TTY use
- Network access for first-time runtime provisioning; Python 3.12+ is provisioned through uv when needed
- An LLM provider — cloud API key **or** a local model server — for live LLM workflows (see below)

Ace reuses an available uv installation or downloads its pinned official installer (0.12.12), checks its SHA-256 digest, and installs it under `~/.ace/bin`. The managed v2 environment pins `aceteam-nodes[llm]==0.8.0` and the latest published workflow-engine RC validated here, `aceteam-workflow-engine==2.0.0rc22`. Ace runs the engine directly because the nodes package now supplies entry points rather than a CLI. The older `~/.ace/venv` remains separate from the new `~/.ace/venv-workflow2-rc22`. Runtime setup is unnecessary for browsing, offline samples, or native harness sessions.

If `venv_dir` in `~/.ace/config.yaml` points to a custom virtual environment, Ace treats it as read-only. It checks for Python 3.12+ and the pinned runtime before running a workflow. If the runtime is missing or has the wrong version, Ace stops with instructions to use a compatible custom environment or remove `venv_dir` to use its managed environment. `ace init` applies the same check and does not install packages into a custom environment.

## Commands

### `ace init`

Optional explicit setup; ordinary launcher startup skips this wizard. It:
1. Detects Python 3.12+ (shows specific version error if too old)
2. Creates a managed virtual environment at `~/.ace/venv-workflow2-rc22/`
3. Installs `aceteam-nodes` into the venv
4. Prompts for default model and saves `~/.ace/config.yaml`

```bash
$ ace init

AceTeam CLI Setup

1. Prerequisites
✓ Python 3.12.3 (/usr/bin/python3)

2. Virtual environment
✓ Created venv: /home/user/.ace/venv

3. Dependencies
✓ aceteam-nodes installed

4. Configuration
Default model [gpt-4o-mini]:

Setup complete:
  ✓ Python 3.12.3 (/home/user/.ace/venv/bin/python)
  ✓ aceteam-nodes installed
  ✓ Config: /home/user/.ace/config.yaml
  ✓ Model: gpt-4o-mini
```

### `ace workflow list-templates`

List bundled workflow templates.

```bash
$ ace workflow list-templates
ID                        Name      Category         Inputs
───────────────────────────────────────────────────────────────
workflow-engine-addition  Addition  workflow-engine  c
workflow-engine-append    Append    workflow-engine  text, file
workflow-engine-error     Error     workflow-engine
hello-llm       Hello LLM       basics    prompt
text-transform  Text Transform  basics    text, instructions
llm-chain       LLM Chain       chains    prompt
api-to-llm      API to LLM      chains    url

# Filter by category
$ ace workflow list-templates --category workflow-engine
```

The `workflow-engine` category copies the three graphs from the [v2.0.0rc22 library examples](https://github.com/aceteam-ai/workflow-engine/tree/v2.0.0rc22/examples). The other four entries are Ace LLM examples retained for local chat and CLI flows.

### `ace templates`

Browse authorized platform templates and run a selected graph locally or remotely.

```bash
ace login --api-key-env ACETEAM_API_KEY --mcp-url https://app.example.com/mcp
ace templates list --category general
ace templates run TEMPLATE_UUID --input prompt="Hello"
ace run --remote TEMPLATE_UUID --input prompt="Hello"
```

Platform templates use the selected control-plane account and organization. The platform currently exposes the template catalog over REST, so OAuth-only sessions receive an actionable exit 2 until equivalent MCP tools exist. Remote runs can consume credits and are never retried after an uncertain submission. See [Platform template client](docs/platform-template-client.md) for authentication, typed inputs, version behavior, and failure handling.

### `ace workflow create [template-id] [-o file]`

Create a workflow from a bundled template. Prompts for template selection if no ID given, then lets you customize node parameters.

```bash
# Interactive: pick a template and customize
ace workflow create

# Direct: use a specific template
ace workflow create hello-llm -o my-workflow.json
```

### `ace workflow run <file> [options]`

Run a workflow from a JSON file. Shows real-time progress as nodes execute.

```bash
ace workflow run workflow.json --input prompt="Hello"
```

Options:
- `-i, --input <key=value...>` - Input values
- `-v, --verbose` - Show raw stderr debug output
- `--config <path>` - Custom config file path
- `--remote` - Run on remote Fabric node instead of locally

Errors are automatically classified with suggested fixes:
```
✗ Missing module: aceteam_nodes
  Run `ace init` to install dependencies

✗ Authentication failed
  Set OPENAI_API_KEY or ANTHROPIC_API_KEY environment variable
```

### `ace workflow validate <file>`

Validate a workflow JSON file against the schema.

### `ace workflow list-nodes`

List all available node types with descriptions.

### `ace fabric login`

Authenticate with the AceTeam Sovereign Compute Fabric for remote workflow execution.

### `ace fabric discover [--capability <tag>]`

Discover available Citadel nodes on the Fabric.

### `ace fabric status`

Show connected node load metrics.

## Using Local LLMs (Ollama, vLLM, etc.)

### Observe an OpenAI-compatible node through the AEP proxy

Set the upstream URL before running `ace init`. The URL must be reachable from
the proxy container. Use a node hostname or container-accessible host address,
not a loopback address such as `localhost` or `127.0.0.1`. The proxy accepts
one upstream at a time.

For a model server on your own machine, including Ollama or LiteLLM, use
`http://host.docker.internal:<port>/v1` as the upstream. On Linux, Docker needs
`--add-host=host.docker.internal:host-gateway`; `ace init` adds that mapping
when it starts a Docker proxy for this host. Use the same option in a manual
`docker run` command. Podman can use `host.containers.internal` instead.

```bash
export UPSTREAM_OPENAI_BASE_URL=http://node.internal:8000/v1
ace init
```

The same upstream can be given as a flag, which takes precedence over every
upstream environment variable. Use `--proxy-upstream-provider anthropic` for an
Anthropic-style endpoint (the default is `openai`):

```bash
ace init --proxy-upstream http://node.internal:8000/v1
```

The flag value is validated like the environment variable: HTTP or HTTPS only,
no credentials, query or fragment, and no loopback address. An invalid value
stops `ace init` with an error before any setup step runs.

Then point the coding agent at the local proxy:

```bash
export OPENAI_BASE_URL=http://localhost:8899/v1
```

Requests sent through that URL appear in the local AEP dashboard at
`http://localhost:8899/dashboard/`. The proxy appends the request path, so
`ace init` removes a trailing `/v1` from the upstream base URL before passing
it to the container. A custom Anthropic endpoint can use
`UPSTREAM_ANTHROPIC_BASE_URL` and an agent-side `ANTHROPIC_BASE_URL` instead.

For compatibility, `ace init` also accepts `OPENAI_BASE_URL` or
`ANTHROPIC_BASE_URL` as the upstream before the agent is pointed at the proxy.
The `UPSTREAM_` names take precedence, avoiding a loop when the agent's base
URL already points to `localhost:8899`. If a standard base URL points back to
the proxy or both standard base URLs are set, `ace init` warns and uses the
default proxy target. Invalid or competing `UPSTREAM_` URLs stop proxy startup
until corrected. An existing proxy keeps its current target until it is
stopped and started again.

For a custom upstream, the proxy forwards the coding agent's authentication
header by default. To have the proxy use the provider key from the host
environment instead, set `ACE_PROXY_FORWARD_PROVIDER_KEY=1` before `ace init`.
The selected provider's key is passed as `AEP_TARGET_API_KEY` and, for
compatibility with older images, under the provider variable the image reads.
The value is not included in the container command arguments. When a standard
`OPENAI_BASE_URL` or `ANTHROPIC_BASE_URL` points exactly to that provider's
official API host, `ace init` forwards its matching key automatically. It
prints the selected target and source variable before startup.

If automatic startup fails, the equivalent manual container command for the
example node is:

```bash
docker run -d --name safeclaw-proxy -p 8899:8899 \
  ghcr.io/aceteam-ai/aep-proxy:latest \
  proxy --port 8899 --host 0.0.0.0 --target http://node.internal:8000
```

Workflows use [litellm](https://docs.litellm.ai/) under the hood, which supports 100+ LLM providers — including local model servers. No API key needed for local models.

### Ollama

```bash
# 1. Start Ollama (https://ollama.com)
ollama serve
ollama pull llama3

# 2. Create a workflow using the Ollama model
ace workflow create hello-llm -o local-chat.json
# When prompted for "model", enter: ollama/llama3

# 3. Run it
ace workflow run local-chat.json --input prompt="Hello from local LLM"
```

### vLLM

```bash
# 1. Start vLLM server
vllm serve meta-llama/Llama-3-8b --port 8000

# 2. Set the base URL and create a workflow
export OPENAI_API_BASE=http://localhost:8000/v1
ace workflow create hello-llm -o vllm-chat.json
# When prompted for "model", enter: openai/meta-llama/Llama-3-8b

# 3. Run it
ace workflow run vllm-chat.json --input prompt="Hello from vLLM"
```

### Cloud APIs

```bash
export OPENAI_API_KEY=sk-...          # OpenAI
export ANTHROPIC_API_KEY=sk-ant-...   # Anthropic
export GEMINI_API_KEY=...             # Google Gemini
```

The model name in your workflow JSON determines which provider is used. Examples:
- `gpt-4o-mini` — OpenAI
- `claude-3-haiku-20240307` — Anthropic
- `gemini/gemini-pro` — Google
- `ollama/llama3` — Ollama (local)
- `openai/model-name` + `OPENAI_API_BASE` — vLLM, LM Studio, or any OpenAI-compatible server

See [litellm provider docs](https://docs.litellm.ai/docs/providers) for the full list.

## Development

```bash
# Install dependencies
pnpm install

# Build
pnpm build

# Build in watch mode
pnpm dev

# Type check
pnpm lint

# Run tests
pnpm test

# Run tests in watch mode
pnpm test:watch

# Run tests with coverage
pnpm test:coverage

# Run integration tests only
pnpm test:integration
```

## Native harness development

The shared [native session panels](docs/native-sessions.md) use the
[Codex adapter](docs/codex-adapter.md) for successive explicit
turns in one Ace-created native thread using Codex CLI 0.154.0. It preserves native
authentication and permissions and has credential-free synthetic tests. The
[turn lifecycle amendment](docs/native-turn-lifecycle.md) distinguishes native turns
from the local session lifetime. [Explicit managed resume](docs/native-session-resume.md)
uses only locally registered sessions and never replays old commands or approvals.
The [Codex external intake foundation](docs/codex-external-intake.md) preserves
peer handoffs as native tool output with explicit acceptance and ambiguity states.

## Related

- **[aceteam-nodes](https://github.com/aceteam-ai/aceteam-nodes)** — Python workflow node library (the execution engine behind this CLI)
- **[Workflow Engine](https://github.com/adanomad/workflow-engine)** — DAG-based workflow execution engine

## License

MIT

### Task workflow graphs

Built-in tasks use the same `WorkflowGraph` JSON format as bundled workflow
examples. `ace run summarize "text"` still uses your configured default model;
`--model` overrides LLM nodes without changing graph structure.

A custom task can store a graph in `~/.ace/patterns/<task-id>/workflow.json`.
The graph uses `input_node`, `inner_nodes`, `output_node`, and `edges`. A named
text task accepts a string `prompt` and returns a string `response`; graphs
with other required inputs run directly with `ace run workflow.json --input
key=value`. Graph-defined models remain unchanged unless `--model` is supplied.
User tasks override bundled tasks. Existing `system.md` tasks still work;
`workflow.json` takes precedence when both files exist. Invalid user graphs
report an error instead of silently selecting a bundled task.

The `api-to-llm` graph now validates and executes with the v2 RC runtime. A
credential-free check fetched a loopback fixture and used a synthetic LLM reply;
no live model call was made. See the [runtime migration and canonical
references](docs/workflow-engine-runtime.md).

Authenticated platform template browsing and explicit local or credit-consuming
remote execution are available through `ace templates` and the Work panel.
Existing Fabric workflow execution keeps its current command semantics.
