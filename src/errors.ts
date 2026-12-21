export const ALLOWLISTED_ERROR_CODES = [
  "unauthorized",
  "payment_required",
  "not_found",
  "invalid_filter",
  "rate_limited",
  "unavailable",
] as const;

export type ToolErrorCode = (typeof ALLOWLISTED_ERROR_CODES)[number];

export interface McpToolErrorOptions {
  code: ToolErrorCode;
  message: string;
  checkoutUrl?: string;
  retryAfterSeconds?: number;
}

export class McpToolError extends Error {
  readonly code: ToolErrorCode;
  readonly checkoutUrl: string | undefined;
  readonly retryAfterSeconds: number | undefined;

  constructor(options: McpToolErrorOptions) {
    super(options.message);
    this.name = "McpToolError";
    this.code = options.code;
    this.checkoutUrl = options.checkoutUrl;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

export interface ToolErrorResult {
  [key: string]: unknown;
  isError: true;
  content: Array<{ type: "text"; text: string }>;
}

/**
 * Ensures any checkout URL returned from the API is a safe http(s) URL before
 * surfacing it to MCP clients.
 */
export function sanitizeCheckoutUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) {
    return undefined;
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol === "https:") {
      return parsed.toString();
    }
    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
    ) {
      return parsed.toString();
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function formatToolError(error: McpToolError): ToolErrorResult {
  const payload: Record<string, unknown> = {
    error: error.code,
    message: error.message,
  };
  if (error.checkoutUrl) {
    payload.checkout_url = error.checkoutUrl;
  }
  if (error.retryAfterSeconds !== undefined) {
    payload.retry_after_seconds = error.retryAfterSeconds;
  }

  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(payload) }],
  };
}

export function toSafeToolError(error: unknown): McpToolError {
  if (error instanceof McpToolError) {
    return error;
  }
  return new McpToolError({
    code: "unavailable",
    message: "The DataForStartups service is temporarily unavailable. Try again shortly.",
  });
}

/**
 * Extracts an allowlisted error code from a returned MCP tool result envelope.
 * Never returns raw error messages or arbitrary strings.
 */
export function extractToolErrorCode(result: unknown): ToolErrorCode | "unknown" | undefined {
  if (!result || typeof result !== "object") {
    return undefined;
  }
  const record = result as { isError?: unknown; content?: unknown };
  if (record.isError !== true) {
    return undefined;
  }

  if (Array.isArray(record.content)) {
    for (const item of record.content) {
      if (
        item &&
        typeof item === "object" &&
        (item as { type?: unknown }).type === "text" &&
        typeof (item as { text?: unknown }).text === "string"
      ) {
        const text = (item as { text: string }).text;
        try {
          const parsed = JSON.parse(text) as { error?: unknown };
          if (
            typeof parsed.error === "string" &&
            (ALLOWLISTED_ERROR_CODES as readonly string[]).includes(parsed.error)
          ) {
            return parsed.error as ToolErrorCode;
          }
        } catch {
          for (const code of ALLOWLISTED_ERROR_CODES) {
            if (text.includes(code)) {
              return code;
            }
          }
        }
      }
    }
  }

  return "unknown";
}
