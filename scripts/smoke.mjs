// Production-build smoke test: starts `.mcp-use/build` and verifies the
// public health endpoint, RFC 9728 OAuth protected-resource metadata, and the
// 401 WWW-Authenticate challenge for unauthenticated MCP calls.
//
// Run after `pnpm build`:
//   pnpm smoke

import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

const PORT = 4322;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const RESOURCE = process.env.MCP_RESOURCE ?? "https://api.dataforstartups.io/mcp";
const ISSUER = (process.env.OAUTH_ISSUER ?? "https://app.dataforstartups.io/api/auth").replace(
  /\/+$/u,
  "",
);

const { version } = JSON.parse(await readFile("package.json", "utf-8"));
const failures = [];
const check = (ok, message) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${message}`);
  if (!ok) {
    failures.push(message);
  }
};

const server = spawn("pnpm", ["exec", "mcp-use", "start", "--port", String(PORT)], {
  detached: true,
  stdio: ["ignore", "pipe", "pipe"],
});

let log = "";
server.stdout.on("data", (chunk) => {
  log += chunk;
});
server.stderr.on("data", (chunk) => {
  log += chunk;
});

const waitForServer = async (attemptsLeft = 60) => {
  try {
    const res = await fetch(`${ORIGIN}/health`);
    if (res.ok) {
      return;
    }
  } catch {
    // Still starting.
  }
  if (attemptsLeft === 0) {
    throw new Error(`server did not start on ${ORIGIN}\n${log}`);
  }
  await sleep(500);
  await waitForServer(attemptsLeft - 1);
};

try {
  await waitForServer();

  const healthRes = await fetch(`${ORIGIN}/health`);
  const health = await healthRes.json();
  check(
    healthRes.status === 200 && health.status === "ok" && health.version === version,
    `GET /health reports status=ok and version=${version}`,
  );

  const metadataRes = await fetch(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`);
  const metadata = await metadataRes.json();
  check(
    metadataRes.status === 200 &&
      metadata.resource === RESOURCE &&
      metadata.authorization_servers?.includes(ISSUER),
    `protected resource metadata advertises ${metadata.resource} via ${metadata.authorization_servers}`,
  );

  const unauthRes = await fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "dataforstartups-smoke", version: "0" },
      },
    }),
  });
  const challenge = unauthRes.headers.get("www-authenticate") ?? "";
  check(
    unauthRes.status === 401 && challenge.includes("resource_metadata="),
    `unauthenticated POST /mcp returns HTTP ${unauthRes.status} with WWW-Authenticate challenge`,
  );
} catch (error) {
  failures.push(String(error));
  console.error(error);
} finally {
  if (server.pid) {
    process.kill(-server.pid, "SIGTERM");
  }
}

if (failures.length > 0) {
  console.error(`\n${failures.length} smoke check(s) failed.`);
  process.exit(1);
}
