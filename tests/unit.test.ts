import { describe, expect, it, vi } from "vitest";

import { createPostHogAnalytics } from "../src/analytics.js";
import { loadConfig } from "../src/config.js";
import {
  McpToolError,
  extractToolErrorCode,
  formatToolError,
  sanitizeCheckoutUrl,
} from "../src/errors.js";
import {
  directoryFiltersSchema,
  isValidIsoDate,
  queryDirectoriesInputSchema,
  validateDatasetSpecificFilters,
} from "../src/schema.js";
import { HttpDataForStartupsClient } from "../src/sdk-client.js";
import {
  createStaticCredentialProvider,
  createTokenExchangeCredentialProvider,
} from "../src/upstream-auth.js";

describe("config loading", () => {
  it("preserves trailing slash in OAUTH_ISSUER while avoiding double slashes in derived endpoints", () => {
    const cfg = loadConfig({ OAUTH_ISSUER: "https://tenant.auth0.com/" });
    expect(cfg.oauthIssuer).toBe("https://tenant.auth0.com/");
    expect(cfg.oauthJwksUri).toBe("https://tenant.auth0.com/.well-known/jwks.json");
    expect(cfg.oauthTokenEndpoint).toBe("https://tenant.auth0.com/token");
    expect(cfg.oauthAuthorizationEndpoint).toBe("https://tenant.auth0.com/authorize");
    expect(cfg.oauthRegistrationEndpoint).toBe("https://tenant.auth0.com/register");
  });
});

describe("schema validation", () => {
  it("validates calendar ISO dates and rejects impossible dates", () => {
    expect(isValidIsoDate("2026-12-21")).toBe(true);
    expect(isValidIsoDate("2024-02-29")).toBe(true);
    expect(isValidIsoDate("2026-02-29")).toBe(false);
    expect(isValidIsoDate("2026-02-30")).toBe(false);
    expect(isValidIsoDate("2026/12/21")).toBe(false);
    expect(isValidIsoDate("not-a-date")).toBe(false);
  });

  it("rejects unknown filter keys and invalid enum values", () => {
    expect(
      directoryFiltersSchema.safeParse({
        cost: "free",
        link_rel: "dofollow",
        requires_backlink: false,
        status: "live",
        verified_after: "2026-12-01",
      }).success,
    ).toBe(true);

    expect(
      directoryFiltersSchema.safeParse({
        unknown_key: "value",
      }).success,
    ).toBe(false);

    expect(
      directoryFiltersSchema.safeParse({
        link_rel: "do_follow",
      }).success,
    ).toBe(false);
  });

  it("validates dataset-specific kind values", () => {
    expect(
      validateDatasetSpecificFilters("mac-app-directories", { kind: "github_list" }),
    ).toBeUndefined();

    const invalid = validateDatasetSpecificFilters("mac-app-directories", {
      kind: "plugin_marketplace",
    });
    expect(invalid).toContain("plugin_marketplace");
    expect(invalid).toContain("mac-app-directories");

    // Unknown dataset ids pass through so the upstream API decides not_found.
    expect(validateDatasetSpecificFilters("future-dataset", { kind: "anything" })).toBeUndefined();
  });

  it("bounds query limit to 1..100", () => {
    expect(
      queryDirectoriesInputSchema.safeParse({ dataset: "mcp-directories", limit: 100 }).success,
    ).toBe(true);
    expect(
      queryDirectoriesInputSchema.safeParse({ dataset: "mcp-directories", limit: 101 }).success,
    ).toBe(false);
    expect(
      queryDirectoriesInputSchema.safeParse({ dataset: "mcp-directories", limit: 0 }).success,
    ).toBe(false);
  });
});

