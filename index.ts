/**
 * index.ts — pi-confinement extension.
 *
 * Shows the active confinement level in the status line, registers `/confine` with
 * subcommands (status, probe, test, allow, deny, on, off), registers the
 * `confinement_status` tool, and guards `read`/`write`/`edit` in a `tool_call` hook.
 *
 * No prompts: a background job cannot wait for a dialog. Violations appear in the wake
 * message; the user grants with `/confine allow`, the job reruns.
 *
 * Namespacing: `/confine`, `confinement_status`. No names from pi-sandbox are used.
 */

import { homedir } from "node:os";
import type {
  ExtensionAPI,
  ExtensionContext,
  ReadToolCallEvent,
  WriteToolCallEvent,
  EditToolCallEvent,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { isToolCallEventType, getShellConfig, type ShellConfig } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  wrapSpawn,
  loadPolicy,
  probePolicy,
  shutdown,
  type SandboxPolicy,
  type SpawnSpec,
} from "pi-confinement-core";
import { pathAllowed } from "./src/paths.ts";
import {
  resolveState,
  statusText,
  emptyPolicy,
  policyFingerprint,
  type ConfinementState,
} from "./src/state.ts";
import {
  runCanary,
  pickDeniedPath,
  pickDeniedDomain,
  cleanupCanary,
  type CanaryExec,
} from "./src/canary.ts";
import { makeCanaryExec } from "./src/exec.ts";
import { persistGrant, type PersistResult } from "./src/persist.ts";

// ── module state ──────────────────────────────────────────────────────────────

let state: ConfinementState = {
  policy: emptyPolicy(process.cwd()),
  level: "none",
  enabled: true,
  sessionAllow: [],
  sessionDeny: [],
};

/** The policy file fingerprint the current state was built from. */
let policyStamp = "";

/** The id of this session, set on session_start. */
let currentSessionId: string | undefined;

/** Confinement state of other sessions observed on the shared event bus. */
const remoteSessionStates = new Map<
  string,
  { level: "none" | "policy" | "kernel"; enabled: boolean; probeError?: string }
 >();

/** Event channel shared with other extensions (pi-agent-brief listens on it). */
export const CONFINEMENT_STATE_CHANNEL = "pi-confinement:state";

/**
 * Publish the current confinement state on the host's shared event bus.
 * The `session` field identifies the emitting session so listeners can tell
 * parent from subagent / background job sessions.
 */
function publishState(pi: ExtensionAPI, ctx?: ExtensionContext): void {
  try {
    let sessionId: string | undefined;
    try {
      sessionId = ctx?.sessionManager?.getSessionId?.();
    } catch {
      // sessionManager not available in this context
    }
    pi.events.emit(CONFINEMENT_STATE_CHANNEL, {
      ...(sessionId !== undefined ? { session: sessionId } : {}),
      level: state.level,
      enabled: state.enabled,
      ...(state.probeError !== undefined ? { probeError: state.probeError } : {}),
    });
  } catch {
    // The event bus is best-effort; a failure here must not block the status line.
  }
}

/**
 * Subscribe to confinement state events from other sessions on the shared bus.
 * Remote session states are tracked so the parent (orchestrator) session can see
 * what confinement level each subagent / background job is running under.
 */
function subscribeToRemoteSessions(pi: ExtensionAPI): void {
  try {
    pi.events.on(CONFINEMENT_STATE_CHANNEL, (payload: any) => {
      const session = payload.session;
      if (!session || session === currentSessionId) return;
      remoteSessionStates.set(session, {
        level: payload.level ?? "none",
        enabled: payload.enabled ?? true,
        ...(payload.probeError !== undefined ? { probeError: payload.probeError } : {}),
      });
    });
  } catch {
    // No event bus: remote session tracking stays empty.
  }
}

