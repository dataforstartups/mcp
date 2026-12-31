import { OAuthError, OAuthErrorCode, oauthCustomProvider, type OAuthProvider } from "mcp-use/oauth";

import { ApiError, callApi, type ApiOptions } from "./api.js";
import type { Config } from "./config.js";

export interface User {
  readonly id: string;
}

export const READ_SCOPE = "datasets:read";
export const EXPORT_SCOPE = "datasets:export";
const SCOPES = [READ_SCOPE, EXPORT_SCOPE];

/**
 * People sign in at the dashboard and the API issues the token, so the API is
 * the one to ask whether a token is good. API keys work here too.
 */
export function createAuth(config: Config, api: ApiOptions): OAuthProvider<User> {
  return oauthCustomProvider<User>({
    resource: config.mcpUrl,
    resourceName: "DataForStartups",
    serviceDocumentationUrl: new URL("https://dataforstartups.io/docs/connect-your-agent"),
    scopesSupported: SCOPES,
    oauthMetadata: {
      issuer: config.apiUrl,
      authorization_endpoint: `${config.dashboardUrl}/oauth/authorize`,
      token_endpoint: `${config.apiUrl}/oauth/token`,
      registration_endpoint: `${config.apiUrl}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: SCOPES,
      token_endpoint_auth_methods_supported: ["none"],
    },
    createTokenVerifier(resource) {
      return {
        async verifyAccessToken(token) {
          try {
            const { account_id, scopes } = await callApi(api, token, "/v1/token");
            if (typeof account_id !== "string" || !Array.isArray(scopes)) {
              throw new OAuthError(OAuthErrorCode.ServerError, "Could not check the token.");
            }
            return {
              token,
              clientId: account_id,
              scopes: scopes.map(String),
              // The API has just checked it and does so on every request. API keys
              // never run out, but the framework refuses a token without an end.
              expiresAt: Math.floor(Date.now() / 1000) + 60,
              resource,
            };
          } catch (error) {
            if (error instanceof ApiError && error.status === 401) {
              throw new OAuthError(OAuthErrorCode.InvalidToken, error.message);
            }
            // Not the fault of the token: the agent must not make the user sign in again.
            throw error instanceof OAuthError
              ? error
              : new OAuthError(OAuthErrorCode.ServerError, "Could not check the token.");
          }
        },
      };
    },
    mapAuthInfo: ({ clientId, scopes }) => ({
      user: { id: clientId },
      payload: { sub: clientId },
      permissions: [...scopes],
    }),
  });
}
