# pi-confinement

Confinement status line, `/confine` command, and `tool_call` guard for the Pi coding
agent. Depends on [`pi-confinement-core`](https://github.com/VadimAib/pi-confinement-core).

## What it does

| Feature | What |
|---|---|
| Status line | The level the backend **proved**, always visible. A failed probe shows `confinement: unavailable (reason)`, never the configured level |
| `/confine` | `status`, `probe`, `test`, `allow`, `deny`, `on`, `off` |
| `confinement_status` tool | Report the active level and policy from the LLM |
| `tool_call` guard | Advisory blocking of `read`/`write`/`edit`. Deny wins over allow |
| pi.events | Publishes the active state on the host's shared bus, channel `pi-confinement:state` (exported as `CONFINEMENT_STATE_CHANNEL`), payload `{ session, level, enabled, probeError? }`. The `session` field identifies the emitting session so a parent (orchestrator) can tell subagent/job state apart. Published on `session_start`, `session_before_switch`, `probe`, `on`, `off`, `session_shutdown` |

## Interoperability

`pi-agent-brief ≥1.1.0` subscribes to `pi-confinement:state` on the host's shared event bus (`pi.events`). The extension publishes `{ session, level, enabled, probeError? }` on that channel:

- `level`: `"none"` | `"policy"` | `"kernel"` — the proven sandbox level
- `session`: the session id that emitted the event — lets a parent (orchestrator) distinguish its own state from subagent / background job state
- `enabled`: whether the guard is on (`/confine on` / `off`)
- `probeError`: present only when the backend probe failed; pi-agent-brief treats this as `unavailable` and **fail-closes** — a job never runs unsandboxed with only a warning

Published on `session_start`, `session_before_switch`, `probe`, and the `on`/`off` commands. Without a subscriber the event is best-effort — the channel is optional and nothing breaks.

### Wire contract

`level` in the event payload is always one of `"none"`, `"policy"`, `"kernel"` — **never `"unavailable"`**. When the backend probe fails, `pi-confinement` sends `level: "none"` together with `probeError: <reason>`. Consumers such as `pi-agent-brief` interpret any `probeError` as `"unavailable"` locally and fail closed: the status line renders `confinement: unavailable (<reason>)`, but the event payload itself keeps `level: "none"`.

The channel name is exported as `CONFINEMENT_STATE_CHANNEL` from `index.ts`.

### Publish moments

| Moment | What is published |
|---|---|
| `session_start` | `{ level, enabled }` after the backend probe |
| `session_before_switch` | current `{ level, enabled, probeError? }` |
| `probe` | fresh `{ level, enabled, probeError? }` |
| `/confine on` | `{ level, enabled: true }` |
| `/confine off` | `{ level, enabled: false }` |

### Orchestrator visibility (parent session)

The parent session subscribes to `pi-confinement:state` on the shared bus and tracks
the confinement level of every subagent / background job session. The `confinement_status`
tool reports these remote sessions in its text output and in the structured `details`
field (`details.remoteSessions`). This lets an orchestrator agent know, without probing,
whether each child session is running under `none`, `policy`, or `kernel` confinement.

## Install

From npm:

```sh
npm install pi-confinement
```

From GitHub (the `main` branch — no tags or releases are created for commits):

```sh
npm install VadimAib/pi-confinement
# or
npm install github:VadimAib/pi-confinement
```

As a Pi package:

```sh
pi install pi-confinement
```

The extension depends on `pi-confinement-core`. For the kernel level, also install the
sandbox engine:

```sh
npm install @anthropic-ai/sandbox-runtime@0.0.84
```

### Publish order

The extension cannot be published before the library it imports. Publish in this order:

1. **`pi-confinement-core` first.** Bump its version, run its checks, `npm publish` it.
2. **`pi-confinement` second.** Its `dependencies` entry is a version range
   (`"pi-confinement-core": "^0.1.0"`), which npm resolves from the registry. A `file:`
   dependency works on the machine that has the sibling checkout and nowhere else, so it
   is not shippable.

For local development against the sibling checkout, link it instead of editing the
manifest:

```sh
npm link ../pi-confinement-core
```

## Commits and versions

Before a commit, check the version of `pi-confinement` on npm:

```sh
npm run version:check   # `npm view pi-confinement version` vs package.json
```

Commit only if the version in `package.json` is newer than the version on npm. If the
package is not published yet, any version may be committed; before the next commit,
bump the version if npm already holds the same or a higher one.

No git tag and no GitHub release are created from a commit. Install from the npm
registry or from the `main` branch on GitHub (see Install above).

The package is at `0.3.1` on `main`; `npm test` passes (harness 7/7, debts 9/9, gate PASSED).
When a release is made, publish `pi-confinement-core` first, then `pi-confinement`
(see Publish order above).

## What this does not cover

Read this before trusting the status line.

- **`bash` is not guarded by this extension.** The `tool_call` guard covers `read`,
  `write` and `edit` only. With `pi-sandbox` absent, a `bash` command is not confined at
  all: it runs with your user's full filesystem and network access. Install `pi-sandbox`
  (which wraps the `bash` tool) or run the job through `pi-bg-job`, which wraps the spawn
  with `pi-confinement-core`.
- **The guard is advisory and in-process.** It runs inside the Node process that hosts
  Pi, so it sees the tool call and nothing else. A child process started by `bash`
  bypasses it entirely: the guard never sees that child's `open()` or `connect()`. This is
  the `policy` level, not the `kernel` level. Only a kernel backend (ASRT: Seatbelt,
  bubblewrap, Windows restricted token + WFP) can stop a process the guard never saw.
- **The canary proves the backend, not the guard.** `/confine test` spawns real children
  through the same wrap-and-spawn path a job uses. It cannot prove that the in-process
  guard ran, because the guard is not a process boundary.

## Configure

Create `.pi/sandbox.json` (project-local) or `~/.pi/agent/sandbox.json` (global). The
project-local file wins; the global file is the fallback. A user configures once;
`pi-sandbox` reads the same file.

```json
{
  "level": "kernel",
  "allowRead": ["."],
  "allowWrite": ["."],
  "denyRead": ["**/.ssh/**", "**/.aws/**"],
  "denyWrite": ["**/.git/**"],
  "allowedDomains": ["registry.npmjs.org"],
  "deniedDomains": ["example.invalid"],
  "allowedCommands": ["node", "bash"]
}
```

- `allowRead`/`allowWrite` are prefix or glob patterns. `.` resolves to the policy cwd.
- `denyRead`/`denyWrite` take precedence over the allow lists.
- `deniedDomains` takes precedence over `allowedDomains`.

## Commands

```
/confine status    Show the active level (or "unavailable (reason)")
/confine probe     Re-load the policy and re-probe the backend; fail-closed
/confine test      Canary: run a denied read, a denied fetch, and an allowed command,
                   and report the actual output of each
/confine allow <x> Grant a path for this session (in-memory; lost on restart)
/confine deny <x>  Deny a path for this session (in-memory; lost on restart)
/confine on        Enable the guard
/confine off       Disable the guard
```

`/confine allow` and `/confine deny` change **session** state by default. Add
`--persist` to append the grant to `.pi/sandbox.json`, where it applies from the next
session onward. The grant is applied to the current session either way.

```
/confine allow registry.npmjs.org --persist   # domain: written to allowedDomains
/confine allow "**/secrets" --persist         # path: written to allowRead and allowWrite
/confine deny "C:\data" --persist             # path: written to denyRead and denyWrite
```

## The canary

`/confine test` runs five real attempts through the same wrap-and-spawn path a job uses:

1. read a denied path — must fail,
2. reach a denied domain — must fail,
3. run an allowed command (`node -e "console.log('ok')"`) — must succeed,
4. the same command through the consumer's shell (`getShellConfig()`, Git Bash on this
   machine) — must succeed,
