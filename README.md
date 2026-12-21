# @dataforstartups/mcp

Remote MCP server for [DataForStartups](https://dataforstartups.io), built on Manufact's [`mcp-use`](https://github.com/mcp-use/mcp-use) framework over Streamable HTTP with OAuth 2.1.

## Endpoint

- Canonical URL: `https://api.dataforstartups.io/mcp` (keep identical across the website setup docs and plugin manifest)
- Transport: Streamable HTTP
- Auth: OAuth 2.1 resource server with RFC 9728 discovery (`/.well-known/oauth-protected-resource/mcp`), strict JWT `aud` + scope verification, and RFC 8693 token exchange for upstream API credentials (the MCP-audience token is never forwarded to the upstream API).

## Tools

| Tool                | Required scope    | Purpose                                                                 |
| ------------------- | ----------------- | ----------------------------------------------------------------------- |
| `list_datasets`     | `datasets:read`   | List available datasets and metadata                                    |
| `describe_dataset`  | `datasets:read`   | Return field types, enum values, and descriptions                       |
| `query_directories` | `datasets:read`   | Filtered, sorted, cursor-paginated directory rows (default 25, max 100) |
| `export_dataset`    | `datasets:export` | Create a time-limited CSV or JSON export link (paid plans)              |

## Analytics

`mcp:tools/call` middleware sends allowlisted metadata (`tool_name`, `elapsed_ms`, `outcome`, `server_version`, and allowlisted `error_code` on tool errors) to PostHog when `POSTHOG_API_KEY` is configured. Tokens, prompts, raw arguments, and result rows are excluded, and analytics failures never block tool responses.

## Local development

```bash
pnpm install
cp .env.example .env
pnpm dev
```

## Verification

```bash
pnpm typecheck
pnpm check
pnpm test
pnpm build
pnpm smoke
```

## Deployment notes

- Deploy separately from the DataForStartups API on a Node.js >= 22.22.2 runtime (or equivalent runtime supporting Streamable HTTP streaming responses and JWKS fetch/caching).
- Configure `OAUTH_CLIENT_ID` and `OAUTH_CLIENT_SECRET` for RFC 8693 token exchange (or `UPSTREAM_API_TOKEN` for service-credential mode).
- See [docs/IMPLEMENTATION.md](docs/IMPLEMENTATION.md) for the full implementation and release checklist.
