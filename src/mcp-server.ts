import { MCPServer } from "mcp-use";
import type { OAuthTokenVerifier } from "mcp-use/oauth";

import packageJson from "../package.json" with { type: "json" };
import { createPostHogAnalytics, type AnalyticsRecorder } from "./analytics.js";
import { loadConfig, type McpConfig } from "./config.js";
import { McpToolError, extractToolErrorCode, formatToolError, toSafeToolError } from "./errors.js";
import {
  createDataForStartupsOAuthProvider,
  hasRequiredScope,
  type DataForStartupsUser,
} from "./oauth.js";
import { HttpDataForStartupsClient, type DataForStartupsClient } from "./sdk-client.js";
import { registerDatasetTools } from "./tools/datasets.js";
import {
  createUpstreamCredentialProvider,
  type UpstreamCredentialProvider,
} from "./upstream-auth.js";

export interface CreateServerOptions {
  readonly config?: McpConfig;
  readonly client?: DataForStartupsClient;
  readonly credentialProvider?: UpstreamCredentialProvider;
  readonly analytics?: AnalyticsRecorder;
  readonly tokenVerifier?: OAuthTokenVerifier;
  readonly fetchImpl?: typeof fetch;
}

const SERVER_DESCRIPTION =
  "Query and export curated DataForStartups growth datasets (Mac app, design, MCP server, and startup directories) over Streamable HTTP with OAuth.";

const SERVER_INSTRUCTIONS = [
  "Use list_datasets to discover available datasets and describe_dataset to inspect field types and valid enum values before building filters.",
  "Use query_directories for filtered, sorted, paginated directory searches (default 25 rows, max 100 per page; pass next_cursor as cursor for subsequent pages).",
  "Use export_dataset when the user wants a full or filtered CSV/JSON download link (paid plans only; on payment_required, show checkout_url to the user).",
  "Never invent rows, prices, or link types. Cite last_verified dates and prefer status: live unless the user asks otherwise.",
].join(" ");

function readUserIdFromAuth(
  auth: { extra?: Record<string, unknown>; clientId?: string } | undefined,
): string | undefined {
  if (!auth) {
    return undefined;
  }
  const extra = auth.extra;
  if (extra && typeof extra.user === "object" && extra.user !== null) {
    const id = (extra.user as { id?: unknown }).id;
    if (typeof id === "string" && id.length > 0) {
      return id;
    }
  }
  if (extra && typeof extra.payload === "object" && extra.payload !== null) {
    const sub = (extra.payload as { sub?: unknown }).sub;
    if (typeof sub === "string" && sub.length > 0) {
      return sub;
    }
  }
  return auth.clientId || undefined;
}

export function createServer(options: CreateServerOptions = {}) {
  const config = options.config ?? loadConfig();
  const client =
    options.client ??
    new HttpDataForStartupsClient({
      baseUrl: config.apiBaseUrl,
      pricingUrl: config.pricingUrl,
      fetchImpl: options.fetchImpl,
    });
  const credentialProvider =
    options.credentialProvider ?? createUpstreamCredentialProvider(config, options.fetchImpl);
  const analytics =
    options.analytics ??
    createPostHogAnalytics({
      apiKey: config.posthogApiKey,
      host: config.posthogHost,
      serverVersion: packageJson.version,
      fetchImpl: options.fetchImpl,
    });

  const requiredScopeByTool: Record<string, string> = {
    list_datasets: config.oauthReadScope,
    describe_dataset: config.oauthReadScope,
    query_directories: config.oauthReadScope,
    export_dataset: config.oauthExportScope,
  };

  const server = new MCPServer<DataForStartupsUser>({
    name: "dataforstartups",
    title: "DataForStartups",
    version: packageJson.version,
    description: SERVER_DESCRIPTION,
    instructions: SERVER_INSTRUCTIONS,
    websiteUrl: "https://dataforstartups.io",
    oauth: createDataForStartupsOAuthProvider(config, {
      tokenVerifier: options.tokenVerifier,
    }),
  });

  server.get("/health", (c) =>
    c.json({
      status: "ok",
      service: "dataforstartups-mcp",
      version: packageJson.version,
    }),
  );

  // Outermost tools/call middleware: record allowlisted telemetry to PostHog.
  // Excludes tokens, prompts, raw arguments, and result rows.
  server.use("mcp:tools/call", async (ctx, next) => {
    const startedAt = performance.now();
    const toolName = ctx.params.name;
    const userId = readUserIdFromAuth(ctx.auth);

    try {
      const result = await next();
      const errorCode = extractToolErrorCode(result);
      analytics.recordToolCall({
        toolName,
        elapsedMs: performance.now() - startedAt,
        outcome: errorCode ? "tool_error" : "success",
        ...(errorCode ? { errorCode } : {}),
        userId,
      });
      return result;
    } catch (error) {
      analytics.recordToolCall({
        toolName,
        elapsedMs: performance.now() - startedAt,
        outcome: "exception",
        userId,
      });
      throw error;
    }
  });

  // Scope validation and safe error translation before dispatching to tools.
  server.use("mcp:tools/call", async (ctx, next) => {
    const requiredScope = requiredScopeByTool[ctx.params.name];
    if (requiredScope && !hasRequiredScope(ctx.auth?.scopes, requiredScope)) {
      return formatToolError(
        new McpToolError({
          code: "unauthorized",
          message: `This tool requires the "${requiredScope}" OAuth scope. Re-authenticate in your MCP client and retry.`,
        }),
      );
    }

    try {
      return await next();
    } catch (error) {
      return formatToolError(toSafeToolError(error));
    }
  });

  const tools = registerDatasetTools(server, {
    config,
    client,
    credentialProvider,
  });

  return { server, tools, config };
}

const defaultInstance = createServer();

export const server = defaultInstance.server;
export const { listDatasets, describeDataset, queryDirectories, exportDataset } =
  defaultInstance.tools;
export default server;