/** Load the policy, probe the backend, and repaint the status line. */
async function refreshLevel(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
  const next = await resolveState(ctx.cwd, probePolicy, loadPolicy);
  // Session grants and the on/off switch survive a refresh.
  next.enabled = state.enabled;
  next.sessionAllow = state.sessionAllow;
  next.sessionDeny = state.sessionDeny;
  state = next;
  policyStamp = policyFingerprint(ctx.cwd);
  updateStatus(ctx);
  publishState(pi, ctx);
}

/**
 * Re-read the policy when its file changed since the last load.
 *
 * Called from the `tool_call` guard, which already runs on every read/write/edit, so the
 * status line follows an edit to `.pi/sandbox.json` without a file watcher. One `statSync`
 * when nothing changed; a load and a probe only when it did.
 */
async function refreshIfStale(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
  if (policyFingerprint(ctx.cwd) === policyStamp) return;
  await refreshLevel(pi, ctx);
}

function updateStatus(ctx: ExtensionContext): void {
  ctx.ui.setStatus("pi-confinement", statusText(state));
}

// ── default canary executor: wrap, then spawn for real ───────────────────────

/**
 * The shell the consumer uses, resolved once and cached.
 *
 * `getShellConfig()` may start `where.exe` and `git` on Windows (~100-250 ms), so it is
 * resolved on the first canary run, never at module load. A machine with no shell is not
 * an error here: the canary reports the shell attempts as SKIP.
 */
let shellCache: { config?: ShellConfig } | undefined;
function consumerShell(): ShellConfig | undefined {
  if (shellCache === undefined) {
    try {
      shellCache = { config: getShellConfig() };
    } catch {
      shellCache = {};
    }
  }
  return shellCache.config;
}

/**
 * The default executor: wrap the spec, spawn it, and race the whole thing against a
 * timer that kills the tree, not just the child. The clock and the kill live in
 * `src/exec.ts` so a test can drive them without waiting 20 seconds.
 */
const defaultExec: CanaryExec = makeCanaryExec({
  policy: () => state.policy,
  wrap: wrapSpawn,
  shellPath: () => consumerShell()?.shell,
});

// ── /confine command ─────────────────────────────────────────────────────────

function registerConfineCommand(pi: ExtensionAPI): void {
  pi.registerCommand("confine", {
    description: "Confinement sandbox control: status, probe, test, allow, deny, on, off",
    handler: async (args: string, ctx: ExtensionContext) => {
      const [sub, ...rest] = args.trim().split(/\s+/);

      switch (sub) {
        case "status": {
          ctx.ui.notify(statusText(state), state.probeError ? "warning" : "info");
          break;
        }
        case "probe": {
          await refreshLevel(pi, ctx);
          if (state.probeError) {
            ctx.ui.notify(`probe failed: ${state.probeError}`, "error");
          } else {
            ctx.ui.notify(`probe ok: level ${state.level}`, "info");
          }
          break;
        }
        case "test": {
          const home = homedir();
          const deniedPath = pickDeniedPath(state.policy, home);
          const result = await runCanary(state.policy, defaultExec, {
            deniedPath,
            deniedDomain: pickDeniedDomain(state.policy),
            shell: consumerShell(),
          });
          cleanupCanary(deniedPath);
          ctx.ui.notify(
            `confinement canary: ${result.pass ? "PASS" : "FAIL"}\n${result.lines.join("\n")}`,
            result.pass ? "info" : "warning",
          );
          break;
        }
        case "allow": {
          const result = grant("allow", rest, ctx);
          break;
        }
        case "deny": {
          const result = grant("deny", rest, ctx);
          break;
        }
        case "on": {
          state.enabled = true;
          updateStatus(ctx);
          publishState(pi, ctx);
          ctx.ui.notify("confinement enabled", "info");
          break;
        }
        case "off": {
          state.enabled = false;
          updateStatus(ctx);
          publishState(pi, ctx);
          ctx.ui.notify("confinement disabled", "info");
          break;
        }
        default: {
          ctx.ui.notify(
            "usage: /confine <status|probe|test|allow|deny|on|off> [target] [--persist]",
            "info",
          );
        }
      }
    },
  });
}

