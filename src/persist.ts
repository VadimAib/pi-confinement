/**
 * persist.ts — session grants that outlive `/reload`.
 *
 * `/confine allow|deny --persist` appends the target to `.pi/sandbox.json` (the same file
 * `pi-sandbox` and `pi-confinement-core` read), not to memory. A grant without the flag
 * stays session-only, which is the default.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { SandboxPolicy } from "pi-confinement-core";

const SANDBOX_JSON = ".pi/sandbox.json";

export type PersistTarget =
  | { kind: "read" | "write" | "path"; value: string }
  | { kind: "domain"; value: string };

export interface PersistResult {
  ok: boolean;
  reason?: string;
}

/**
 * Append one grant to `.pi/sandbox.json`. A file that does not exist is created; a file
 * that does not parse is refused, never silently rewritten (a broken policy file is a
 * load error upstream, and writing over it would hide that).
 */
export function persistGrant(
  cwd: string,
  target: PersistTarget,
  effect: "allow" | "deny",
): PersistResult {
  const path = join(cwd, SANDBOX_JSON);

  let raw = "";
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    raw = "";
  }

  let doc: Record<string, unknown>;
  try {
    doc = raw === "" ? {} : (JSON.parse(raw) as Record<string, unknown>);
  } catch (error) {
    return {
      ok: false,
      reason: `${SANDBOX_JSON} does not parse: ${String(error instanceof Error ? error.message : error)}`,
    };
  }

  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
    return { ok: false, reason: `${SANDBOX_JSON} must be a JSON object` };
  }

  const push = (field: string, value: string) => {
    const list = Array.isArray(doc[field]) ? doc[field] : [];
    doc[field] = [...list, value];
  };

  switch (target.kind) {
    case "read":
      push(effect === "allow" ? "allowRead" : "denyRead", target.value);
      break;
    case "write":
      push(effect === "allow" ? "allowWrite" : "denyWrite", target.value);
      break;
    // A bare path has no decidable read/write split, so it lands on both lists.
    case "path":
      push("allowRead", target.value);
      push("allowWrite", target.value);
      if (effect === "deny") {
        doc["denyRead"] = [...(Array.isArray(doc["denyRead"]) ? doc["denyRead"] : []), target.value];
        doc["denyWrite"] = [...(Array.isArray(doc["denyWrite"]) ? doc["denyWrite"] : []), target.value];
      }
      break;
    case "domain":
      push(effect === "allow" ? "allowedDomains" : "deniedDomains", target.value);
      break;
  }

  try {
    writeFileSync(path, JSON.stringify(doc, null, 2) + "\n", "utf8");
  } catch (error) {
    return {
      ok: false,
      reason: `cannot write ${SANDBOX_JSON}: ${String(error instanceof Error ? error.message : error)}`,
    };
  }

  return { ok: true };
}
