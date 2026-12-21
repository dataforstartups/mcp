export interface McpConfig {
  readonly mcpResource: string;
  readonly oauthIssuer: string;
  readonly oauthJwksUri: string;
  readonly oauthTokenEndpoint: string;
  readonly oauthAuthorizationEndpoint: string;
  readonly oauthRegistrationEndpoint: string;
  readonly oauthReadScope: string;
  readonly oauthExportScope: string;
  readonly apiBaseUrl: string;
  readonly upstreamApiAudience: string;
  readonly oauthClientId: string | undefined;
  readonly oauthClientSecret: string | undefined;
  readonly upstreamApiToken: string | undefined;
  readonly posthogApiKey: string | undefined;
  readonly posthogHost: string;
  readonly pricingUrl: string;
}

const stripTrailingSlash = (value: string): string => value.replace(/\/+$/u, "");

const nonEmpty = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): McpConfig {
  const mcpResource = nonEmpty(env.MCP_RESOURCE) ?? "https://api.dataforstartups.io/mcp";
  const oauthIssuer = nonEmpty(env.OAUTH_ISSUER) ?? "https://app.dataforstartups.io/api/auth";
  const issuerBase = stripTrailingSlash(oauthIssuer);
  const apiBaseUrl = stripTrailingSlash(
    nonEmpty(env.DATAFORSTARTUPS_API_BASE_URL) ?? "https://api.dataforstartups.io",
  );

  return {
    mcpResource,
    oauthIssuer,
    oauthJwksUri: nonEmpty(env.OAUTH_JWKS_URI) ?? `${issuerBase}/.well-known/jwks.json`,
    oauthTokenEndpoint: nonEmpty(env.OAUTH_TOKEN_ENDPOINT) ?? `${issuerBase}/token`,
    oauthAuthorizationEndpoint:
      nonEmpty(env.OAUTH_AUTHORIZATION_ENDPOINT) ?? `${issuerBase}/authorize`,
    oauthRegistrationEndpoint:
      nonEmpty(env.OAUTH_REGISTRATION_ENDPOINT) ?? `${issuerBase}/register`,
    oauthReadScope: nonEmpty(env.OAUTH_READ_SCOPE) ?? "datasets:read",
    oauthExportScope: nonEmpty(env.OAUTH_EXPORT_SCOPE) ?? "datasets:export",
    apiBaseUrl,
    upstreamApiAudience: nonEmpty(env.UPSTREAM_API_AUDIENCE) ?? apiBaseUrl,
    oauthClientId: nonEmpty(env.OAUTH_CLIENT_ID),
    oauthClientSecret: nonEmpty(env.OAUTH_CLIENT_SECRET),
    upstreamApiToken: nonEmpty(env.UPSTREAM_API_TOKEN),
    posthogApiKey: nonEmpty(env.POSTHOG_API_KEY),
    posthogHost: stripTrailingSlash(nonEmpty(env.POSTHOG_HOST) ?? "https://us.i.posthog.com"),
    pricingUrl: "https://dataforstartups.io/pricing",
  };
}