// ── confinement_status tool ─────────────────────────────────────────────────

function confinementStatusText(): string {
  const lines = [
    statusText(state),
    `enabled: ${state.enabled}`,
    `policy: ${JSON.stringify(state.policy)}`,
    `session allow: ${state.sessionAllow.join(", ") || "(none)"}`,
    `session deny: ${state.sessionDeny.join(", ") || "(none)"}`,
  ];
  if (remoteSessionStates.size > 0) {
    lines.push("");
    lines.push(`remote sessions (${remoteSessionStates.size}):`);
    for (const [sessionId, remote] of remoteSessionStates.entries()) {
      lines.push(
        "  " + sessionId + ": " + remote.level + (remote.enabled ? "" : " (off)") + (remote.probeError ? " (" + remote.probeError + ")" : ""),
      );
    }
  }
  return lines.join("\n");
}

function registerConfinementStatusTool(pi: ExtensionAPI): void {
  const tool: ToolDefinition = {
    name: "confinement_status",
    label: "Confinement Status",
    description: "Report the active sandbox confinement level and policy.",
    parameters: Type.Object({}),
    async execute() {
      return {
        content: [{ type: "text", text: confinementStatusText() }],
        details: {
          level: state.level,
          enabled: state.enabled,
          ...(state.probeError !== undefined ? { probeError: state.probeError } : {}),
          remoteSessions: Object.fromEntries(remoteSessionStates),
        },
      };
    },
  } as unknown as ToolDefinition;
  pi.registerTool(tool);
}

/**
 * `/confine allow|deny [target] [--persist]`. Without the flag the grant is session-only
 * and the message says so; with it, the target is appended to `.pi/sandbox.json` and the
 * same grant applies from the next session. The session grant is applied either way, so
 * the user is not stuck between issuing the command and reloading.
 */
function grant(
  effect: "allow" | "deny",
  rest: string[],
  ctx: ExtensionContext,
): void {
  const persist = rest.includes("--persist");
  const target = rest.filter((part) => part !== "--persist").join(" ").trim();
  if (target === "") {
    ctx.ui.notify(`usage: /confine ${effect} <path|domain> [--persist]`, "warning");
    return;
  }
  if (effect === "allow") state.sessionAllow.push(target);
  else state.sessionDeny.push(target);

  if (!persist) {
    ctx.ui.notify(
      `${effect} added for ${target} (session only; add --persist to write .pi/sandbox.json)`,
      "info",
    );
    return;
  }

  const result: PersistResult = persistGrant(ctx.cwd, classify(target), effect);
  if (!result.ok) {
    ctx.ui.notify(`${target}: ${result.reason}`, "error");
    return;
  }
  ctx.ui.notify(`${effect} persisted for ${target} in .pi/sandbox.json`, "info");
}

/**
 * A grant target is a network address when it has no path shape: no slash, no backslash
 * and no drive letter. `registry.npmjs.org` and `example.com` are domains; `./secrets`,
 * `~/notes` and `C:\data` are paths. The read/write split is not decidable from the
 * string, so a path grant is written to both `allowRead` and `allowWrite` when allowed,
 * and to both deny lists when denied; the backend resolves the split.
 */
export function classify(target: string): { kind: "domain" | "path"; value: string } {
  const isDomain =
    !target.includes("/") &&
    !target.includes("\\") &&
    !/^[A-Za-z]:/.test(target);
  return { kind: isDomain ? "domain" : "path", value: target };
}

// ── tool_call guard for read/write/edit ──────────────────────────────────────

function guardPath(path: string): boolean {
  return pathAllowed(path, state.policy, {
    cwd: state.policy.cwd,
    sessionAllow: state.sessionAllow,
    sessionDeny: state.sessionDeny,
  });
}

