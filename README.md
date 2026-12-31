# DataForStartups MCP server

The server behind `https://api.dataforstartups.io/mcp`. It gives agents the datasets of [DataForStartups](https://dataforstartups.io). To use it, follow [Connect your agent](https://dataforstartups.io/docs/connect-your-agent).

It holds no data. Every tool is one call to the [REST API](https://dataforstartups.io/docs/apis), with the token of the user. Plans, row limits, filters and error messages live there, so they are the same everywhere.

| Tool                | API call                             | Scope             |
| ------------------- | ------------------------------------ | ----------------- |
| `list_datasets`     | `GET /v1/datasets`                   | `datasets:read`   |
| `describe_dataset`  | `GET /v1/datasets/{dataset}`         | `datasets:read`   |
| `query_dataset`     | `POST /v1/datasets/{dataset}/query`  | `datasets:read`   |
| `query_directories` | the same, for directory datasets     | `datasets:read`   |
| `export_dataset`    | `POST /v1/datasets/{dataset}/export` | `datasets:export` |

## Signing in

People sign in at app.dataforstartups.io and the API issues the token. This server asks the API about it on every request (`GET /v1/token`), so a revoked token stops working at once. API keys work too.

## Development

It runs on Cloudflare Workers with [mcp-use](https://github.com/mcp-use/mcp-use).

```bash
pnpm install
pnpm dev
```

It listens on `http://localhost:8788/mcp` and calls an API on `http://localhost:3000`: run `bun run dev:api` in the dataforstartups repo.

```bash
pnpm check && pnpm typecheck && pnpm test && pnpm build
```

## When the API changes

A new dataset, field or filter works without a change here. Only the hints in the tool descriptions get old. `pnpm check:contract` compares `openapi/openapi.json` with the live API, and GitHub runs it every day.

## Deploying

| Command                  | Address                                                                                                    |
| ------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `pnpm deploy:test`       | `mcp-test.dataforstartups.io/mcp`, against the live API                                                    |
| `pnpm deploy:production` | `api.dataforstartups.io/mcp`. Only this path comes here, the rest of the address stays with the API worker |

The API has to have `GET /v1/token` first. To go back to an older version, run `pnpm exec wrangler rollback --env production`.

`POSTHOG_API_KEY` is an optional secret. With it, the name of the tool, how long it took and whether it worked are counted, and nothing else.
