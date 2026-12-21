import { z } from "zod";

export const DEFAULT_QUERY_LIMIT = 25;
export const MAX_QUERY_LIMIT = 100;

export const KNOWN_DATASET_IDS = [
  "mac-app-directories",
  "design-directories",
  "mcp-directories",
  "startup-directories",
] as const;

export type KnownDatasetId = (typeof KNOWN_DATASET_IDS)[number];

export const DATASET_KINDS: Record<KnownDatasetId, readonly string[]> = {
  "mac-app-directories": [
    "software_catalog",
    "alternatives",
    "github_list",
    "menu_bar",
    "launch_platform",
    "marketplace",
  ],
  "design-directories": [
    "tool_directory",
    "plugin_marketplace",
    "site_gallery",
    "link_roundup",
    "launch_platform",
  ],
  "mcp-directories": ["registry", "directory", "github_list", "ai_app"],
  "startup-directories": [
    "launch_platform",
    "directory",
    "review_site",
    "community",
    "newsletter",
    "press",
    "marketplace",
  ],
};

export const SUBMIT_VIA_VALUES = [
  "form",
  "pull_request",
  "issue",
  "cli",
  "email",
  "launch",
  "application",
  "account",
] as const;

export const COST_VALUES = ["free", "paid", "free_and_paid"] as const;

export const LINK_REL_VALUES = [
  "dofollow",
  "nofollow",
  "ugc",
  "sponsored",
  "none",
  "unknown",
] as const;

export const STATUS_VALUES = ["live", "paused", "dead"] as const;

export const SORT_VALUES = ["name", "last_verified"] as const;

export const EXPORT_FORMATS = ["csv", "json"] as const;

export const FILTER_KEYS = [
  "kind",
  "cost",
  "link_rel",
  "submit_via",
  "requires_backlink",
  "status",
  "verified_after",
] as const;

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/u;

export function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) {
    return false;
  }
  const [yearStr, monthStr, dayStr] = value.split("-");
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

export const isoDateSchema = z
  .string()
  .refine(isValidIsoDate, "Must be a valid ISO date in YYYY-MM-DD format.");

export const directoryFiltersSchema = z
  .object({
    kind: z.string().min(1).max(64).optional().describe("Directory kind for the selected dataset."),
    cost: z.enum(COST_VALUES).optional().describe("Listing cost model."),
    link_rel: z.enum(LINK_REL_VALUES).optional().describe("The rel attribute of the listing link."),
    submit_via: z.enum(SUBMIT_VIA_VALUES).optional().describe("How a listing is submitted."),
    requires_backlink: z
      .boolean()
      .optional()
      .describe("Whether the free listing requires a backlink to the directory."),
    status: z
      .enum(STATUS_VALUES)
      .optional()
      .describe("Whether the directory currently accepts submissions."),
    verified_after: isoDateSchema
      .optional()
      .describe("ISO date (YYYY-MM-DD). Returns rows verified after this day."),
  })
  .strict();

export type DirectoryFilters = z.infer<typeof directoryFiltersSchema>;

export const datasetIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9-]+$/u, "Dataset id must be a lowercase slug.")
  .describe(
    "Dataset id from list_datasets, e.g. mac-app-directories, design-directories, mcp-directories, or startup-directories.",
  );

export const directoryRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  url: z.string(),
  submit_url: z.string().nullable(),
  dataset: z.string(),
  kind: z.string(),
  submit_via: z.enum(SUBMIT_VIA_VALUES),
  cost: z.enum(COST_VALUES),
  price_usd: z.number().nullable(),
  link_rel: z.enum(LINK_REL_VALUES),
  requires_account: z.boolean(),
  requires_backlink: z.boolean(),
  requirements: z.string().nullable(),
  status: z.enum(STATUS_VALUES),
  last_verified: z.string(),
  notes: z.string().nullable(),
});

export type DirectoryRow = z.infer<typeof directoryRowSchema>;

export const datasetSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string(),
  fields: z.array(z.string()),
  updated_at: z.string(),
});

export type DatasetSummary = z.infer<typeof datasetSummarySchema>;

export const fieldDescriptionSchema = z.object({
  name: z.string(),
  type: z.string(),
  values: z.array(z.string()).optional(),
  description: z.string(),
});

export type FieldDescription = z.infer<typeof fieldDescriptionSchema>;

export const datasetDescriptionSchema = z.object({
  dataset: z.string(),
  fields: z.array(fieldDescriptionSchema),
});

export type DatasetDescription = z.infer<typeof datasetDescriptionSchema>;

export const listDatasetsInputSchema = z.object({});

export const listDatasetsOutputSchema = z.object({
  datasets: z.array(datasetSummarySchema),
});

export const describeDatasetInputSchema = z.object({
  dataset: datasetIdSchema,
});

export const describeDatasetOutputSchema = datasetDescriptionSchema;

export const queryDirectoriesInputSchema = z.object({
  dataset: datasetIdSchema,
  filters: directoryFiltersSchema.optional(),
  sort: z
    .enum(SORT_VALUES)
    .optional()
    .describe('Sort order of the rows: "name" or "last_verified".'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_QUERY_LIMIT)
    .optional()
    .describe(`Rows per page (1-${MAX_QUERY_LIMIT}). Defaults to ${DEFAULT_QUERY_LIMIT}.`),
  cursor: z.string().min(1).max(512).optional().describe("The next_cursor from the previous page."),
});

export type QueryDirectoriesInput = z.infer<typeof queryDirectoriesInputSchema>;

export const queryDirectoriesOutputSchema = z.object({
  rows: z.array(directoryRowSchema),
  next_cursor: z.string().nullable(),
  count: z.number().int().nonnegative(),
  has_more: z.boolean(),
});

export type QueryDirectoriesOutput = z.infer<typeof queryDirectoriesOutputSchema>;

export const exportDatasetInputSchema = z.object({
  dataset: datasetIdSchema,
  format: z.enum(EXPORT_FORMATS).describe('Export file format: "csv" or "json".'),
  filters: directoryFiltersSchema.optional(),
});

export type ExportDatasetInput = z.infer<typeof exportDatasetInputSchema>;

export const exportDatasetOutputSchema = z.object({
  url: z.string(),
  expires_at: z.string(),
});

export type ExportDatasetOutput = z.infer<typeof exportDatasetOutputSchema>;

export function isKnownDatasetId(value: string): value is KnownDatasetId {
  return (KNOWN_DATASET_IDS as readonly string[]).includes(value);
}

/**
 * Validates dataset-specific filter constraints (such as `kind` values for
 * known datasets). Returns an error message when invalid, or `undefined` when
 * valid. Unknown dataset IDs pass through so the API can decide access/existence.
 */
export function validateDatasetSpecificFilters(
  dataset: string,
  filters: DirectoryFilters | undefined,
): string | undefined {
  if (!filters?.kind) {
    return undefined;
  }
  if (!isKnownDatasetId(dataset)) {
    return undefined;
  }
  const allowedKinds = DATASET_KINDS[dataset];
  if (!allowedKinds.includes(filters.kind)) {
    return `Filter "kind" value "${filters.kind}" is not valid for dataset "${dataset}". Allowed values: ${allowedKinds.join(", ")}. Call describe_dataset to inspect valid fields and enum values.`;
  }
  return undefined;
}
