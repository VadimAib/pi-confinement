/**
 * exec.ts — the default canary executor: wrap, spawn, race a timer, kill the tree.
 *
 * The timeout is the reason this module exists. `child.kill()` reaches one process; the
 * canary's child is a wrapper (`srt-win.exe` at kernel level, `cmd.exe` under it), so the
 * Node process that actually hangs is a grandchild and survives. Measured on this machine:
 * a `cmd.exe` wrapper killed with `taskkill /F /PID` (no `/T`) left its grandchild alive.
 * `killTree` is the fix, and it is the same shape `pi-bg-job` uses: `taskkill /F /T` plus
 * the MSYS tree from `ps -W`, and a process group on POSIX.
 *
 * The clock is injectable so a test can prove the tree dies without waiting 20 seconds.
 */

import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import type { SandboxPolicy, SpawnSpec, WrappedSpawn } from "pi-confinement-core";
import type { CanaryExec } from "./canary.ts";

/** A canary attempt that runs longer than this is a FAIL, not a hang. */
export const CANARY_TIMEOUT_MS = 20_000;

export interface CanaryExecDeps {
  /** The policy to wrap with, read at attempt time so a refresh is picked up. */
  policy: () => SandboxPolicy;
  /** `wrapSpawn` from the core, injected so a test can run without a backend. */
  wrap: (spec: SpawnSpec, policy: SandboxPolicy) => Promise<WrappedSpawn>;
  /** Override the 20 s ceiling. A test uses a short one. */
  timeoutMs?: number;
  /**
   * The consumer's POSIX shell, when there is one. Only used to read the MSYS tree with
   * `ps -W`: Git Bash re-parents its children to init, so `taskkill /T` cannot see them.
   */
  shellPath?: () => string | undefined;
}

export interface KillTreeOptions {
  /** A POSIX shell used to read the MSYS tree on Windows. */
  shellPath?: string;
}

/**
 * The Windows pids of a shell's descendants, from the MSYS view (`ps -W`).
 *
 * Git Bash re-parents the shell to init, so `taskkill /T` on the spawned process never
 * reaches the command it runs. The list is collected before the shell is killed: once the
 * shell dies its children are re-parented and the tree is gone.
 */
export function msysDescendants(shellPid: number, shellPath: string): number[] {
  let output = "";
  try {
    output =
      spawnSync(shellPath, ["-c", "ps -W"], {
        encoding: "utf8",
        timeout: 1500,
        windowsHide: true,
      }).stdout ?? "";
  } catch {
    return [];
  }
  const children = new Map<number, number[]>();
  const winpid = new Map<number, number>();
  for (const line of output.split("\n").slice(1)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 4) continue;
    const pid = Number(parts[0]);
    const ppid = Number(parts[1]);
    const win = Number(parts[3]);
    if (!Number.isFinite(pid) || !Number.isFinite(win)) continue;
    winpid.set(pid, win);
    const siblings = children.get(ppid);
    if (siblings) siblings.push(pid);
    else children.set(ppid, [pid]);
  }
  const targets: number[] = [];
  const walk = (pid: number): void => {
    for (const child of children.get(pid) ?? []) {
      const win = winpid.get(child);
      if (win !== undefined) targets.push(win);
      walk(child);
    }
  };
  walk(shellPid);
  return targets;
}

/**
 * Kill a process and everything under it. Synchronous on Windows: an async kill races the
 * child's own next command, and a shell whose `sleep` dies first runs that command before
 * its own kill lands.
 */
export function killTree(pid: number, opts: KillTreeOptions = {}): void {
  if (process.platform === "win32") {
    const taskkill = join(
      process.env.SystemRoot || "C:\\Windows",
      "System32",
      "taskkill.exe",
    );
    // Collect the tree first: once the wrapper dies, its children are re-parented and the
    // tree `taskkill /T` cannot see is gone for good.
    const descendants = opts.shellPath ? msysDescendants(pid, opts.shellPath) : [];
    try {
      spawnSync(taskkill, ["/F", "/T", "/PID", String(pid)], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 1500,
      });
    } catch {
      // Nothing else to try on Windows.
    }
    for (const win of descendants) {
      try {
        const killer = spawn(taskkill, ["/F", "/PID", String(win)], {
          stdio: "ignore",
          windowsHide: true,
          detached: true,
        });
        killer.once("error", () => {});
        killer.unref();
      } catch {
        // Nothing else to try on Windows.
      }
    }
    return;
  }
  // POSIX: the child was spawned detached, so it leads its own process group.
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // The process is already gone.
    }
  }
}

/**
 * Build the default canary executor.
 *
 * The timer covers `wrap` too, because ASRT's `initialize()` can block on a profile grant
 * or a proxy bind — a hang there must be reported as a failed attempt, not freeze the
 * command. The timer is created when the attempt starts, cleared when it ends, and
 * `unref`'d so it never keeps the process alive.
 */
export function makeCanaryExec(deps: CanaryExecDeps): CanaryExec {
  const timeoutMs = deps.timeoutMs ?? CANARY_TIMEOUT_MS;

  return async (spec: SpawnSpec) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let child: ReturnType<typeof spawn> | undefined;

    const timeout = new Promise<{ ok: boolean; output: string; timedOut?: boolean }>((resolve) => {
      timer = setTimeout(() => {
        if (child?.pid !== undefined) {
          killTree(child.pid, { shellPath: deps.shellPath?.() });
        }
        resolve({ ok: false, output: `timed out after ${timeoutMs} ms`, timedOut: true });
      }, timeoutMs);
      timer.unref?.();
    });

    const attempt = (async (): Promise<{ ok: boolean; output: string }> => {
      try {
        const wrapped = await deps.wrap(spec, deps.policy());
        return await new Promise<{ ok: boolean; output: string }>((resolve) => {
          child = spawn(wrapped.command, wrapped.args, {
            cwd: wrapped.cwd,
            env: wrapped.env,
            windowsHide: true,
            // A process group of its own on POSIX, so a kill reaches the children too.
            // Windows uses `taskkill /T`, which needs no group.
            detached: process.platform !== "win32",
          });
          let out = "";
          child.stdout?.on("data", (d: Buffer) => (out += d.toString()));
          child.stderr?.on("data", (d: Buffer) => (out += d.toString()));
          child.on("error", (e) => resolve({ ok: false, output: e.message }));
          child.on("close", (code) =>
            resolve({ ok: code === 0, output: out.trim() || `exit ${code}` }),
          );
        });
      } catch (error) {
        return {
          ok: false,
          output: error instanceof Error ? error.message : String(error),
        };
      }
    })();

    try {
      return await Promise.race([attempt, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
}
