# Changelog

## [0.2.0] - 2026-12-23

### Added
- Publishes the active confinement state on the host's shared event bus, channel `pi-confinement:state`, payload `{ level, enabled, probeError? }`, exported as `CONFINEMENT_STATE_CHANNEL` from `index.ts`. Published on `session_start`, `session_before_switch`, `probe`, `on`, `off`. `pi-agent-brief ≥1.1.0` subscribes and fail-closes on `probeError`; without a subscriber the event is best-effort.

### Changed
- —

### Cleanup (privacy)
- Removed `author` from `package.json`.
- Removed email from `LICENSE` copyright (now `Copyright (c) 2024 Bia`).
