# Changelog

## [0.4.0] - 2026-12-27

### Added
- Remote session tracking on the shared event bus: every published state event now
  carries a `session` field so a parent (orchestrator) can distinguish subagent /
  background job state from its own. The parent session subscribes to
  `pi-confinement:state` and tracks each remote session's level, enabled flag, and
  probe error. `confinement_status` reports remote sessions in both its text output
  and structured `details.remoteSessions`.

### Removed
- The `pi-confinement` widget (`ctx.ui.setWidget("pi-confinement", …)`): it was noise in the parent session (the status line already shows the level) and invisible in forked sessions (jobs, subagents have no user-facing UI). Status line and `confinement_status` tool remain.

## [0.3.1] - 2026-12-23

### Fixed
- `package.json`: removed self-dependency `"pi-confinement": "^0.2.0"` from `dependencies` — a copy-paste error. `pi-confinement-core` remains the only runtime dependency.

## [0.3.0] - 2026-12-23

### Added
- `.dev/tests/publish.test.mjs`: six checks of the `pi-confinement:state` wire contract — `session_start` emits `{ level, enabled }`, a failed probe emits level `"none"` + `probeError` (never `"unavailable"`), `/confine on`/`off` emit `enabled: true`/`false`, `CONFINEMENT_STATE_CHANNEL` is exported from `index.ts`, and a host with no `pi.events` (or a throwing bus) does not break the status line.
- `test:harness` now also runs `publish.test.mjs`; all test scripts run through `npx tsx` because Node's type stripping cannot handle `pi-confinement-core`'s `.ts` entry under `node_modules/`.
- `.gitignore` / `.npmignore`: `.env` and `.env.*` are ignored so secrets never reach git or the tarball.

### Changed
- `pi-confinement` dependency bumped to `^0.2.0` (what is on npm); publish order remains core first, extension second.
- Version: `0.2.0` → `0.3.0`.

### Cleanup (privacy)
- `.env` / `.env.*` added to both ignore files to prevent secret leaks.

## [0.2.0] - 2026-12-23

### Added
- Publishes the active confinement state on the host's shared event bus, channel `pi-confinement:state`, payload `{ level, enabled, probeError? }`, exported as `CONFINEMENT_STATE_CHANNEL` from `index.ts`. Published on `session_start`, `session_before_switch`, `probe`, `on`, `off`. `pi-agent-brief ≥1.1.0` subscribes and fail-closes on `probeError`; without a subscriber the event is best-effort.

### Changed
- —

### Cleanup (privacy)
- Removed `author` from `package.json`.
- Removed email from `LICENSE` copyright (now `Copyright (c) 2024 Bia`).
