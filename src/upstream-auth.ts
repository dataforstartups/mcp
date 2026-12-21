import { createHash } from "node:crypto";

import type { McpConfig } from "./config.js";
import { McpToolError } from "./errors.js";

export interface UpstreamCredentialRequest {
  readonly subjectToken: string;
  readonly subjectExpiresAt?: number;
  readonly userId: string;
  readonly scopes: readonly string[];
  readonly signal?: AbortSignal;
}

export interface UpstreamCredential {
  readonly accessToken: string;
  readonly expiresAtMs?: number;
}

export interface UpstreamCredentialProvider {
  getCredential(request: UpstreamCredentialRequest): Promise<UpstreamCredential>;
}

const TOKEN_EXCHANGE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:token-exchange";
const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";
const DEFAULT_SKEW_MS = 30_000;
const MAX_CACHE_ENTRIES = 500;

interface CachedCredential {
  readonly accessToken: string;
  readonly expiresAtMs: number;
}

function cacheKey(subjectToken: string, scopes: readonly string[]): string {
  const tokenHash = createHash("sha256").update(subjectToken).digest("hex");
  const sortedScopes = [...scopes].sort().join(" ");
  return `${tokenHash}:${sortedScopes}`;
}

export interface TokenExchangeProviderOptions {
  readonly tokenEndpoint: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly audience: string;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly skewMs?: number;
}

/**
 * Exchanges a verified MCP access token for an upstream-API-scoped credential
 * using RFC 8693 OAuth 2.0 Token Exchange. Never forwards the MCP token itself.
 */
export function createTokenExchangeCredentialProvider(
  options: TokenExchangeProviderOptions,
): UpstreamCredentialProvider {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const skewMs = options.skewMs ?? DEFAULT_SKEW_MS;

  const cache = new Map<string, CachedCredential>();
  const inflight = new Map<string, Promise<UpstreamCredential>>();

  const pruneCache = (currentMs: number) => {
    for (const [key, entry] of cache) {
      if (entry.expiresAtMs <= currentMs + skewMs) {
        cache.delete(key);
      }
    }
    while (cache.size > MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      cache.delete(oldest);
    }
  };

  return {
    async getCredential(request: UpstreamCredentialRequest): Promise<UpstreamCredential> {
      const currentMs = now();
      const key = cacheKey(request.subjectToken, request.scopes);

      const cached = cache.get(key);
      if (cached && cached.expiresAtMs > currentMs + skewMs) {
        return { accessToken: cached.accessToken, expiresAtMs: cached.expiresAtMs };
      }
      if (cached) {
        cache.delete(key);
      }

      const existing = inflight.get(key);
      if (existing) {
        return existing;
      }

      const exchangePromise = (async (): Promise<UpstreamCredential> => {
        const body = new URLSearchParams({
          grant_type: TOKEN_EXCHANGE_GRANT_TYPE,
          subject_token: request.subjectToken,
          subject_token_type: ACCESS_TOKEN_TYPE,
          audience: options.audience,
          client_id: options.clientId,
          client_secret: options.clientSecret,
        });
        if (request.scopes.length > 0) {
          body.set("scope", request.scopes.join(" "));
        }

        let response: Response;
        try {
          response = await fetchImpl(options.tokenEndpoint, {
            method: "POST",
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              accept: "application/json",
            },
            body: body.toString(),
            signal: request.signal,
          });
        } catch {
          throw new McpToolError({
            code: "unavailable",
            message:
              "Could not reach the authentication service to obtain an API credential. Try again shortly.",
          });
        }

        if (response.status === 400 || response.status === 401 || response.status === 403) {
          throw new McpToolError({
            code: "unauthorized",
            message:
              "Your session could not be authorized for the DataForStartups API. Re-authenticate in your MCP client and retry.",
          });
        }

        if (!response.ok) {
          throw new McpToolError({
            code: "unavailable",
            message: "The authentication service returned an unexpected error. Try again shortly.",
          });
        }

        let parsed: unknown;
        try {
          parsed = await response.json();
        } catch {
          throw new McpToolError({
            code: "unavailable",
            message:
              "The authentication service returned an invalid token response. Try again shortly.",
          });
        }

        const tokenRecord = parsed as { access_token?: unknown; expires_in?: unknown };
        if (
          typeof tokenRecord.access_token !== "string" ||
          tokenRecord.access_token.trim().length === 0
        ) {
          throw new McpToolError({
            code: "unavailable",
            message: "The authentication service did not issue an API access token.",
          });
        }

        const upstreamToken = tokenRecord.access_token.trim();
        if (upstreamToken === request.subjectToken) {
          throw new McpToolError({
            code: "unauthorized",
            message:
              "Upstream token exchange must issue a credential distinct from the MCP access token.",
          });
        }

        const expiresInSec =
          typeof tokenRecord.expires_in === "number" &&
          Number.isFinite(tokenRecord.expires_in) &&
          tokenRecord.expires_in > 0
            ? tokenRecord.expires_in
            : 300;

        let expiresAtMs = now() + expiresInSec * 1000;
        if (request.subjectExpiresAt !== undefined) {
          expiresAtMs = Math.min(expiresAtMs, request.subjectExpiresAt * 1000);
        }

        pruneCache(now());
        if (expiresAtMs > now() + skewMs) {
          cache.set(key, { accessToken: upstreamToken, expiresAtMs });
        }

        return { accessToken: upstreamToken, expiresAtMs };
      })();

      inflight.set(key, exchangePromise);
      try {
        return await exchangePromise;
      } finally {
        inflight.delete(key);
      }
    },
  };
}

/**
 * Static service credential provider for deployments that authenticate to the
 * upstream API with an API-scoped service token plus verified user identity.
 */
export function createStaticCredentialProvider(upstreamToken: string): UpstreamCredentialProvider {
  const token = upstreamToken.trim();
  return {
    async getCredential(request: UpstreamCredentialRequest): Promise<UpstreamCredential> {
      if (token === request.subjectToken) {
        throw new McpToolError({
          code: "unauthorized",
          message: "Upstream API credential must be distinct from the MCP access token.",
        });
      }
      return { accessToken: token };
    },
  };
}

export function createUpstreamCredentialProvider(
  config: McpConfig,
  fetchImpl?: typeof fetch,
): UpstreamCredentialProvider {
  if (config.oauthClientId && config.oauthClientSecret) {
    return createTokenExchangeCredentialProvider({
      tokenEndpoint: config.oauthTokenEndpoint,
      clientId: config.oauthClientId,
      clientSecret: config.oauthClientSecret,
      audience: config.upstreamApiAudience,
      fetchImpl,
    });
  }

  if (config.upstreamApiToken) {
    return createStaticCredentialProvider(config.upstreamApiToken);
  }

  return {
    async getCredential(): Promise<UpstreamCredential> {
      throw new McpToolError({
        code: "unavailable",
        message:
          "Upstream API credentials are not configured on this MCP server. Configure RFC 8693 token exchange (OAUTH_CLIENT_ID / OAUTH_CLIENT_SECRET) or UPSTREAM_API_TOKEN.",
      });
    },
  };
}
