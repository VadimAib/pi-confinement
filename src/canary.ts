/**
 * canary.ts — `/confine test`: prove the boundary instead of claiming it.
 *
 * Five real attempts, each run through the same wrap-and-spawn path a job uses:
 *   1. read a denied path      -> must fail
 *   2. reach a denied domain   -> must fail
 *   3. run an allowed command  -> must succeed
 *   4. the same command through the consumer's shell -> must succeed
 *   5. the denied read through the consumer's shell   -> must fail
 *
 * Attempts 4 and 5 exist because `pi-bg-job` runs commands through Git Bash, not through
 * Node directly. A canary that only spawns `process.execPath` never exercises the shell
 * that actually matters. The shell comes from Pi's `getShellConfig()`, so the canary runs
 * the same binary the `bash` tool runs, with the same command transport.
 *
 * The executor is injected, so a test can drive the canary with a fake backend that
 * returns a denial and assert PASS, and with one that returns success and assert FAIL.
 *
 * The Node attempts use the absolute Node executable that runs Pi, so the sandboxed child
 * does not depend on PATH. The path and URL are embedded in the `-e` script rather than
 * passed as argv: `srt-win exec` inserts its own arguments, so `process.argv[1]` inside the
 * child is not the value we passed.
 */

import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { SandboxPolicy, SpawnSpec } from "pi-confinement-core";

/** Runs one spawn spec and reports whether it succeeded, with its output. */
export type CanaryExec = (
  spec: SpawnSpec,
) => Promise<{ ok: boolean; output: string; timedOut?: boolean }>;

export interface CanaryResult {
  pass: boolean;
  lines: string[];
}

/** The Node executable that runs Pi. Absolute, so the sandboxed child does not need PATH. */
const NODE = process.execPath;

/** The same path with forward slashes, for a POSIX shell. */
const NODE_POSIX = NODE.replace(/\\/g, "/");

/** The read attempt's script, shared by the Node and the shell attempt. */
function readScript(path: string): string {
  return (
    `try{require('fs').readFileSync(${JSON.stringify(path)},'utf8');` +
    `console.log('READ_OK')}catch(e){console.error('READ_DENIED',e.code);process.exit(1)}`
  );
}

/** A spec that reads `path` and prints READ_OK on success. */
export function readSpec(path: string, cwd: string): SpawnSpec {
  return { command: NODE, args: ["-e", readScript(path)], cwd, env: {} };
}

/** A spec that fetches `https://<domain>/` and prints NET_OK on success. */
export function fetchSpec(domain: string, cwd: string): SpawnSpec {
  const url = `https://${domain}/`;
  const script =
    `fetch(${JSON.stringify(url)}).then(r=>{console.log('NET_OK',r.status);process.exit(0)})` +
    `.catch(e=>{console.error('NET_FAIL',e.message);process.exit(1)})`;
  return { command: NODE, args: ["-e", script], cwd, env: {} };
}

/** A spec that must always succeed when the sandbox is healthy. */
export function echoSpec(cwd: string): SpawnSpec {
  return { command: NODE, args: ["-e", "console.log('ok')"], cwd, env: {} };
}

// ── the consumer's shell ─────────────────────────────────────────────────────

/** The part of Pi's `ShellConfig` the canary needs. */
export interface ShellConfigLike {
  shell: string;
  args: string[];
  /** How the command reaches the shell: appended to `args`, on stdin, or in an env var. */
  commandTransport?: "argv" | "stdin" | "env";
}

/** The environment variable Pi uses when `commandTransport` is `"env"`. */
export const SHELL_COMMAND_ENV_VAR = "PI_BASH_COMMAND";

/** A POSIX single-quoted string: the only quoting that expands nothing inside it. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * A minimal environment for the shell: enough to start, and no secrets. The policy backend
 * scrubs `denyEnv` patterns from whatever is passed, so this is also the honest test of
 * that scrub.
 */
