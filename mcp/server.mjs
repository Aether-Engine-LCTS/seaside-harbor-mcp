#!/usr/bin/env node
// mcp/server.mjs — Seaside harbor core MCP server over stdio (newline-delimited JSON-RPC 2.0),
// same shape as PDA SEASIDE scripts/seaside-mcp.mjs. Plain Node, nothing to install.
//
//   node mcp/server.mjs
//   SEASIDE_HARBOR_DATA=/path/to/data node mcp/server.mjs
//   SEASIDE_HARBOR_PLUGINS=../router/plugin.mjs,../roads/plugin.mjs node mcp/server.mjs
//
// Plugin module contract (for Tessel's router/ and roads/, Vectoria's WebXDC bridge):
//   export default function register(api) { api.registerTools([...]); }
//   // or: export function register(api) {...}
//   // or: export const tools = [...]
//   api = { registerTools(extraTools, opts?), store, registry, log }

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL, fileURLToPath } from "node:url";
import { openStore } from "../db/store.mjs";
import { seed } from "../db/seed.mjs";
import { createToolRegistry } from "./tools.mjs";

export const SERVER_NAME = "seaside-harbor";
export const VERSION = "0.1.0";
export const PROTOCOL_VERSION = "2025-06-18";

const log = (...a) => process.stderr.write("[seaside-harbor] " + a.map(String).join(" ") + "\n");

/** Open (and if empty, seed) the store, build the registry, and load plugin modules. */
export async function createHarbor({ dataDir, plugins = [], seedIfEmpty = true } = {}) {
  const store = openStore(dataDir ? { dataDir } : {});
  if (seedIfEmpty && store.stats().nodes === 0 && store.stats().log_events === 0) seed(store);
  const registry = createToolRegistry(store);
  const loaded = [];
  for (const p of plugins) {
    const url = pathToFileURL(path.resolve(p)).href;
    const mod = await import(url);
    const api = { registerTools: registry.registerTools, store, registry, log };
    if (typeof mod.default === "function") await mod.default(api);
    else if (typeof mod.register === "function") await mod.register(api);
    else if (mod.tools) registry.registerTools(mod.tools, { owner: p });
    else throw new Error("plugin " + p + " exports no default/register function or tools array");
    loaded.push(p);
  }
  return { store, registry, plugins: loaded };
}

function toResult(value) {
  if (value && typeof value === "object" && Array.isArray(value.content)) return value;
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return { content: [{ type: "text", text }] };
}

/** Handle one parsed JSON-RPC message. Returns the response object, or null for notifications. */
export async function handleMessage(req, registry) {
  if (!req || typeof req !== "object" || Array.isArray(req)) {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
  }
  const { id, method, params } = req;
  if (id === undefined || id === null) return null; // notifications (initialized, cancelled) need no answer
  const ok = (result) => ({ jsonrpc: "2.0", id, result });
  switch (method) {
    case "initialize":
      return ok({
        protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: VERSION },
        instructions: "Seaside harbor community graph. Read-only core tools: search_people, search_projects, search_threads, search_links, where_is, what_changed_since.",
      });
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: registry.list() });
    case "tools/call": {
      const name = params?.name;
      if (!registry.has(name)) return { jsonrpc: "2.0", id, error: { code: -32602, message: "Unknown tool: " + name } };
      try {
        return ok(toResult(await registry.call(name, params?.arguments ?? {})));
      } catch (e) {
        return ok({ content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true });
      }
    }
    default:
      return { jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method: " + method } };
  }
}

export function serveStdio(registry, { input = process.stdin, output = process.stdout } = {}) {
  const out = (msg) => output.write(JSON.stringify(msg) + "\n");
  const rl = readline.createInterface({ input });
  let chain = Promise.resolve();
  rl.on("line", (line) => {
    const t = line.trim();
    if (!t) return;
    chain = chain.then(async () => {
      let req;
      try { req = JSON.parse(t); } catch {
        return out({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      }
      try {
        const res = await handleMessage(req, registry);
        if (res) out(res);
      } catch (e) {
        out({ jsonrpc: "2.0", id: req?.id ?? null, error: { code: -32603, message: e instanceof Error ? e.message : String(e) } });
      }
    });
  });
  return rl;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const plugins = (process.env.SEASIDE_HARBOR_PLUGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const harbor = await createHarbor({ plugins, seedIfEmpty: process.env.SEASIDE_HARBOR_NO_SEED !== "1" });
  if (!fs.existsSync(harbor.store.dataDir)) log("data dir missing");
  log("ready:", JSON.stringify(harbor.store.stats()), harbor.plugins.length ? "plugins: " + harbor.plugins.join(",") : "");
  serveStdio(harbor.registry);
  process.stdin.on("end", () => { try { harbor.store.close(); } catch {} });
}
