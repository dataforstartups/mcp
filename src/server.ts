import { MCPServer } from "mcp-use";

import packageJson from "../package.json" with { type: "json" };
import { createAnalytics } from "./analytics.js";
import type { ApiOptions } from "./api.js";
import { createAuth, type User } from "./auth.js";
import type { Config } from "./config.js";
import { registerTools } from "./tools.js";

const INSTRUCTIONS = [
  "Use list_datasets to see what there is and describe_dataset for the fields and valid enum values before you filter.",
  "Every row sent counts towards the monthly limit of the plan, a repeated one too. Filter first, set a limit that fits the question, and keep rows you already have.",
  "On payment_required, show the checkout_url. On row_limit_reached, say when resets_at is and show the checkout_url if there is one. On rate_limited, wait a minute. Never retry in a loop.",
  "Never invent rows, prices, or link types. Cite last_verified and prefer status live unless the user asks otherwise.",
].join(" ");

export interface ServerOptions {
  readonly config: Config;
  readonly fetchApi: ApiOptions["fetch"];
  readonly waitUntil: (work: Promise<unknown>) => void;
  readonly sendAnalytics?: typeof fetch;
}

export function createServer({ config, fetchApi, waitUntil, sendAnalytics }: ServerOptions) {
  const api: ApiOptions = { url: config.apiUrl, fetch: fetchApi };
  const record = createAnalytics(config, packageJson.version, waitUntil, sendAnalytics);

  const server = new MCPServer<User>({
    name: "dataforstartups",
    title: "DataForStartups",
    version: packageJson.version,
    description: "Growth datasets for founders, for your agent.",
    instructions: INSTRUCTIONS,
    websiteUrl: "https://dataforstartups.io",
    oauth: createAuth(config, api),
    logging: { enabled: false },
    skills: false,
  });

  server.use("mcp:tools/call", async (ctx, next) => {
    const startedAt = performance.now();
    let outcome: "success" | "tool_error" | "exception" = "exception";
    try {
      const result = await next();
      outcome =
        result && typeof result === "object" && "isError" in result && result.isError
          ? "tool_error"
          : "success";
      return result;
    } finally {
      record({
        tool: ctx.params.name,
        elapsedMs: performance.now() - startedAt,
        outcome,
        userId: ctx.auth?.clientId,
      });
    }
  });

  // Where the server used to describe itself. Agents that remember it still ask there.
  server.get("/.well-known/oauth-protected-resource", (c) =>
    c.redirect("/.well-known/oauth-protected-resource/mcp", 308),
  );

  registerTools(server, api);
  return server;
}