describe("upstream credential providers", () => {
  it("exchanges MCP tokens via RFC 8693, caches results, and coalesces concurrent calls", async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const params = new URLSearchParams(String(init?.body ?? ""));
      expect(params.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:token-exchange");
      expect(params.get("subject_token")).toBe("mcp-token-123");
      expect(params.get("audience")).toBe("https://api.dataforstartups.io");
      expect(params.get("client_id")).toBe("mcp-client");
      expect(params.get("client_secret")).toBe("mcp-secret");
      expect(params.get("scope")).toBe("datasets:read");

      return new Response(JSON.stringify({ access_token: "api-token-xyz", expires_in: 300 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const provider = createTokenExchangeCredentialProvider({
      tokenEndpoint: "https://auth.example.com/token",
      clientId: "mcp-client",
      clientSecret: "mcp-secret",
      audience: "https://api.dataforstartups.io",
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => 1_700_000_000_000,
    });

    const [first, second] = await Promise.all([
      provider.getCredential({
        subjectToken: "mcp-token-123",
        userId: "user-1",
        scopes: ["datasets:read"],
      }),
      provider.getCredential({
        subjectToken: "mcp-token-123",
        userId: "user-1",
        scopes: ["datasets:read"],
      }),
    ]);

    expect(first.accessToken).toBe("api-token-xyz");
    expect(second.accessToken).toBe("api-token-xyz");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Cached on subsequent call.
    const third = await provider.getCredential({
      subjectToken: "mcp-token-123",
      userId: "user-1",
      scopes: ["datasets:read"],
    });
    expect(third.accessToken).toBe("api-token-xyz");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("refuses an exchanged token identical to the MCP subject token", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ access_token: "same-token", expires_in: 300 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    const provider = createTokenExchangeCredentialProvider({
      tokenEndpoint: "https://auth.example.com/token",
      clientId: "mcp-client",
      clientSecret: "mcp-secret",
      audience: "https://api.dataforstartups.io",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    await expect(
      provider.getCredential({
        subjectToken: "same-token",
        userId: "user-1",
        scopes: ["datasets:read"],
      }),
    ).rejects.toMatchObject({ code: "unauthorized" });
  });

  it("rejects static credential equal to the MCP token", async () => {
    const provider = createStaticCredentialProvider("shared-token");
    await expect(
      provider.getCredential({
        subjectToken: "shared-token",
        userId: "user-1",
        scopes: ["datasets:read"],
      }),
    ).rejects.toMatchObject({ code: "unauthorized" });
  });
});

describe("HttpDataForStartupsClient", () => {
  it("retries safe reads on 429 with Retry-After and never retries export_dataset", async () => {
    let readCalls = 0;
    let exportCalls = 0;

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/exports")) {
        exportCalls += 1;
        return new Response(JSON.stringify({ error: "rate_limited" }), {
          status: 429,
          headers: { "retry-after": "0", "content-type": "application/json" },
        });
      }
      readCalls += 1;
      if (readCalls === 1) {
        return new Response(JSON.stringify({ error: "rate_limited" }), {
          status: 429,
          headers: { "retry-after": "0", "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ rows: [], next_cursor: null }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const client = new HttpDataForStartupsClient({
      baseUrl: "https://api.dataforstartups.io",
      pricingUrl: "https://dataforstartups.io/pricing",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const page = await client.queryDirectories(
      { dataset: "mcp-directories", limit: 10 },
      { accessToken: "api-token", userId: "usr-1" },
    );
    expect(page.rows).toEqual([]);
    expect(readCalls).toBe(2);

    await expect(
      client.exportDataset(
        { dataset: "mcp-directories", format: "csv" },
        { accessToken: "api-token", userId: "usr-1" },
      ),
    ).rejects.toMatchObject({ code: "rate_limited" });
    expect(exportCalls).toBe(1);
  });

  it("translates 402 payment_required with sanitized checkout_url and hides 500 internals", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/exports")) {
        return new Response(
          JSON.stringify({
            error: "payment_required",
            checkout_url: "https://checkout.dodopayments.com/session/abc",
            internal_trace: "secret-sql-query-and-header",
          }),
          { status: 402, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("SQLITE_ERROR: internal stack trace Bearer api-token", {
        status: 500,
      });
    });

    const client = new HttpDataForStartupsClient({
      baseUrl: "https://api.dataforstartups.io",
      pricingUrl: "https://dataforstartups.io/pricing",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    try {
      await client.exportDataset(
        { dataset: "design-directories", format: "json" },
        { accessToken: "api-token", userId: "usr-1" },
      );
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(McpToolError);
      const toolError = error as McpToolError;
      expect(toolError.code).toBe("payment_required");
      expect(toolError.checkoutUrl).toBe("https://checkout.dodopayments.com/session/abc");
      expect(toolError.message).not.toContain("secret-sql-query");
    }

    try {
      await client.listDatasets({ accessToken: "api-token", userId: "usr-1" });
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(McpToolError);
      const toolError = error as McpToolError;
      expect(toolError.code).toBe("unavailable");
      expect(toolError.message).not.toContain("SQLITE_ERROR");
      expect(toolError.message).not.toContain("api-token");
    }
  });

  it("rejects unsafe checkout URLs", () => {
    expect(sanitizeCheckoutUrl("https://checkout.dodopayments.com/s/1")).toBe(
      "https://checkout.dodopayments.com/s/1",
    );
    expect(sanitizeCheckoutUrl("javascript:alert(1)")).toBeUndefined();
    expect(sanitizeCheckoutUrl("http://evil.example.com/pay")).toBeUndefined();
  });
});

describe("PostHog analytics allowlist", () => {
  it("sends only allowlisted metadata and hashes userId", async () => {
    const captured: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      captured.push({
        url: String(input),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ status: 1 }), { status: 200 });
    });

    const analytics = createPostHogAnalytics({
      apiKey: "phc_test_key",
      host: "https://us.i.posthog.com",
      serverVersion: "0.1.0",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    analytics.recordToolCall({
      toolName: "export_dataset",
      elapsedMs: 42.7,
      outcome: "tool_error",
      errorCode: "payment_required",
      userId: "user-secret-123",
    });

    await vi.waitFor(() => {
      expect(captured).toHaveLength(1);
    });

    const event = captured[0]!;
    expect(event.url).toBe("https://us.i.posthog.com/capture/");
    expect(event.body.event).toBe("mcp_tool_call");
    expect(event.body.distinct_id).toMatch(/^usr_[a-f0-9]{24}$/u);
    expect(String(event.body.distinct_id)).not.toContain("user-secret-123");
    expect(event.body.properties).toEqual({
      tool_name: "export_dataset",
      elapsed_ms: 43,
      outcome: "tool_error",
      server_version: "0.1.0",
      error_code: "payment_required",
    });
  });

  it("never throws when PostHog fails", () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("PostHog unreachable");
    });

    const analytics = createPostHogAnalytics({
      apiKey: "phc_test_key",
      host: "https://us.i.posthog.com",
      serverVersion: "0.1.0",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(() =>
      analytics.recordToolCall({
        toolName: "query_directories",
        elapsedMs: 12,
        outcome: "success",
      }),
    ).not.toThrow();
  });

  it("extracts allowlisted error codes from formatted tool errors", () => {
    const result = formatToolError(
      new McpToolError({
        code: "payment_required",
        message: "Upgrade required",
        checkoutUrl: "https://checkout.dodopayments.com/s/1",
      }),
    );
    expect(extractToolErrorCode(result)).toBe("payment_required");
  });
});
