import type { MCPServer } from "mcp-use";

import type { McpConfig } from "../config.js";
import { McpToolError, formatToolError } from "../errors.js";
import type { DataForStartupsUser } from "../oauth.js";
import {
  DEFAULT_QUERY_LIMIT,
  MAX_QUERY_LIMIT,
  describeDatasetInputSchema,
  describeDatasetOutputSchema,
  exportDatasetInputSchema,
  exportDatasetOutputSchema,
  listDatasetsInputSchema,
  listDatasetsOutputSchema,
  queryDirectoriesInputSchema,
  queryDirectoriesOutputSchema,
  validateDatasetSpecificFilters,
  type DatasetDescription,
  type DatasetSummary,
  type DirectoryRow,
} from "../schema.js";
import type { DataForStartupsClient } from "../sdk-client.js";
import type { UpstreamCredentialProvider } from "../upstream-auth.js";

export interface DatasetToolDependencies {
  readonly config: McpConfig;
  readonly client: DataForStartupsClient;
  readonly credentialProvider: UpstreamCredentialProvider;
}

const READ_ONLY_ANNOTATIONS = {
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
  readOnlyHint: true,
} as const;

function formatDatasetsText(datasets: readonly DatasetSummary[]): string {
  if (datasets.length === 0) {
    return "No datasets are currently available for your account.";
  }
  return [
    `${datasets.length} dataset${datasets.length === 1 ? "" : "s"} available:`,
    "",
    ...datasets.map(
      (dataset) =>
        `- ${dataset.id} (${dataset.title}): ${dataset.description} [updated ${dataset.updated_at}]`,
    ),
  ].join("\n");
}

function formatDescriptionText(description: DatasetDescription): string {
  return [
    `Schema for ${description.dataset} (${description.fields.length} fields):`,
    "",
    ...description.fields.map((field) => {
      const enumValues =
        field.values && field.values.length > 0 ? ` [${field.values.join(", ")}]` : "";
      return `- ${field.name} (${field.type}${enumValues}): ${field.description}`;
    }),
  ].join("\n");
}

function formatRowsText(
  dataset: string,
  rows: readonly DirectoryRow[],
  nextCursor: string | null,
): string {
  if (rows.length === 0) {
    return `No rows matched in ${dataset}.`;
  }
  const lines = rows.map((row) => {
    const costLabel = row.price_usd !== null ? `${row.cost} ($${row.price_usd})` : row.cost;
    const submitPart = row.submit_url ? ` | submit: ${row.submit_url}` : "";
    const reqPart = row.requirements ? ` | requirements: ${row.requirements}` : "";
    return `- ${row.name} [${row.kind}, ${row.status}, ${costLabel}, rel=${row.link_rel}, via=${row.submit_via}, verified ${row.last_verified}] — ${row.url}${submitPart}${reqPart}`;
  });
  const footer = nextCursor
    ? `More rows available. Pass cursor="${nextCursor}" to fetch the next page.`
    : "End of results (next_cursor is null).";

  return [
    `Returned ${rows.length} row${rows.length === 1 ? "" : "s"} from ${dataset}:`,
    "",
    ...lines,
    "",
    footer,
  ].join("\n");
}