function registerToolCallGuard(pi: ExtensionAPI): void {
  pi.on("tool_call", async (event, ctx) => {
    // The guard is the only hook that runs often enough to notice an edited policy
    // without a watcher. One stat when nothing changed.
    await refreshIfStale(pi, ctx);
    // Fail closed: if the probe failed or the policy could not be loaded, refuse all
    // tool calls. The status line already says `unavailable (reason)`; the guard must
    // match — never continue unsandboxed with only a warning.
    if (state.probeError !== undefined) {
      return { block: true, reason: `confinement unavailable: ${state.probeError}` };
    }
    if (!state.enabled) return undefined;

    if (isToolCallEventType("read", event)) {
      const path = (event.input as ReadToolCallEvent["input"]).path;
      if (!guardPath(path)) {
        return { block: true, reason: `read denied by confinement policy: ${path}` };
      }
      return undefined;
    }

    if (isToolCallEventType("write", event)) {
      const path = (event.input as WriteToolCallEvent["input"]).path;
      if (!guardPath(path)) {
        return { block: true, reason: `write denied by confinement policy: ${path}` };
      }
      return undefined;
    }

    if (isToolCallEventType("edit", event)) {
      const path = (event.input as EditToolCallEvent["input"]).path;
      if (!guardPath(path)) {
        return { block: true, reason: `edit denied by confinement policy: ${path}` };
      }
      return undefined;
    }

    return undefined;
  });
}

// ── lifecycle ───────────────────────────────────────────────────────────────

export default function (pi: ExtensionAPI): void {
  subscribeToRemoteSessions(pi);

  pi.on("session_start", async (_event, ctx) => {
    currentSessionId = ctx?.sessionManager?.getSessionId?.();
    await refreshLevel(pi, ctx);
  });

  pi.on("session_before_switch", async (_event, ctx) => {
    await refreshLevel(pi, ctx);
  });

  // Nothing survives the session: the status line belongs to this session
  // only. Pi tears the extension down on quit, reload and session replacement, and a
  // status line left behind would describe a policy that is no longer loaded.
  pi.on("session_shutdown", async (_event, ctx) => {
    // Release backend resources: `dispose()` on the provider kills the srt-win.exe helper
    // and clears the .acl-init.lock, so the next process's initialize() does not wait
    // out a 60 s session lock. Best-effort — one provider failing does not stop the
    // others, and the status line is always cleared.
    try {
      await shutdown();
    } catch {
      // Teardown must complete regardless.
    }
    ctx.ui.setStatus("pi-confinement", undefined);
    // Publish that this session is ending so remote trackers can drop it.
    try {
      let sessionId: string | undefined;
      try {
        sessionId = ctx?.sessionManager?.getSessionId?.();
      } catch {
        // sessionManager not available in this context
      }
      pi.events.emit(CONFINEMENT_STATE_CHANNEL, {
        ...(sessionId !== undefined ? { session: sessionId } : {}),
        level: "none",
        enabled: false,
        probeError: "session ended",
      });
    } catch {
      // Best-effort: a failing bus must not stop teardown.
    }
    if (currentSessionId !== undefined) {
      remoteSessionStates.delete(currentSessionId);
      currentSessionId = undefined;
    }
  });

  registerConfineCommand(pi);
  registerConfinementStatusTool(pi);
  registerToolCallGuard(pi);
}

// Exported for the headless harness. Pi only uses the default export.
export { pathAllowed } from "./src/paths.ts";
export { resolveState, statusText, emptyPolicy } from "./src/state.ts";
export { runCanary, readSpec, fetchSpec, echoSpec, pickDeniedPath, pickDeniedDomain, shellEchoSpec, shellReadSpec } from "./src/canary.ts";
export type { ConfinementState } from "./src/state.ts";
export type { CanaryExec, CanaryResult } from "./src/canary.ts";
