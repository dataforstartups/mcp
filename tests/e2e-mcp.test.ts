import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";

import { MCPClient } from "@mcp-use/client";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createPostHogAnalytics } from "../src/analytics.js";
import type { McpConfig } from "../src/config.js";
import { createServer } from "../src/mcp-server.js";

interface HttpHarness {
  url: string;
  close(): Promise<void>;
}

async function startHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<HttpHarness> {
  const srv = createHttpServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((error) => {
      res.statusCode = 500;
      res.end(String(error));
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const address = srv.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => srv.close((err) => (err ? reject(err) : resolve()))),
  };
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const SAMPLE_ROWS = [
  {
    id: "awesome-mac",
    name: "awesome-mac",
    url: "https://github.com/jaywcjlove/awesome-mac",
    submit_url: "https://github.com/jaywcjlove/awesome-mac/pulls",
    dataset: "mac-app-directories",
    kind: "github_list",
    submit_via: "pull_request",
    cost: "free",
    price_usd: null,
    link_rel: "unknown",
    requires_account: true,
    requires_backlink: false,
    requirements: null,
    status: "live",
    last_verified: "2026-12-21",
    notes: null,
  },
  {
    id: "macmenubar",
    name: "MacMenuBar",
    url: "https://macmenubar.com",
    submit_url: "https://macmenubar.com/submit",
    dataset: "mac-app-directories",
    kind: "menu_bar",
    submit_via: "form",
    cost: "free",
    price_usd: null,
    link_rel: "dofollow",
    requires_account: false,
    requires_backlink: false,
    requirements: "Menu-bar apps only",
    status: "live",
    last_verified: "2026-12-21",
    notes: null,
  },
  {
    id: "macupdate",
    name: "MacUpdate",
    url: "https://www.macupdate.com",
    submit_url: "https://www.macupdate.com/developers",
    dataset: "mac-app-directories",
    kind: "software_catalog",
    submit_via: "form",
    cost: "free_and_paid",
    price_usd: 49,
    link_rel: "nofollow",
    requires_account: true,
    requires_backlink: false,
    requirements: null,
    status: "live",
    last_verified: "2026-12-20",
    notes: null,
  },
];

describe("End-to-end MCP Streamable HTTP lifecycle with real MCP client", () => {
  let oauthServer: HttpHarness;
  let apiServer: HttpHarness;
  let posthogServer: HttpHarness;
  let mcpOrigin: string;
  let mcpServerClose: () => Promise<void>;
  let privateKey: CryptoKey;
  let keyId: string;

  const issuedMcpTokens = new Set<string>();
  const upstreamTokensSeen: string[] = [];
  const posthogEvents: Array<Record<string, unknown>> = [];
  let posthogShouldFail = false;

  async function mintMcpToken(options: {
    sub: string;
    aud: string;
    scope: string;
    expiresInSec?: number;
  }): Promise<string> {
    const nowSec = Math.floor(Date.now() / 1000);
    const exp = nowSec + (options.expiresInSec ?? 3600);
    const token = await new SignJWT({
      sub: options.sub,
      scope: options.scope,
      client_id: "test-mcp-client",
    })
      .setProtectedHeader({ alg: "RS256", kid: keyId })
      .setIssuer(oauthServer.url)
      .setAudience(options.aud)
      .setIssuedAt(nowSec - 10)
      .setExpirationTime(exp)
      .sign(privateKey);
    issuedMcpTokens.add(token);
    return token;
  }

  beforeAll(async () => {
    const pair = await generateKeyPair("RS256");
    privateKey = pair.privateKey;
    keyId = "dfs-test-key-1";
    const publicJwk = await exportJWK(pair.publicKey);
    publicJwk.kid = keyId;
    publicJwk.use = "sig";
    publicJwk.alg = "RS256";

    // 1. Local OAuth 2.1 JWKS + RFC 8693 Token Exchange server
    oauthServer = await startHttpServer(async (req, res) => {
      if (req.method === "GET" && req.url === "/.well-known/jwks.json") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ keys: [publicJwk] }));
        return;
      }
      if (req.method === "POST" && req.url === "/token") {
        const params = new URLSearchParams(await readBody(req));
        if (
          params.get("grant_type") !== "urn:ietf:params:oauth:grant-type:token-exchange" ||
          params.get("client_id") !== "dfs-mcp-server" ||
          params.get("client_secret") !== "dfs-mcp-secret"
        ) {
          res.statusCode = 401;
          res.end(JSON.stringify({ error: "invalid_client" }));
          return;
        }
        const scope = params.get("scope") ?? "datasets:read";
        const exchanged = `upstream-api-token:${scope}:${Math.random().toString(36).slice(2)}`;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            access_token: exchanged,
            token_type: "Bearer",
            expires_in: 300,
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    // 2. Local mock DataForStartups upstream API server
    apiServer = await startHttpServer(async (req, res) => {
      const authHeader = req.headers.authorization ?? "";
      const token = authHeader.replace(/^Bearer\s+/iu, "");
      upstreamTokensSeen.push(token);

      // Assert the upstream API NEVER receives an MCP-audience token!
      if (!token.startsWith("upstream-api-token:") || issuedMcpTokens.has(token)) {
        res.statusCode = 401;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }

      const userId = String(req.headers["x-dataforstartups-user-id"] ?? "");
      const parsedUrl = new URL(req.url ?? "/", apiServer.url);

      if (req.method === "GET" && parsedUrl.pathname === "/v1/datasets") {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify([
            {
              id: "mac-app-directories",
              title: "Mac app directories",
              description: "Where a Mac app founder can list the app.",
              fields: Object.keys(SAMPLE_ROWS[0]!),
              updated_at: "2026-12-21",
            },
          ]),
        );
        return;
      }

      if (req.method === "GET" && parsedUrl.pathname === "/v1/datasets/mac-app-directories") {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            dataset: "mac-app-directories",
            fields: [
              {
                name: "kind",
                type: "enum",
                values: ["software_catalog", "alternatives", "github_list", "menu_bar"],
                description: "Type of directory.",
              },
            ],
          }),
        );
        return;
      }

      if (req.method === "GET" && parsedUrl.pathname === "/v1/datasets/mac-app-directories/rows") {
        const limit = Number(parsedUrl.searchParams.get("limit") ?? "25");
        const cursor = parsedUrl.searchParams.get("cursor");
        const offset = cursor ? Number(cursor.replace(/^page:/u, "")) : 0;
        const pageRows = SAMPLE_ROWS.slice(offset, offset + limit);
        const nextOffset = offset + pageRows.length;
        const nextCursor = nextOffset < SAMPLE_ROWS.length ? `page:${nextOffset}` : null;

        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ rows: pageRows, next_cursor: nextCursor }));
        return;
      }

      if (
        req.method === "POST" &&
        parsedUrl.pathname === "/v1/datasets/mac-app-directories/exports"
      ) {
        if (userId === "user-free") {
          res.statusCode = 402;
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify({
              error: "payment_required",
              checkout_url: "https://checkout.dodopayments.com/session/upgrade-123",
              debug_internal_sql: "SELECT * FROM private_subscriptions",
            }),
          );
          return;
        }
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            url: "https://downloads.dataforstartups.io/exports/mac-app-directories.csv",
            expires_at: "2026-12-21T13:00:00Z",
          }),
        );
        return;
      }

      res.statusCode = 404;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: "not_found" }));
    });

    // 3. Local mock PostHog server
    posthogServer = await startHttpServer(async (req, res) => {
      if (posthogShouldFail) {
        res.statusCode = 500;
        res.end("PostHog down");
        return;
      }
      const raw = await readBody(req);
      posthogEvents.push(JSON.parse(raw) as Record<string, unknown>);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ status: 1 }));
    });

    // Pick a free port for the MCP server so mcpResource matches the actual listener URL.
    const probe = createHttpServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    mcpOrigin = `http://127.0.0.1:${port}`;
    const config: McpConfig = {
      mcpResource: `${mcpOrigin}/mcp`,
      oauthIssuer: oauthServer.url,
      oauthJwksUri: `${oauthServer.url}/.well-known/jwks.json`,
      oauthTokenEndpoint: `${oauthServer.url}/token`,
      oauthAuthorizationEndpoint: `${oauthServer.url}/authorize`,
      oauthRegistrationEndpoint: `${oauthServer.url}/register`,
      oauthReadScope: "datasets:read",
      oauthExportScope: "datasets:export",
      apiBaseUrl: apiServer.url,
      upstreamApiAudience: apiServer.url,
      oauthClientId: "dfs-mcp-server",
      oauthClientSecret: "dfs-mcp-secret",
      upstreamApiToken: undefined,
      posthogApiKey: "phc_e2e_test",
      posthogHost: posthogServer.url,
      pricingUrl: "https://dataforstartups.io/pricing",
    };

    const { server } = createServer({
      config,
      analytics: createPostHogAnalytics({
        apiKey: config.posthogApiKey,
        host: config.posthogHost,
        serverVersion: "0.1.0",
      }),
    });

    await server.listen(port);
    mcpServerClose = async () => {
      await server.close();
    };
  });

  afterAll(async () => {
    await mcpServerClose?.();
    await Promise.all([oauthServer?.close(), apiServer?.close(), posthogServer?.close()]);
  });

  it("1. Discovery: serves RFC 9728 metadata and challenges unauthenticated requests with 401", async () => {
    const metadataRes = await fetch(`${mcpOrigin}/.well-known/oauth-protected-resource/mcp`);
    expect(metadataRes.status).toBe(200);
    const metadata = (await metadataRes.json()) as {
      resource: string;
      authorization_servers: string[];
      scopes_supported: string[];
    };
    expect(metadata.resource).toBe(`${mcpOrigin}/mcp`);
    expect(metadata.authorization_servers).toContain(oauthServer.url);
    expect(metadata.scopes_supported).toEqual(["datasets:read", "datasets:export"]);

    const unauthRes = await fetch(`${mcpOrigin}/mcp`, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get("www-authenticate")).toContain("resource_metadata=");
  });

  it("2. Audience & token expiry: rejects wrong-audience and expired JWTs with 401", async () => {
    const wrongAudToken = await mintMcpToken({
      sub: "user-paid",
      aud: "https://wrong-audience.example.com/mcp",
      scope: "datasets:read datasets:export",
    });

    const wrongAudRes = await fetch(`${mcpOrigin}/mcp`, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        authorization: `Bearer ${wrongAudToken}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    expect(wrongAudRes.status).toBe(401);

    const expiredToken = await mintMcpToken({
      sub: "user-paid",
      aud: `${mcpOrigin}/mcp`,
      scope: "datasets:read datasets:export",
      expiresInSec: -60,
    });

    const expiredRes = await fetch(`${mcpOrigin}/mcp`, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        authorization: `Bearer ${expiredToken}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
    });
    expect(expiredRes.status).toBe(401);
  });

  it("3. Sign-in, token exchange, paginated queries, scope checks, and PostHog allowlist via real MCP client", async () => {
    const readOnlyToken = await mintMcpToken({
      sub: "user-paid",
      aud: `${mcpOrigin}/mcp`,
      scope: "datasets:read",
    });

    const client = new MCPClient({
      mcpServers: {
        dataforstartups: {
          url: `${mcpOrigin}/mcp`,
          headers: {
            Authorization: `Bearer ${readOnlyToken}`,
          },
        },
      },
    });

    try {
      const session = await client.createSession("dataforstartups");
      const tools = await session.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([
        "describe_dataset",
        "export_dataset",
        "list_datasets",
        "query_directories",
      ]);

      // list_datasets succeeds and uses exchanged upstream token
      const listResult = await session.callTool("list_datasets", {});
      expect(listResult.isError).not.toBe(true);
      const listed = listResult.structuredContent as { datasets: Array<{ id: string }> };
      expect(listed.datasets[0]?.id).toBe("mac-app-directories");

      // Paginated query: page 1 (2 rows) -> page 2 (1 row, next_cursor: null)
      const page1 = await session.callTool("query_directories", {
        dataset: "mac-app-directories",
        limit: 2,
      });
      expect(page1.isError).not.toBe(true);
      const page1Data = page1.structuredContent as {
        rows: Array<{ id: string }>;
        next_cursor: string | null;
        count: number;
        has_more: boolean;
      };
      expect(page1Data.count).toBe(2);
      expect(page1Data.has_more).toBe(true);
      expect(page1Data.next_cursor).toBe("page:2");
      expect(page1Data.rows.map((r) => r.id)).toEqual(["awesome-mac", "macmenubar"]);

      const page2 = await session.callTool("query_directories", {
        dataset: "mac-app-directories",
        limit: 2,
        cursor: page1Data.next_cursor,
      });
      expect(page2.isError).not.toBe(true);
      const page2Data = page2.structuredContent as {
        rows: Array<{ id: string }>;
        next_cursor: string | null;
        count: number;
        has_more: boolean;
      };
      expect(page2Data.count).toBe(1);
      expect(page2Data.has_more).toBe(false);
      expect(page2Data.next_cursor).toBeNull();
      expect(page2Data.rows.map((r) => r.id)).toEqual(["macupdate"]);

      // Invalid dataset-specific kind rejected as invalid_filter
      const badFilter = await session.callTool("query_directories", {
        dataset: "mac-app-directories",
        filters: { kind: "plugin_marketplace" },
      });
      expect(badFilter.isError).toBe(true);
      const badFilterText = (badFilter.content[0] as { text: string }).text;
      expect(JSON.parse(badFilterText).error).toBe("invalid_filter");

      // Missing datasets:export scope is rejected with an OAuth step-up 403 challenge
      // before reaching the tool handler or upstream API.
      const callsBeforeScopeDenial = upstreamTokensSeen.length;
      await expect(
        session.callTool("export_dataset", {
          dataset: "mac-app-directories",
          format: "csv",
        }),
      ).rejects.toThrow(/insufficient scope/iu);
      expect(upstreamTokensSeen.length).toBe(callsBeforeScopeDenial);

      // Every token seen by the upstream API was an exchanged API token, never the MCP token
      expect(upstreamTokensSeen.length).toBeGreaterThan(0);
      for (const seen of upstreamTokensSeen) {
        expect(seen.startsWith("upstream-api-token:")).toBe(true);
        expect(issuedMcpTokens.has(seen)).toBe(false);
      }
    } finally {
      await client.closeAllSessions();
    }
  });

  it("4. Denied export (Free plan) returns actionable payment_required and PostHog failure does not block tools", async () => {
    const freeToken = await mintMcpToken({
      sub: "user-free",
      aud: `${mcpOrigin}/mcp`,
      scope: "datasets:read datasets:export",
    });

    const client = new MCPClient({
      mcpServers: {
        dataforstartups: {
          url: `${mcpOrigin}/mcp`,
          headers: {
            Authorization: `Bearer ${freeToken}`,
          },
        },
      },
    });

    try {
      const session = await client.createSession("dataforstartups");

      const denied = await session.callTool("export_dataset", {
        dataset: "mac-app-directories",
        format: "csv",
      });
      expect(denied.isError).toBe(true);
      const payload = JSON.parse((denied.content[0] as { text: string }).text) as {
        error: string;
        message: string;
        checkout_url?: string;
      };
      expect(payload.error).toBe("payment_required");
      expect(payload.checkout_url).toBe("https://checkout.dodopayments.com/session/upgrade-123");
      expect(payload.message).not.toContain("private_subscriptions");

      // Wait for the fire-and-forget PostHog event for the denied export to land
      // before simulating a PostHog outage.
      await new Promise((resolve) => setTimeout(resolve, 100));

      const deniedEvent = posthogEvents.find((evt) => {
        const props = evt.properties as Record<string, unknown>;
        return props.tool_name === "export_dataset" && props.error_code === "payment_required";
      });
      expect(deniedEvent).toBeDefined();

      // Simulate PostHog outage: tool calls must still succeed without delay/failure.
      posthogShouldFail = true;
      const resilient = await session.callTool("describe_dataset", {
        dataset: "mac-app-directories",
      });
      expect(resilient.isError).not.toBe(true);
      posthogShouldFail = false;

      expect(posthogEvents.length).toBeGreaterThan(0);

      for (const evt of posthogEvents) {
        const serialized = JSON.stringify(evt);
        expect(evt.event).toBe("mcp_tool_call");
        expect(serialized).not.toContain(freeToken);
        expect(serialized).not.toContain("awesome-mac");
        expect(serialized).not.toContain("plugin_marketplace");
        expect(serialized).not.toContain("user-free");
        const props = evt.properties as Record<string, unknown>;
        const allowedKeys = new Set([
          "tool_name",
          "elapsed_ms",
          "outcome",
          "server_version",
          "error_code",
        ]);
        for (const key of Object.keys(props)) {
          expect(allowedKeys.has(key)).toBe(true);
        }
      }
    } finally {
      await client.closeAllSessions();
    }
  });

  it("5. Export-only token can call export_dataset but is denied read tools", async () => {
    const exportOnlyToken = await mintMcpToken({
      sub: "user-paid",
      aud: `${mcpOrigin}/mcp`,
      scope: "datasets:export",
    });

    const client = new MCPClient({
      mcpServers: {
        dataforstartups: {
          url: `${mcpOrigin}/mcp`,
          headers: {
            Authorization: `Bearer ${exportOnlyToken}`,
          },
        },
      },
    });

    try {
      const session = await client.createSession("dataforstartups");

      const exported = await session.callTool("export_dataset", {
        dataset: "mac-app-directories",
        format: "csv",
      });
      expect(exported.isError).not.toBe(true);
      const exportData = exported.structuredContent as { url: string; expires_at: string };
      expect(exportData.url).toBe(
        "https://downloads.dataforstartups.io/exports/mac-app-directories.csv",
      );

      await expect(session.callTool("list_datasets", {})).rejects.toThrow(/insufficient scope/iu);
    } finally {
      await client.closeAllSessions();
    }
  });
});
