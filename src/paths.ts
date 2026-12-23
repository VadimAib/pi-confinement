/**
 * paths.ts — path matching for the advisory `tool_call` guard.
 *
 * Deny wins over allow. A pattern with no glob characters is a prefix match; a pattern
 * with `*`, `**` or `?` is a glob. `~` expands to the home directory, and a relative
 * pattern resolves against the policy cwd.
 *
 * This is advisory: it runs in the Node process, so the kernel cannot see the tool call.
 * It closes what the kernel cannot, and it is honest about being a check, not a boundary.
 */

import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/** The path lists a policy contributes to the guard. */
export interface PathPolicy {
  allowRead: string[];
  allowWrite: string[];
  denyRead: string[];
  denyWrite: string[];
}

export interface PathContext {
  cwd: string;
  home?: string;
  /** Session grants from `/confine allow` (in-memory, lost on restart). */
  sessionAllow?: string[];
  /** Session denials from `/confine deny` (in-memory, lost on restart). */
  sessionDeny?: string[];
}

/** Normalize separators to `/`, collapse repeats, strip a trailing slash. */
export function normalizePath(p: string): string {
  let s = p.replace(/\\/g, "/");
  s = s.replace(/\/{2,}/g, "/");
  if (s.length > 1 && s.endsWith("/")) s = s.slice(0, -1);
  return s;
}

/** Expand a leading `~` to the home directory. */
export function expandHome(p: string, home: string): string {
  if (p === "~") return home;
  if (p.startsWith("~/") || p.startsWith("~\\")) return home + p.slice(1);
  return p;
}

/** Resolve a pattern or path against the cwd when it is relative. */
function resolveAgainst(p: string, cwd: string, home: string): string {
  let s = expandHome(p, home);
  if (!isAbsolute(s) && !/^[A-Za-z]:[\\/]/.test(s)) s = join(cwd, s);
  return normalizePath(s);
}

/** Compile a glob to an anchored RegExp. `**` matches across separators, `*` does not. */
export function globToRegExp(pattern: string): RegExp {
  let out = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern[i];
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        out += ".*";
        i += 1;
        // `**/` matches zero or more directories, so swallow the slash.
        if (pattern[i + 1] === "/") i += 1;
      } else {
        out += "[^/]*";
      }
    } else if (c === "?") {
      out += "[^/]";
    } else if ("\\^$.|+()[]{}".includes(c)) {
      out += "\\" + c;
    } else {
      out += c;
    }
  }
  return new RegExp("^" + out + "$");
}

/** Does `path` match `pattern`? Prefix match when the pattern has no glob characters. */
export function matchPath(path: string, pattern: string, ctx: PathContext): boolean {
  const home = ctx.home ?? homedir();
  const p = resolveAgainst(path, ctx.cwd, home);
  const pat = resolveAgainst(pattern, ctx.cwd, home);
  if (!/[*?]/.test(pat)) {
    return p === pat || p.startsWith(pat + "/");
  }
  return globToRegExp(pat).test(p);
}

/**
 * Is `path` allowed by the policy plus session grants?
 *
 * Order: deny first (session deny, then policy denyRead/denyWrite), then allow (session
 * allow, then policy allowRead/allowWrite). No allow rules at all means unrestricted.
 */
export function pathAllowed(
  path: string,
  policy: PathPolicy,
  ctx: PathContext,
): boolean {
  const deny = [
    ...(ctx.sessionDeny ?? []),
    ...policy.denyRead,
    ...policy.denyWrite,
  ];
  if (deny.some((rule) => matchPath(path, rule, ctx))) return false;

  const allow = [
    ...(ctx.sessionAllow ?? []),
    ...policy.allowRead,
    ...policy.allowWrite,
  ];
  if (allow.length === 0) return true;
  return allow.some((rule) => matchPath(path, rule, ctx));
}
