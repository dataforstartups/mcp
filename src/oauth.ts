import {
  createJwtVerifier,
  oauthCustomProvider,
  type OAuthAuthInfo,
  type OAuthMetadata,
  type OAuthProvider,
  type OAuthTokenVerifier,
} from "mcp-use/oauth";

import type { McpConfig } from "./config.js";

export interface DataForStartupsUser {
  readonly id: string;
  readonly clientId?: string;
}

export interface OAuthProviderOptions {
  /** Optional verifier override for tests; defaults to JWKS JWT verification. */
  tokenVerifier?: OAuthTokenVerifier;
}

function readSubClaim(authInfo: OAuthAuthInfo): string {
  const extra = authInfo.extra as Record<string, unknown> | undefined;
  const payload =
    extra && typeof extra.payload === "object" && extra.payload !== null
      ? (extra.payload as Record<string, unknown>)
      : extra;

  const sub = payload?.sub;
  if (typeof sub === "string" && sub.trim().length > 0) {
    return sub.trim();
  }
  return authInfo.clientId || "unknown";
}

function readPayload(authInfo: OAuthAuthInfo): Record<string, unknown> {
  const extra = authInfo.extra as Record<string, unknown> | undefined;
  if (extra && typeof extra.payload === "object" && extra.payload !== null) {
    return extra.payload as Record<string, unknown>;
  }
  return extra ? { ...extra } : {};
}

export function createDataForStartupsOAuthProvider(
  config: McpConfig,
  options: OAuthProviderOptions = {},
): OAuthProvider<DataForStartupsUser> {
  const scopesSupported = Array.from(new Set([config.oauthReadScope, config.oauthExportScope]));

  const oauthMetadata: OAuthMetadata = {
    issuer: config.oauthIssuer,
    authorization_endpoint: config.oauthAuthorizationEndpoint,
    token_endpoint: config.oauthTokenEndpoint,
    registration_endpoint: config.oauthRegistrationEndpoint,
    jwks_uri: config.oauthJwksUri,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    scopes_supported: scopesSupported,
    token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
  };

  return oauthCustomProvider<DataForStartupsUser>({
    resource: config.mcpResource,
    resourceName: "DataForStartups",
    serviceDocumentationUrl: new URL("https://dataforstartups.io/docs/connect-your-agent"),
    requiredScopes: [config.oauthReadScope],
    scopesSupported,
    oauthMetadata,
    createTokenVerifier(resource) {
      if (options.tokenVerifier) {
        return options.tokenVerifier;
      }
      return createJwtVerifier({
        issuer: config.oauthIssuer,
        jwksUrl: new URL(config.oauthJwksUri),
        resource,
      });
    },
    mapAuthInfo(authInfo) {
      const payload = readPayload(authInfo);
      const userId = readSubClaim(authInfo);
      const scopes = Array.isArray(authInfo.scopes) ? [...authInfo.scopes] : [];

      return {
        user: {
          id: userId,
          ...(authInfo.clientId ? { clientId: authInfo.clientId } : {}),
        },
        payload,
        permissions: scopes,
      };
    },
  });
}

export function hasRequiredScope(
  scopes: readonly string[] | undefined,
  requiredScope: string,
): boolean {
  if (!scopes || scopes.length === 0) {
    return false;
  }
  return scopes.includes(requiredScope);
}
