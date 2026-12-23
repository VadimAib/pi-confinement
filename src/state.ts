/**
 * state.ts — the confinement state and how it is resolved.
 *
 * The state separates the *configured* level (what the policy file says) from the
 * *achieved* level (what the backend proved). When the probe fails, the achieved level is
 * `none` and `probeError` is set: the status line then says `unavailable (reason)`, never
 * the configured level. Claiming "kernel" while nothing is enforced is the failure mode
 * source 14 documents.
 *
 * `resolveState` is pure apart from the injected `load` and `probe`, so a test can drive it
 * without the Pi runtime, the filesystem, or a real backend.
 */

import type { Level, SandboxPolicy } from "pi-confinement-core";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface ConfinementState {
  policy: SandboxPolicy;
  /** The level actually achieved. `none` when the probe failed. */
  level: Level;
  /** Set when the policy could not be loaded or the backend failed its probe. */
  probeError?: string;
  enabled: boolean;
  /** In-memory grants from `/confine allow`; lost on `/reload`. */
  sessionAllow: string[];
  /** In-memory denials from `/confine deny`; lost on `/reload`. */
  sessionDeny: string[];
}

export type ProbeFn = (
  policy: SandboxPolicy,
) => Promise<{ ok: boolean; level: Level; reason?: string }>;

export type LoadFn = (cwd: string) => Promise<SandboxPolicy>;

/** A policy that permits nothing and enforces nothing, used when loading fails. */
export function emptyPolicy(cwd: string): SandboxPolicy {
  return {
    level: "none",
    allowRead: [],
    allowWrite: [],
    denyRead: [],
    denyWrite: [],
    deniedDomains: [],
    allowedDomains: [],
    allowedCommands: [],
    env: {},
    denyEnv: [],
    cwd,
  };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Load the policy for `cwd` and probe its backend.
 *
 * Fail-closed: a policy that cannot be loaded, or a backend that fails its probe, yields
 * `level: "none"` plus a `probeError`. The caller must show that error, not the configured
 * level.
 */
export async function resolveState(
  cwd: string,
  probe: ProbeFn,
  load: LoadFn,
): Promise<ConfinementState> {
  let policy: SandboxPolicy;
  let probeError: string | undefined;

  try {
    policy = await load(cwd);
  } catch (error) {
    policy = emptyPolicy(cwd);
    probeError = `policy load failed: ${message(error)}`;
  }

  let level: Level = "none";
  if (probeError === undefined) {
    try {
      const result = await probe(policy);
      if (result.ok) {
        level = result.level;
      } else {
        probeError = result.reason ?? "probe failed";
      }
    } catch (error) {
      probeError = message(error);
    }
  }

  return {
    policy,
    level,
    ...(probeError === undefined ? {} : { probeError }),
    enabled: true,
    sessionAllow: [],
    sessionDeny: [],
  };
}

/** The status-line text. Never claims a level the backend did not prove. */
export function statusText(state: ConfinementState): string {
  if (state.probeError !== undefined) {
    return `confinement: unavailable (${state.probeError})`;
  }
  return `confinement: ${state.level}${state.enabled ? "" : " (off)"}`;
}

/**
 * A fingerprint of the policy file `loadPolicy` would read: the first existing file's
 * path, mtime and size. One `statSync`, so the `tool_call` guard can call it on every
 * read/write/edit without a file watcher — no resource runs unless work runs.
 *
 * The order matches `loadPolicy`: project-local first, then the global fallback. A file
 * that is deleted mid-session changes the fingerprint too, so the status line follows.
 */
export function policyFingerprint(cwd: string, home: string = homedir()): string {
  const candidates = [
    join(cwd, ".pi", "sandbox.json"),
    join(home, ".pi", "agent", "sandbox.json"),
  ];
  for (const path of candidates) {
    try {
      const stat = statSync(path);
      return `${path}:${stat.mtimeMs}:${stat.size}`;
    } catch {
      // Missing or unreadable: try the next location, exactly as loadPolicy does.
    }
  }
  return "none";
}
