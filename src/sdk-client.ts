import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";

import { McpToolError, sanitizeCheckoutUrl } from "./errors.js";
import {
  DEFAULT_QUERY_LIMIT,
  MAX_QUERY_LIMIT,
  datasetDescriptionSchema,
  datasetSummarySchema,
  directoryRowSchema,
  exportDatasetOutputSchema,
  type DatasetDescription,
  type DatasetSummary,
  type DirectoryFilters,
  type DirectoryRow,
  type ExportDatasetInput,
  type ExportDatasetOutput,
  type QueryDirectoriesInput,
} from "./schema.js";

export interface SdkRequestAuth {
  readonly accessToken: string;
  readonly userId: string;
  readonly signal?: AbortSignal;
}

export interface QueryDirectoriesSdkResult {
  readonly rows: DirectoryRow[];
  readonly next_cursor: string | null;
}

/**
 * Adapter boundary for `@dataforstartups/sdk`.
 *
 * Keeps MCP tool handlers decoupled from the transport layer so the generated
 * TypeScript SDK can be plugged in directly once published.
 */
export interface DataForStartupsClient {
  listDatasets(auth: SdkRequestAuth): Promise<DatasetSummary[]>;
  describeDataset(dataset: string, auth: SdkRequestAuth): Promise<DatasetDescription>;
  queryDirectories(
    params: QueryDirectoriesInput,
    auth: SdkRequestAuth,
  ): Promise<QueryDirectoriesSdkResult>;
  exportDataset(params: ExportDatasetInput, auth: SdkRequestAuth): Promise<ExportDatasetOutput>;
}

const listDatasetsApiSchema = z.union([
  z.array(datasetSummarySchema),
  z.object({ datasets: z.array(datasetSummarySchema) }).transform((value) => value.datasets),
]);

const queryDirectoriesApiSchema = z.object({
  rows: z.array(directoryRowSchema),
  next_cursor: z.string().nullable().optional().default(null),
});

interface UpstreamErrorBody {
  error?: unknown;
  code?: unknown;
  message?: unknown;
  checkout_url?: unknown;
}

const MAX_RETRY_AFTER_SECONDS = 5;

function parseRetryAfterSeconds(headerValue: string | null): number | undefined {
  if (!headerValue) {
    return undefined;
  }
  const asNumber = Number(headerValue.trim());
  if (Number.isFinite(asNumber) && asNumber >= 0) {
    return Math.ceil(asNumber);
  }
  const asDate = Date.parse(headerValue);
  if (!Number.isNaN(asDate)) {
    const delta = Math.ceil((asDate - Date.now()) / 1000);
    return Math.max(0, delta);
  }
  return undefined;
}

async function readJsonSafe(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}

function appendFilterParams(search: URLSearchParams, filters: DirectoryFilters | undefined): void {
  if (!filters) {
    return;
  }
  if (filters.kind !== undefined) {
    search.set("kind", filters.kind);
  }
  if (filters.cost !== undefined) {
    search.set("cost", filters.cost);
  }
  if (filters.link_rel !== undefined) {
    search.set("link_rel", filters.link_rel);
  }
  if (filters.submit_via !== undefined) {
    search.set("submit_via", filters.submit_via);
  }
  if (filters.requires_backlink !== undefined) {
    search.set("requires_backlink", String(filters.requires_backlink));
  }
  if (filters.status !== undefined) {
    search.set("status", filters.status);
  }
  if (filters.verified_after !== undefined) {
    search.set("verified_after", filters.verified_after);
  }
}

function translateUpstreamError(
  status: number,
  body: unknown,
  retryAfterHeader: string | null,
  pricingUrl: string,
): McpToolError {
  const record = (body && typeof body === "object" ? body : {}) as UpstreamErrorBody;
  const code =
    typeof record.error === "string"
      ? record.error
      : typeof record.code === "string"
        ? record.code
        : undefined;

  if (status === 401 || code === "unauthorized") {
    return new McpToolError({
      code: "unauthorized",
      message:
        "Authentication failed or your token has expired. Re-authenticate in your MCP client and retry.",
    });
  }

  if (status === 402 || status === 403 || code === "payment_required") {
    const checkoutUrl = sanitizeCheckoutUrl(record.checkout_url);
    const checkoutHint = checkoutUrl
      ? ` Open ${checkoutUrl} to choose a paid plan, then retry.`
      : ` Upgrade at ${pricingUrl} and retry.`;
    return new McpToolError({
      code: "payment_required",
      message: `This request requires a paid DataForStartups plan (Free accounts are limited to 25 rows per dataset and cannot export).${checkoutHint}`,
      checkoutUrl,
    });
  }

  if (status === 404 || code === "not_found") {
    return new McpToolError({
      code: "not_found",
      message: "Unknown dataset id. Call list_datasets to inspect available dataset ids and retry.",
    });
  }

  if (status === 400 || status === 422 || code === "invalid_filter") {
    return new McpToolError({
      code: "invalid_filter",
      message:
        "One or more filter keys or values are not valid for this dataset. Call describe_dataset to inspect valid fields and enum values.",
    });
  }

  if (status === 429) {
    const retryAfterSeconds = parseRetryAfterSeconds(retryAfterHeader);
    return new McpToolError({
      code: "rate_limited",
      message:
        retryAfterSeconds !== undefined
          ? `Rate limit reached. Retry after ${retryAfterSeconds} seconds.`
          : "Rate limit reached. Try again shortly.",
      retryAfterSeconds,
    });
  }

  return new McpToolError({
    code: "unavailable",
    message: "The DataForStartups API is temporarily unavailable. Try again shortly.",
  });
}

