// Guard: block writes to paths that must never be edited by an agent.
// Place at .pi/extensions/guard.ts. Replace PROTECTED with this project's paths.
// Loaded by pi after project trust; run /reload after editing.

import { type ExtensionAPI, isToolCallEventType } from "@earendil-works/pi-coding-agent";

const PROTECTED: RegExp[] = [
  /(^|\/)AGENTS\.md$/,
  /(^|\/)package\.json$/,
  /(^|\/)index\.ts$/,
  /(^|\/)src\//,
  /(^|\/)\.gitignore$/,
  /(^|\/)\.npmignore$/,
];

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", async (event) => {
    const path =
      isToolCallEventType("write", event) || isToolCallEventType("edit", event)
        ? event.input.path
        : undefined;

    if (path && PROTECTED.some((re) => re.test(path))) {
      return {
        block: true,
        reason: `${path} is protected. Change the source that generates it, or ask the human.`,
      };
    }
  });
}