export function registerDatasetTools(
  server: MCPServer<DataForStartupsUser>,
  deps: DatasetToolDependencies,
) {
  const { config, client, credentialProvider } = deps;

  const listDatasets = server.tool(
    {
      name: "list_datasets",
      title: "List datasets",
      description:
        "List every DataForStartups dataset available to your account, including dataset ids, titles, descriptions, field names, and last update dates.",
      inputSchema: listDatasetsInputSchema,
      outputSchema: listDatasetsOutputSchema,
      annotations: { ...READ_ONLY_ANNOTATIONS, title: "List datasets" },
      securitySchemes: [{ type: "oauth2", scopes: [config.oauthReadScope] }],
    },
    async (_input, ctx) => {
      const credential = await credentialProvider.getCredential({
        subjectToken: ctx.auth.accessToken,
        subjectExpiresAt: ctx.auth.expiresAt,
        userId: ctx.auth.user.id,
        scopes: [config.oauthReadScope],
        signal: ctx.signal,
      });

      const datasets = await client.listDatasets({
        accessToken: credential.accessToken,
        userId: ctx.auth.user.id,
        signal: ctx.signal,
      });

      return {
        content: [{ type: "text" as const, text: formatDatasetsText(datasets) }],
        structuredContent: { datasets },
      };
    },
  );

  const describeDataset = server.tool(
    {
      name: "describe_dataset",
      title: "Describe dataset",
      description:
        "Return the field definitions of one dataset, including each field's type, allowed enum values (such as dataset-specific kind values), and description.",
      inputSchema: describeDatasetInputSchema,
      outputSchema: describeDatasetOutputSchema,
      annotations: { ...READ_ONLY_ANNOTATIONS, title: "Describe dataset" },
      securitySchemes: [{ type: "oauth2", scopes: [config.oauthReadScope] }],
    },
    async ({ dataset }, ctx) => {
      const credential = await credentialProvider.getCredential({
        subjectToken: ctx.auth.accessToken,
        subjectExpiresAt: ctx.auth.expiresAt,
        userId: ctx.auth.user.id,
        scopes: [config.oauthReadScope],
        signal: ctx.signal,
      });

      const description = await client.describeDataset(dataset, {
        accessToken: credential.accessToken,
        userId: ctx.auth.user.id,
        signal: ctx.signal,
      });

      return {
        content: [{ type: "text" as const, text: formatDescriptionText(description) }],
        structuredContent: description,
      };
    },
  );

  const queryDirectories = server.tool(
    {
      name: "query_directories",
      title: "Query directories",
      description:
        "Query rows from a DataForStartups directory dataset with optional filters, sorting (name or last_verified), bounded page size (default 25, max 100), and cursor pagination.",
      inputSchema: queryDirectoriesInputSchema,
      outputSchema: queryDirectoriesOutputSchema,
      annotations: { ...READ_ONLY_ANNOTATIONS, title: "Query directories" },
      securitySchemes: [{ type: "oauth2", scopes: [config.oauthReadScope] }],
    },
    async ({ dataset, filters, sort, limit, cursor }, ctx) => {
      const filterError = validateDatasetSpecificFilters(dataset, filters);
      if (filterError) {
        return formatToolError(
          new McpToolError({
            code: "invalid_filter",
            message: filterError,
          }),
        );
      }

      const boundedLimit = Math.min(Math.max(limit ?? DEFAULT_QUERY_LIMIT, 1), MAX_QUERY_LIMIT);

      const credential = await credentialProvider.getCredential({
        subjectToken: ctx.auth.accessToken,
        subjectExpiresAt: ctx.auth.expiresAt,
        userId: ctx.auth.user.id,
        scopes: [config.oauthReadScope],
        signal: ctx.signal,
      });

      const page = await client.queryDirectories(
        { dataset, filters, sort, limit: boundedLimit, cursor },
        {
          accessToken: credential.accessToken,
          userId: ctx.auth.user.id,
          signal: ctx.signal,
        },
      );

      const structured = {
        rows: page.rows,
        next_cursor: page.next_cursor,
        count: page.rows.length,
        has_more: page.next_cursor !== null,
      };

      return {
        content: [
          {
            type: "text" as const,
            text: formatRowsText(dataset, page.rows, page.next_cursor),
          },
        ],
        structuredContent: structured,
      };
    },
  );

  const exportDataset = server.tool(
    {
      name: "export_dataset",
      title: "Export dataset",
      description:
        "Create a time-limited CSV or JSON download link for a dataset (or filtered subset). Requires a paid DataForStartups plan; Free accounts receive payment_required with a checkout_url.",
      inputSchema: exportDatasetInputSchema,
      outputSchema: exportDatasetOutputSchema,
      annotations: {
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
        readOnlyHint: true,
        title: "Export dataset",
      },
      securitySchemes: [{ type: "oauth2", scopes: [config.oauthExportScope] }],
    },
    async ({ dataset, format, filters }, ctx) => {
      const filterError = validateDatasetSpecificFilters(dataset, filters);
      if (filterError) {
        return formatToolError(
          new McpToolError({
            code: "invalid_filter",
            message: filterError,
          }),
        );
      }

      const credential = await credentialProvider.getCredential({
        subjectToken: ctx.auth.accessToken,
        subjectExpiresAt: ctx.auth.expiresAt,
        userId: ctx.auth.user.id,
        scopes: [config.oauthExportScope],
        signal: ctx.signal,
      });

      const exported = await client.exportDataset(
        { dataset, format, filters },
        {
          accessToken: credential.accessToken,
          userId: ctx.auth.user.id,
          signal: ctx.signal,
        },
      );

      return {
        content: [
          {
            type: "text" as const,
            text: `Export ready (${format.toUpperCase()} for ${dataset}): ${exported.url}\nExpires at: ${exported.expires_at}`,
          },
        ],
        structuredContent: exported,
      };
    },
  );

  return {
    listDatasets,
    describeDataset,
    queryDirectories,
    exportDataset,
  };
}