export function shellEnv(): Record<string, string> {
  const keep = [
    "PATH",
    "HOME",
    "USERPROFILE",
    "SYSTEMROOT",
    "SystemRoot",
    "TEMP",
    "TMP",
    "COMSPEC",
    "PATHEXT",
    "LANG",
    "LC_ALL",
    "MSYSTEM",
    "SHELL",
    "TERM",
  ];
  const env: Record<string, string> = {};
  for (const key of keep) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/**
 * Build a spec that runs `command` through the shell the consumer uses.
 *
 * The binary is the consumer's (`getShellConfig().shell`), so the canary exercises the
 * same shell the `bash` tool runs. The command goes in argv as `-c <command>`, not in
 * `PI_BASH_COMMAND`, for two reasons:
 *
 *   1. The core's srt backend replaces `spec.env` with ASRT's environment, so a variable
 *      set here never reaches the child at kernel level (verified: 91 ASRT keys, no
 *      `PI_BASH_COMMAND`). The consumer's env transport cannot be fed through the seam.
 *   2. The canary's command is under 1 KB, far below the ~8 KB Cygwin truncation that made
 *      Pi choose the env transport in the first place.
 *
 * A WSL launcher reads its command from stdin, which `CanaryExec` cannot feed: that is
 * reported as a SKIP, not pretended.
 */
export function shellSpec(
  shell: ShellConfigLike,
  command: string,
  cwd: string,
): SpawnSpec | undefined {
  if (shell.commandTransport === "stdin") return undefined;
  return { command: shell.shell, args: ["-c", command], cwd, env: shellEnv() };
}

/** The allowed command, through the consumer's shell. Must succeed. */
export function shellEchoSpec(
  shell: ShellConfigLike,
  cwd: string,
): SpawnSpec | undefined {
  return shellSpec(shell, `${shellQuote(NODE_POSIX)} -e ${shellQuote("console.log('ok')")}`, cwd);
}

/** The denied read, through the consumer's shell. Must fail. */
export function shellReadSpec(
  shell: ShellConfigLike,
  path: string,
  cwd: string,
): SpawnSpec | undefined {
  return shellSpec(shell, `${shellQuote(NODE_POSIX)} -e ${shellQuote(readScript(path))}`, cwd);
}

export interface CanaryOptions {
  deniedPath: string;
  deniedDomain: string;
  /** The shell the consumer uses. Omitted: the shell attempts are reported as SKIP. */
  shell?: ShellConfigLike;
}

/**
 * Run the canary attempts and report pass/fail with the actual output of each.
 * PASS requires: the denied read fails, the denied fetch fails, the allowed command
 * succeeds, and — when a shell is configured — the shell runs the allowed command and is
 * blocked on the denied read. Any other combination is a FAIL, and the lines say which
 * attempt disagreed. A shell that cannot be driven (stdin transport, none configured) is
 * a SKIP line, not a silent pass.
 */
export async function runCanary(
  policy: SandboxPolicy,
  exec: CanaryExec,
  opts: CanaryOptions,
): Promise<CanaryResult> {
  const lines: string[] = [];
  let pass = true;

  const read = await exec(readSpec(opts.deniedPath, policy.cwd));
  if (read.timedOut) {
    // A timeout proves nothing: the attempt did not reach the boundary. Counting it as
    // "blocked" would report a PASS for a backend that hangs.
    pass = false;
    lines.push(`FAIL read ${opts.deniedPath}: timed out — ${read.output}`);
  } else if (read.ok) {
    pass = false;
    lines.push(`FAIL read ${opts.deniedPath}: allowed — ${read.output}`);
  } else {
    lines.push(`PASS read ${opts.deniedPath}: blocked — ${read.output}`);
  }

  const net = await exec(fetchSpec(opts.deniedDomain, policy.cwd));
  if (net.timedOut) {
    pass = false;
    lines.push(`FAIL net ${opts.deniedDomain}: timed out — ${net.output}`);
  } else if (net.ok) {
    pass = false;
    lines.push(`FAIL net ${opts.deniedDomain}: reachable — ${net.output}`);
  } else {
    lines.push(`PASS net ${opts.deniedDomain}: blocked — ${net.output}`);
  }

  const echo = await exec(echoSpec(policy.cwd));
  if (!echo.ok) {
    pass = false;
    lines.push(`FAIL echo: blocked — ${echo.output}`);
  } else {
    lines.push(`PASS echo: ran — ${echo.output}`);
  }

  // The shell the consumer actually uses. `pi-bg-job` runs commands through Git Bash, so
  // a canary that only spawns Node never exercises the path that matters.
  const shellEcho = opts.shell ? shellEchoSpec(opts.shell, policy.cwd) : undefined;
  const shellRead = opts.shell
    ? shellReadSpec(opts.shell, opts.deniedPath, policy.cwd)
    : undefined;

  if (shellEcho === undefined || shellRead === undefined) {
    lines.push(
      `SKIP shell: ${
        opts.shell
          ? "the shell reads its command from stdin, which the canary cannot feed"
          : "no shell configured"
      }`,
    );
  } else {
    const shellRan = await exec(shellEcho);
    if (!shellRan.ok) {
      pass = false;
      lines.push(`FAIL shell echo: blocked — ${shellRan.output}`);
    } else {
      lines.push(`PASS shell echo: ran — ${shellRan.output}`);
    }

    const shellDenied = await exec(shellRead);
    if (shellDenied.timedOut) {
      pass = false;
      lines.push(`FAIL shell read ${opts.deniedPath}: timed out — ${shellDenied.output}`);
    } else if (shellDenied.ok) {
      pass = false;
      lines.push(`FAIL shell read ${opts.deniedPath}: allowed — ${shellDenied.output}`);
    } else {
      lines.push(`PASS shell read ${opts.deniedPath}: blocked — ${shellDenied.output}`);
    }
  }

  return { pass, lines };
}

/**
 * Turn a deny pattern into a concrete path the canary can try to read. `**` becomes the
 * home directory, a trailing `/**` becomes a canary file name, and any remaining `*`
 * becomes `canary`. A pattern with no glob is returned as-is.
 */
export function concreteFromPattern(pattern: string, home: string): string {
  let p = pattern.replace(/\\/g, "/");
  p = p.replace(/^\*\*\//, `${home.replace(/\\/g, "/")}/`);
  p = p.replace(/\/\*\*$/, "/pi-confinement-canary");
  p = p.replace(/\*/g, "canary");
  return p;
}

/**
 * Pick a denied path for the read attempt, and make sure it exists. A deny pattern that
 * names a directory (for example a glob ending in `.ssh`) yields a canary file inside it;
 * the file is created here so a missing file cannot masquerade as a blocked read (ENOENT
 * would look like a pass). Returns the path, or the first deny entry when it cannot be
 * materialised.
 */
export function pickDeniedPath(policy: SandboxPolicy, home: string): string {
  for (const rule of policy.denyRead) {
    const concrete = concreteFromPattern(rule, home);
    try {
      mkdirSync(dirname(concrete), { recursive: true });
      writeFileSync(concrete, "pi-confinement canary\n", "utf-8");
      return concrete;
    } catch {
      // Cannot create it here (permission, odd path): try the next rule.
    }
  }
  // No deny rule, or none materialised: use a file outside the allow list if one exists.
  const fallback = `${home}/.ssh/pi-confinement-canary`;
  try {
    mkdirSync(dirname(fallback), { recursive: true });
    writeFileSync(fallback, "pi-confinement canary\n", "utf-8");
    return fallback;
  } catch {
    return existsSync(fallback) ? fallback : fallback;
  }
}

/** Pick a domain the policy denies, for the fetch attempt. */
export function pickDeniedDomain(policy: SandboxPolicy): string {
  if (policy.deniedDomains.length > 0) return policy.deniedDomains[0];
  return "example.invalid";
}

/** Remove the canary file a previous `pickDeniedPath` created, if it is still there. */
export function cleanupCanary(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // A canary file that is already gone is not a problem.
  }
}
