import { waitUntil } from "cloudflare:workers";

import { loadConfig } from "./config.js";
import { createServer } from "./server.js";

interface Env {
  /** The API worker. Not there in local development, where API_URL is called instead. */
  readonly API?: Fetcher;
  readonly [name: string]: unknown;
}

let server: ReturnType<typeof createServer> | undefined;

export default {
  fetch(request, env) {
    const { API: api } = env;
    server ??= createServer({
      config: loadConfig(env as Record<string, string | undefined>),
      fetchApi: api ? (api.fetch.bind(api) as typeof fetch) : (...args) => fetch(...args),
      waitUntil,
    });
    return server.fetch(request);
  },
} satisfies ExportedHandler<Env>;