export interface HttpDataForStartupsClientOptions {
  readonly baseUrl: string;
  readonly pricingUrl: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

export class HttpDataForStartupsClient implements DataForStartupsClient {
  readonly #baseUrl: string;
  readonly #pricingUrl: string;
  readonly #fetchImpl: typeof fetch;
  readonly #timeoutMs: number;

  constructor(options: HttpDataForStartupsClientOptions) {
    this.#baseUrl = options.baseUrl.replace(/\/+$/u, "");
    this.#pricingUrl = options.pricingUrl;
    this.#fetchImpl = options.fetchImpl ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? 15_000;
  }

  async #request<T>(
    path: string,
    init: { method: "GET" | "POST"; body?: unknown; retryable: boolean },
    auth: SdkRequestAuth,
    schema: z.ZodType<T>,
  ): Promise<T> {
    const url = `${this.#baseUrl}${path}`;
    const maxAttempts = init.retryable ? 2 : 1;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const timeoutSignal = AbortSignal.timeout(this.#timeoutMs);
      const signal = auth.signal ? AbortSignal.any([auth.signal, timeoutSignal]) : timeoutSignal;

      let response: Response;
      try {
        response = await this.#fetchImpl(url, {
          method: init.method,
          headers: {
            accept: "application/json",
            authorization: `Bearer ${auth.accessToken}`,
            "x-dataforstartups-user-id": auth.userId,
            ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
          },
          ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
          signal,
        });
      } catch {
        throw new McpToolError({
          code: "unavailable",
          message: "Could not reach the DataForStartups API. Try again shortly.",
        });
      }

      if (
        init.retryable &&
        attempt < maxAttempts &&
        (response.status === 429 || response.status === 503)
      ) {
        const retryAfter = parseRetryAfterSeconds(response.headers.get("retry-after"));
        if (retryAfter !== undefined && retryAfter <= MAX_RETRY_AFTER_SECONDS) {
          await sleep(retryAfter * 1000, undefined, { signal: auth.signal }).catch(() => undefined);
          continue;
        }
      }

      const body = await readJsonSafe(response);
      if (!response.ok) {
        throw translateUpstreamError(
          response.status,
          body,
          response.headers.get("retry-after"),
          this.#pricingUrl,
        );
      }

      const parsed = schema.safeParse(body);
      if (!parsed.success) {
        throw new McpToolError({
          code: "unavailable",
          message: "The DataForStartups API returned an unexpected response shape.",
        });
      }
      return parsed.data;
    }

    throw new McpToolError({
      code: "unavailable",
      message: "The DataForStartups API is temporarily unavailable. Try again shortly.",
    });
  }

  async listDatasets(auth: SdkRequestAuth): Promise<DatasetSummary[]> {
    return this.#request(
      "/v1/datasets",
      { method: "GET", retryable: true },
      auth,
      listDatasetsApiSchema,
    );
  }

  async describeDataset(dataset: string, auth: SdkRequestAuth): Promise<DatasetDescription> {
    return this.#request(
      `/v1/datasets/${encodeURIComponent(dataset)}`,
      { method: "GET", retryable: true },
      auth,
      datasetDescriptionSchema,
    );
  }

  async queryDirectories(
    params: QueryDirectoriesInput,
    auth: SdkRequestAuth,
  ): Promise<QueryDirectoriesSdkResult> {
    const limit = Math.min(Math.max(params.limit ?? DEFAULT_QUERY_LIMIT, 1), MAX_QUERY_LIMIT);
    const search = new URLSearchParams();
    search.set("limit", String(limit));
    if (params.sort) {
      search.set("sort", params.sort);
    }
    if (params.cursor) {
      search.set("cursor", params.cursor);
    }
    appendFilterParams(search, params.filters);

    const result = await this.#request(
      `/v1/datasets/${encodeURIComponent(params.dataset)}/rows?${search.toString()}`,
      { method: "GET", retryable: true },
      auth,
      queryDirectoriesApiSchema,
    );

    // Bound returned rows to the requested limit as defense-in-depth.
    const boundedRows = result.rows.slice(0, limit);
    return {
      rows: boundedRows,
      next_cursor: result.next_cursor ?? null,
    };
  }

  async exportDataset(
    params: ExportDatasetInput,
    auth: SdkRequestAuth,
  ): Promise<ExportDatasetOutput> {
    return this.#request(
      `/v1/datasets/${encodeURIComponent(params.dataset)}/exports`,
      {
        method: "POST",
        body: {
          format: params.format,
          ...(params.filters ? { filters: params.filters } : {}),
        },
        // Never retry non-idempotent export operations.
        retryable: false,
      },
      auth,
      exportDatasetOutputSchema,
    );
  }
}
