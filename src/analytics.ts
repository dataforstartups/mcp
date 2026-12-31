import { createHash } from "node:crypto";

import type { Config } from "./config.js";

/** Everything that is ever sent. No tokens, prompts, arguments, messages or rows. */
export interface ToolCall {
  readonly tool: string;
  readonly elapsedMs: number;
  readonly outcome: "success" | "tool_error" | "exception";
  readonly userId: string | undefined;
}

export type RecordToolCall = (call: ToolCall) => void;

export function createAnalytics(
  config: Config,
  version: string,
  /** Keeps the worker alive until the event is sent. */
  waitUntil: (sent: Promise<unknown>) => void,
  send: typeof fetch = fetch,
): RecordToolCall {
  const { posthogApiKey, posthogHost } = config;
  if (!posthogApiKey) {
    return () => {};
  }
  return ({ tool, elapsedMs, outcome, userId }) => {
    const person = userId && createHash("sha256").update(userId).digest("hex").slice(0, 24);
    waitUntil(
      send(`${posthogHost}/capture/`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          api_key: posthogApiKey,
          event: "mcp_tool_call",
          distinct_id: person ? `usr_${person}` : "anonymous",
          properties: {
            tool_name: tool,
            elapsed_ms: Math.round(elapsedMs),
            outcome,
            server_version: version,
          },
        }),
        signal: AbortSignal.timeout(2000),
      }).catch(() => undefined),
    );
  };
}
