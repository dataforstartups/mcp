import {
  Client,
  StreamableHTTPClientTransport,
  type CallToolResult,
} from "@modelcontextprotocol/client";
import { beforeEach, describe, expect, it } from "vitest";

import { loadConfig } from "../src/config.js";
import { createServer } from "../src/server.js";

const URL_OF_MCP = "https://api.dataforstartups.io/mcp";
const ROW = { id: "1", dataset: "future-dataset", anything: ["goes", null] };

let seen: Array<{ path: string; headers: Headers; body: unknown }>;
let sent: unknown[];
let answers: Record<string, () => Response>;
let server: ReturnType<typeof createServer>;

const json =
  (body: unknown, status = 200) =>
  () =>
    Response.json(body, { status });

beforeEach(() => {
  seen = [];
  sent = [];
  answers = {
    "/v1/token": json({ account_id: "acc", scopes: ["datasets:read", "datasets:export"] }),
  };
  server = createServer({
    config: loadConfig({ POSTHOG_API_KEY: "phc_test" }),
    fetchApi: async (input, init) => {
      const { pathname } = new URL(String(input));
      seen.push({
        path: pathname,
        headers: new Headers(init?.headers),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      const answer = answers[pathname];
      if (!answer) throw new Error(`Unexpected call to ${pathname}`);
      return answer();
    },
    waitUntil: () => {},
    sendAnalytics: async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response();
    },
  });
});

async function connect() {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(URL_OF_MCP), {
      fetch: async (input, init) => server.fetch(new Request(input, init)),
      requestInit: { headers: { authorization: "Bearer dfs_key" } },
    }),
  );
  return client;
}

const callTool = async (name: string, args: Record<string, unknown> = {}) =>
  (await (await connect()).callTool({ name, arguments: args })) as CallToolResult;

const post = (headers: Record<string, string> = {}) =>
  server.fetch(
    new Request(URL_OF_MCP, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
  );

describe("signing in", () => {
  it("sends agents without a good token to the sign-in of the API", async () => {
    const missing = await post();
    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toContain(
      'resource_metadata="https://api.dataforstartups.io/.well-known/oauth-protected-resource/mcp"',
    );

    answers["/v1/token"] = json({ error: "unauthorized", message: "Revoked." }, 401);
    expect((await post({ authorization: "Bearer dfs_old" })).status).toBe(401);
  });

  it("does not ask to sign in again when the API is down", async () => {
    answers["/v1/token"] = json({ error: "oops" }, 500);
    const res = await post({ authorization: "Bearer dfs_key" });
    expect(res.status).toBe(500);
    expect(res.headers.get("www-authenticate")).toBeNull();
  });

  it("describes itself at its new and its old address", async () => {
    const path = "https://api.dataforstartups.io/.well-known/oauth-protected-resource";
    const about = await server.fetch(new Request(`${path}/mcp`));
    expect(await about.json()).toMatchObject({
      resource: URL_OF_MCP,
      authorization_servers: ["https://api.dataforstartups.io"],
    });
    const old = await server.fetch(new Request(path));
    expect([old.status, old.headers.get("location")]).toEqual([
      308,
      "/.well-known/oauth-protected-resource/mcp",
    ]);
  });
});

describe("tools", () => {
  it("passes a query on as the user, marked as coming from MCP", async () => {
    answers["/v1/datasets/future-dataset/query"] = json({ rows: [ROW], next_cursor: "next" });
    const result = await callTool("query_dataset", {
      dataset: "future-dataset",
      filters: { min_likes: 5, has_video: true },
      sort: "likes",
    });

    expect(result.structuredContent).toEqual({ rows: [ROW], next_cursor: "next" });
    const query = seen.at(-1)!;
    expect(query.body).toEqual({
      filters: { min_likes: 5, has_video: true },
      sort: "likes",
      limit: 25,
    });
    expect(query.headers.get("authorization")).toBe("Bearer dfs_key");
    expect(query.headers.get("x-dfs-transport")).toBe("mcp");
  });

  it("hands every reason of the API to the agent", async () => {
    const failure = {
      error: "row_limit_reached",
      message: "You used the 300 rows of this month.",
      checkout_url: "https://app.dataforstartups.io/#billing",
      resets_at: "2027-01-01T00:00:00.000Z",
    };
    answers["/v1/datasets/oss-perks/query"] = json({ ...failure, internal: "no" }, 402);
    const result = await callTool("query_dataset", { dataset: "oss-perks" });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual(failure);
  });

  it("asks once and says so when the API gives no usable answer", async () => {
    answers["/v1/datasets/oss-perks/query"] = () => new Response("<html>", { status: 502 });
    const result = await callTool("query_dataset", { dataset: "oss-perks" });
    expect(result.structuredContent).toMatchObject({ error: "unavailable" });
    expect(seen.filter(({ path }) => path.endsWith("/query"))).toHaveLength(1);
  });

  it("does not export for a token that may only read", async () => {
    answers["/v1/token"] = json({ account_id: "acc", scopes: ["datasets:read"] });
    const result = await callTool("export_dataset", { dataset: "oss-perks", format: "csv" });
    expect(result.structuredContent).toMatchObject({ error: "insufficient_scope" });
    expect(seen.some(({ path }) => path.endsWith("/export"))).toBe(false);
  });

  it("keeps a dataset name inside its part of the address", async () => {
    answers["/v1/datasets/..%2Faccount"] = json({ error: "not_found", message: "Unknown." }, 404);
    const result = await callTool("describe_dataset", { dataset: "../account" });
    expect(result.structuredContent).toMatchObject({ error: "not_found" });
  });
});

it("tells analytics which tool ran, and nothing the user asked or got", async () => {
  answers["/v1/datasets/oss-perks/query"] = json({
    rows: [{ id: "secret-row" }],
    next_cursor: null,
  });
  await callTool("query_dataset", { dataset: "oss-perks", filters: { provider: "secret-filter" } });
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({
    properties: { tool_name: "query_dataset", outcome: "success" },
  });
  expect(JSON.stringify(sent)).not.toMatch(/secret|dfs_key|"acc"|oss-perks/u);
});
