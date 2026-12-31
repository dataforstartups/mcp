/** What the API answers when it turns a call down. It is written for people, so agents get it as it is. */
export interface ApiFailure {
  readonly error: string;
  readonly message: string;
  readonly checkout_url?: string;
  readonly resets_at?: string;
}

export class ApiError extends Error {
  readonly status: number;
  readonly failure: ApiFailure;

  constructor(status: number, failure: ApiFailure) {
    super(failure.message);
    this.name = "ApiError";
    this.status = status;
    this.failure = failure;
  }
}

const UNAVAILABLE: ApiFailure = {
  error: "unavailable",
  message: "DataForStartups does not answer right now. Try again shortly.",
};

const TIMEOUT_MS = 25_000;

export interface ApiOptions {
  readonly url: string;
  /** On Cloudflare the binding to the API worker, elsewhere the global fetch. */
  readonly fetch: typeof fetch;
}

function failureIn(body: unknown): ApiFailure | undefined {
  if (!body || typeof body !== "object" || !("error" in body) || !("message" in body)) {
    return undefined;
  }
  const { error, message } = body;
  if (typeof error !== "string" || typeof message !== "string") {
    return undefined;
  }
  return {
    error,
    message,
    ...("checkout_url" in body && typeof body.checkout_url === "string"
      ? { checkout_url: body.checkout_url }
      : {}),
    ...("resets_at" in body && typeof body.resets_at === "string"
      ? { resets_at: body.resets_at }
      : {}),
  };
}

/**
 * One call to the API with the token of the user. Never tried again here: rows
 * count towards the month of the user, also when the answer gets lost.
 */
export async function callApi(
  api: ApiOptions,
  token: string,
  path: string,
  options: { readonly body?: unknown; readonly signal?: AbortSignal } = {},
): Promise<Record<string, unknown>> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  let response: Response;
  let body: unknown;
  try {
    response = await api.fetch(`${api.url}${path}`, {
      method: options.body === undefined ? "GET" : "POST",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${token}`,
        "x-dfs-transport": "mcp",
        ...(options.body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    });
    body = await response.json();
  } catch {
    throw new ApiError(503, UNAVAILABLE);
  }

  if (!response.ok) {
    throw new ApiError(response.status, failureIn(body) ?? UNAVAILABLE);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(502, UNAVAILABLE);
  }
  return body as Record<string, unknown>;
}
