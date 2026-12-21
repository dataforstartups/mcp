# DataForStartups MCP implementation plan

## Request flow

Use Manufact’s [mcp-use](https://github.com/mcp-use/mcp-use) TypeScript framework with Streamable HTTP. Deploy separately from the API. Validate OAuth audience and scopes before dispatch. Use a credential issued for the upstream API rather than forwarding a token intended only for the MCP server.

Map `query_directories` and `export_dataset` to the TypeScript SDK. Validate arguments, bound result sizes and return pagination metadata. Let the API decide dataset access and subscription limits. Translate denied requests into actionable tool errors without exposing upstream internals.

## Operations

Use `mcp:tools/call` middleware to record tool name, elapsed time and outcome, including returned tool errors. Send only allowlisted metadata to PostHog. Exclude tokens, prompts, raw arguments and result rows. Analytics failures must not block tool results.

Before publishing the endpoint, test discovery, sign-in, token expiry, denied export and successful paginated queries with a real MCP client. Confirm the runtime supports the chosen OAuth storage and streaming transport. Keep the endpoint identical in the plugin manifest and website setup instructions.
