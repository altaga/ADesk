/**
 * Runs the real Forge backend (resolver, actions, triggers) outside Forge. Only the platform
 * packages are replaced: storage is a sorted map, and Jira, Confluence and the relay are
 * functions the test provides.
 */
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

export interface ForgeWorld {
  store: Map<string, unknown>;
  /** Answers `@forge/api` fetch, used only for relay calls. */
  relay: (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<Response>;
  jira: (path: string, init?: { method?: string; body?: string }) => Promise<Response>;
  confluence: (path: string) => Promise<Response>;
}

const STUBS: Record<string, string> = {
  "@forge/api": `
    const w = () => globalThis.__forgeWorld;
    export const fetch = (url, init) => w().relay(url, init);
    export const getAppContext = () => ({});
    export const __getRuntime = () => ({});
    export const route = (parts, ...values) =>
      parts.reduce((out, part, i) => out + part + (i < values.length ? encodeURIComponent(values[i]) : ""), "");
    const client = {
      requestJira: (path, init) => w().jira(path, init),
      requestConfluence: (path) => w().confluence(path),
      requestGraph: async () => new Response("{}", { status: 503 }),
    };
    export default { asUser: () => client, asApp: () => client, fetch };`,
  "@forge/kvs": `
    const store = () => globalThis.__forgeWorld.store;
    export const WhereConditions = { beginsWith: (prefix) => prefix };
    export const kvs = {
      get: async (key) => structuredClone(store().get(key)),
      set: async (key, value) => { store().set(key, structuredClone(value)); },
      delete: async (key) => { store().delete(key); },
      query: () => {
        let prefix = "", limit = 10, after = "";
        const query = {
          where: (_field, value) => { prefix = value; return query; },
          limit: (n) => { limit = n; return query; },
          cursor: (value) => { after = value; return query; },
          getMany: async () => {
            const keys = [...store().keys()].filter((key) => key.startsWith(prefix) && key > after).sort();
            const page = keys.slice(0, limit);
            return {
              results: page.map((key) => ({ key, value: structuredClone(store().get(key)) })),
              nextCursor: keys.length > limit ? page.at(-1) : undefined,
            };
          },
        };
        return query;
      },
    };`,
  "@forge/resolver": `
    export default class Resolver {
      handlers = {};
      define(name, handler) { this.handlers[name] = handler; }
      getDefinitions() { return ({ call, context }) => this.handlers[call.functionKey]({ payload: call.payload, context }); }
    }`,
};

export async function loadForge(world: ForgeWorld) {
  process.env.ADESK_RELAY_URL = "https://relay.test";
  process.env.ADESK_BRIDGE_SECRET ??= "test-bridge-secret-0123456789";
  (globalThis as Record<string, unknown>).__forgeWorld = world;
  const bundle = await build({
    entryPoints: [`${ROOT}/src/index.ts`],
    bundle: true,
    platform: "node",
    format: "cjs",
    write: false,
    plugins: [
      {
        name: "forge-stubs",
        setup(builder) {
          builder.onResolve({ filter: /^@forge\// }, ({ path }) => ({ path, namespace: "forge-stub" }));
          builder.onLoad({ filter: /.*/, namespace: "forge-stub" }, ({ path }) => ({ contents: STUBS[path] }));
        },
      },
    ],
  });
  const module = { exports: {} as Record<string, (...args: any[]) => Promise<any>> };
  new Function("module", "exports", "require", bundle.outputFiles[0].text)(
    module,
    module.exports,
    createRequire(import.meta.url),
  );
  return module.exports;
}