5. the denied read through that shell — must fail.

PASS requires all five. The output is the actual stdout/stderr of each attempt, not a
comparison of policy strings. A timeout is a FAIL for every attempt, including the ones
that must fail: a hung attempt proves nothing. A hung attempt is killed with its whole
tree after 20 s (`taskkill /T` plus the MSYS tree from `ps -W` on Windows, a process group
on POSIX), so a hung canary cannot leak grandchildren.

Attempts 4 and 5 exist because `pi-bg-job` runs commands through Git Bash. A canary that
only spawns `process.execPath` never exercises the shell that actually matters. The shell
is run without a grant: Git Bash under `C:\Program Files` is readable by `Users` by
default, and a grant on that directory fails with ACCESS_DENIED (phase-0 finding).

## Namespacing (non-negotiable)

| Kind | Name |
|---|---|
| Command | `/confine` |
| Tool | `confinement_status` |

Notifications go through `ctx.ui.notify`; no separate typed-message API is used.
No names from `pi-sandbox` are used.

## Levels

| Level | Mechanism | Boundary |
|---|---|---|
| `none` | passthrough | none |
| `policy` | pre-flight command/path check, env scrub, cwd confinement | advisory |
| `kernel` | ASRT (Seatbelt / bubblewrap / Windows restricted token + WFP) | real |

## No prompts

A background job cannot wait for a dialog. Violations appear in the wake message; the
user grants with `/confine allow`, the job reruns.

## Check commands

```sh
npm run typecheck      # tsc --noEmit
npm test               # test:harness + test:debts + test:gate
npm run test:harness   # 7 acceptance checks on the pure modules
npm run test:debts     # one check per debt in AGENTS.md; fails on the code as recorded
npm run test:gate      # end-to-end wiring; exits 1 on a deliberate guard break
npm run test:before    # the same checks against the old code: all fail
node --experimental-strip-types .dev/tests/gate.mjs --real <fixtureDir>   # real backend canary
pi -ne -e ./index.ts   # proves the module graph loads and the tool registers
```
