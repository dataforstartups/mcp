import { createHash } from "node:crypto";

import type { ToolErrorCode } from "./errors.js";

export type ToolCallOutcome = "success" | "tool_error" | "exception";

export interface ToolCallTelemetry {
  readonly toolName: string;
  readonly elapsedMs: number;
  readonly outcome: ToolCallOutcome;
  readonly errorCode?: ToolErrorCode | "unknown";
  readonly userId?: string;
}

export interface AnalyticsRecorder {
  recordToolCall(event: ToolCallTelemetry): void;
}

export interface PostHogAnalyticsOptions {
  apiKey: string | undefined;
  host: string;
  serverVersion: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

interface PostHogCapturePayload {
  api_key: string;
  event: "mcp_tool_call";
  distinct_id: string;
  properties: {
    tool_name: string;
    elapsed_ms: number;
    outcome: ToolCallOutcome;
    server_version: string;
    error_code?: ToolErrorCode | "unknown";
  };
}

function hashUserId(userId: string | undefined): string {
  if (!userId) {
    return "anonymous";
  }
  const digest = createHash("sha256").update(userId).digest("hex").slice(0, 24);
  return `usr_${digest}`;
}

/**
 * PostHog analytics client with a strict property allowlist.
 *
 * Only `tool_name`, `elapsed_ms`, `outcome`, `server_version`, and an
 * allowlisted `error_code` are ever transmitted. Tokens, prompts, raw
 * arguments, and result rows are structurally excluded. Network or HTTP
 * failures are swallowed so analytics can never block or fail tool results.
 */
export function createPostHogAnalytics(options: PostHogAnalyticsOptions): AnalyticsRecorder {
  const apiKey = options.apiKey?.trim();
  const host = options.host.replace(/\/+$/u, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 2000;

  if (!apiKey) {
    return {
      recordToolCall() {
        // PostHog disabled when POSTHOG_API_KEY is not configured.
      },
    };
  }

  const endpoint = `${host}/capture/`;

  return {
    recordToolCall(event: ToolCallTelemetry) {
      const properties: PostHogCapturePayload["properties"] = {
        tool_name: event.toolName,
        elapsed_ms: Math.max(0, Math.round(event.elapsedMs)),
        outcome: event.outcome,
        server_version: options.serverVersion,
      };
      if (event.outcome === "tool_error" && event.errorCode) {
        properties.error_code = event.errorCode;
      }

      const payload: PostHogCapturePayload = {
        api_key: apiKey,
        event: "mcp_tool_call",
        distinct_id: hashUserId(event.userId),
        properties,
      };

      void (async () => {
        try {
          await fetchImpl(endpoint, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(timeoutMs),
          });
        } catch {
          // Analytics failures must never block or fail tool results.
        }
      })();
    },
  };
}
