export interface Config {
  /** The public address of this server. Agents sign in for exactly this one. */
  readonly mcpUrl: string;
  readonly apiUrl: string;
  readonly dashboardUrl: string;
  readonly posthogApiKey: string | undefined;
  readonly posthogHost: string;
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  return {
    mcpUrl: env.MCP_URL || "https://api.dataforstartups.io/mcp",
    apiUrl: (env.API_URL || "https://api.dataforstartups.io").replace(/\/+$/u, ""),
    dashboardUrl: (env.DASHBOARD_URL || "https://app.dataforstartups.io").replace(/\/+$/u, ""),
    posthogApiKey: env.POSTHOG_API_KEY || undefined,
    posthogHost: (env.POSTHOG_HOST || "https://us.i.posthog.com").replace(/\/+$/u, ""),
  };
}
