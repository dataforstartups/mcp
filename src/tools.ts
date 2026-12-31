import type { MCPServer } from "mcp-use";
import { z } from "zod";

import contract from "../openapi/openapi.json" with { type: "json" };
import { ApiError, callApi, type ApiOptions } from "./api.js";
import { EXPORT_SCOPE, READ_SCOPE, type User } from "./auth.js";

const DATASETS = contract.components.schemas.DatasetSummary.properties.id.enum;
const DIRECTORIES = DATASETS.filter((id) => id.endsWith("-directories"));

// The names are only a hint. The API decides, so a new dataset works before this server knows it.
const dataset = z
  .string()
  .min(1)
  .describe(`Dataset id from list_datasets, such as ${DATASETS.join(", ")}.`);

const filters = z
  .record(z.string(), z.unknown())
  .optional()
  .describe(
    "Which rows. All filters have to match. Call describe_dataset to see valid keys and enum values.",
  );

const page = {
  limit: z.number().int().min(1).max(100).default(25).describe("Rows per page."),
  cursor: z.string().optional().describe("The next_cursor from the previous page."),
};

const readOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
};

interface CallContext {
  readonly auth: { readonly accessToken: string; readonly scopes: readonly string[] };
  readonly signal: AbortSignal;
}

function answer(payload: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

function refusal(failure: object) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: JSON.stringify(failure) }],
    structuredContent: { ...failure },
  };
}

export function registerTools(server: MCPServer<User>, api: ApiOptions) {
  /** Runs a call and hands the reason to the agent when the API says no. */
  async function call(
    { auth, signal }: CallContext,
    scope: string,
    path: string,
    body?: Record<string, unknown>,
  ) {
    if (!auth.scopes.includes(scope)) {
      return refusal({
        error: "insufficient_scope",
        message: `This token does not grant the ${scope} scope. Connect again and allow it.`,
      });
    }
    try {
      return answer(await callApi(api, auth.accessToken, path, { body, signal }));
    } catch (error) {
      if (error instanceof ApiError) {
        return refusal(error.failure);
      }
      throw error;
    }
  }

  server.tool(
    {
      name: "list_datasets",
      title: "List datasets",
      description:
        "List every DataForStartups dataset available to your account with id, title, description, access (free or paid), fields, and updated_at.",
      inputSchema: z.object({}),
      annotations: { ...readOnly, idempotentHint: true },
    },
    async (_input, ctx) => call(ctx, READ_SCOPE, "/v1/datasets"),
  );

  server.tool(
    {
      name: "describe_dataset",
      title: "Describe a dataset",
      description:
        "Return the fields of one dataset with types, enum values, and descriptions. Call it before you filter.",
      inputSchema: z.object({ dataset }),
      annotations: { ...readOnly, idempotentHint: true },
    },
    async (input, ctx) =>
      call(ctx, READ_SCOPE, `/v1/datasets/${encodeURIComponent(input.dataset)}`),
  );

  server.tool(
    {
      name: "query_dataset",
      title: "Query a dataset",
      description:
        "Return rows from any DataForStartups dataset, filtered, sorted, and paged. Every row counts towards the monthly limit of the plan, a repeated one too, so filter first and ask only for the rows you need. On the Free plan, founder-posts and ugc-posts give 25 rows each.",
      inputSchema: z.object({
        dataset,
        filters,
        sort: z
          .string()
          .optional()
          .describe(
            "What comes first. Directories: name, last_verified, domain_rating, monthly_visits. x-launches: likes, views, posted_on, bookmarks, vs_usual. startup-credits and oss-perks: value_usd, provider, last_verified. ambassador-programs: company, last_verified. angel-investors: name, check_max_usd. founder-posts: vs_usual, likes, views, posted_on. ugc-posts: views, likes, posted_on, saves, shares.",
          ),
        ...page,
      }),
      annotations: readOnly,
    },
    async ({ dataset: id, ...query }, ctx) =>
      call(ctx, READ_SCOPE, `/v1/datasets/${encodeURIComponent(id)}/query`, query),
  );

  server.tool(
    {
      name: "query_directories",
      title: "Query directories",
      description: `Return rows from a directory dataset (${DIRECTORIES.join(", ")}), filtered, sorted, and paged. Every row counts towards the monthly limit of the plan.`,
      inputSchema: z.object({
        dataset: z.enum(DIRECTORIES).describe("Directory dataset id."),
        filters: filters.describe(
          "Directory filters: kind, cost, link_rel, submit_via, requires_backlink, status, category, min_domain_rating, min_monthly_visits, verified_after.",
        ),
        sort: z
          .enum(["name", "last_verified", "domain_rating", "monthly_visits"])
          .optional()
          .describe("Sort order of the rows."),
        ...page,
      }),
      annotations: readOnly,
    },
    async ({ dataset: id, ...query }, ctx) =>
      call(ctx, READ_SCOPE, `/v1/datasets/${encodeURIComponent(id)}/query`, query),
  );

  server.tool(
    {
      name: "export_dataset",
      title: "Export a dataset",
      description:
        "Return a download link for a dataset (or filtered subset) as CSV or JSON. It works for 15 minutes and 3 downloads. Needs a paid plan, and every row counts towards its monthly limit.",
      inputSchema: z.object({
        dataset,
        format: z.enum(["csv", "json"]).describe("Export file format."),
        filters,
      }),
      annotations: { ...readOnly, idempotentHint: false },
    },
    async ({ dataset: id, ...file }, ctx) =>
      call(ctx, EXPORT_SCOPE, `/v1/datasets/${encodeURIComponent(id)}/export`, file),
  );
}
