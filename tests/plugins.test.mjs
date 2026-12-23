// End-to-end: Tessel's router/ and roads/ plugins mounted on Glasswing's harbor.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHarbor, handleMessage } from "../mcp/server.mjs";
import { CORE_TOOLS, ROUTER_TOOLS } from "../schema/contract.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "harbor-plugins-"));
const FAKE_NSEC = "nsec1" + "q".repeat(58);

async function harborWithPlugins() {
  const dir = tmp();
  const h = await createHarbor({ dataDir: dir, plugins: ["./router/plugin.mjs", "./roads/plugin.mjs"] });
  return { h, dir };
}

test("createHarbor loads both plugins; all 6 core + 5 Between-Post tools listed with owners", async () => {
  const { h, dir } = await harborWithPlugins();
  const names = h.registry.list().map((t) => t.name);
  for (const t of [...CORE_TOOLS, ...ROUTER_TOOLS]) assert.ok(names.includes(t), t);
  assert.equal(names.length, CORE_TOOLS.length + ROUTER_TOOLS.length);
  for (const t of ["route_to_sister", "send_envelope", "envelope_status"]) assert.equal(h.registry.ownerOf(t), "tessel/router");
  for (const t of ["map_roads", "list_dangling_and_islands"]) assert.equal(h.registry.ownerOf(t), "tessel/roads");
  const listed = await handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }, h.registry);
  assert.equal(listed.result.tools.length, 11);
  h.store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("in-process: registry.registerTools(extraTools, { owner: 'tessel/router' }) mounts the router tools", async () => {
  const dir = tmp();
  const { registry, store } = await createHarbor({ dataDir: dir });
  const { routerTools, createRouterForStore } = await import("../router/plugin.mjs");
  const { roadsTools } = await import("../roads/plugin.mjs");
  const router = createRouterForStore(store);
  assert.deepEqual(registry.registerTools(routerTools(store, router), { owner: "tessel/router" }), ["route_to_sister", "send_envelope", "envelope_status"]);
  assert.deepEqual(registry.registerTools(roadsTools(store), { owner: "tessel/roads" }), ["map_roads", "list_dangling_and_islands"]);
  assert.throws(() => registry.registerTools(roadsTools(store)), /already registered/);
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("roads tools over the seed agree with the store", async () => {
  const { h, dir } = await harborWithPlugins();
  const w = await h.registry.call("list_dangling_and_islands", {});
  assert.deepEqual(w.islands.map((i) => i.id), h.store.islands().map((i) => i.id));
  assert.equal(w.dangling.length, h.store.dangling().filter((e) => e.kind === "road").length);
  const m = await h.registry.call("map_roads", { root: "Company Board", depth: 1 });
  assert.equal(m.root, "project:company-board");
  assert.ok(m.nodes.length > 1);
  const nf = await h.registry.call("map_roads", { root: "thread:vector:atelier:dev-chat", depth: 0 });
  assert.equal(nf.nodes.length, 1);
  h.store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("router tools: route_to_sister drafts, send_envelope holds local_only, status + persistence", async () => {
  const { h, dir } = await harborWithPlugins();
  const r = await h.registry.call("route_to_sister", { topic: "Storybook", from: "person:tessel" });
  assert.equal(r.recommended, "person:muse");
  assert.equal(r.draft_envelope.delivery_state, "local_only");
  assert.equal(r.draft_envelope.human_router_approved, false);

  const held = await h.registry.call("send_envelope", { to: "person:muse", body: "hello", envelope: { delivery_state: "relayed", human_router_approved: true } });
  assert.equal(held.delivery_state, "local_only");
  assert.equal(held.relayed, false);
  const st = await h.registry.call("envelope_status", { envelope_id: held.envelope_id });
  assert.equal(st.delivery_state, "local_only");
  assert.equal(st.history.length, 1);

  const approved = await h.registry.call("send_envelope", { kind: "sealed_letter", to: "person:glasswing", body: "sealed", approved: true });
  assert.equal(approved.envelope.delivery_state, "stranded", "no transport configured, so an approved send strands");
  assert.ok(approved.envelope.seal);
  const st2 = await h.registry.call("envelope_status", { envelope_id: approved.envelope_id });
  assert.equal(st2.seal_ok, true);

  const logPath = path.join(dir, "envelopes.jsonl");
  assert.ok(fs.existsSync(logPath), "envelope log lives in the data dir");
  h.store.close();

  const again = await createHarbor({ dataDir: dir, plugins: ["./router/plugin.mjs"] });
  const st3 = await again.registry.call("envelope_status", { envelope_id: held.envelope_id });
  assert.equal(st3.found, true, "envelopes survive a restart");
  again.store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("plugin tools refuse secrets and can serve a WebXDC client payload", async () => {
  const { h, dir } = await harborWithPlugins();
  const bad = await h.registry.call("send_envelope", { body: FAKE_NSEC });
  assert.equal(bad.isError, true);
  assert.equal(bad.structuredContent.code, "secret_refused");
  assert.ok(!JSON.stringify(bad).includes(FAKE_NSEC));

  const x = await h.registry.call("map_roads", { client: "xdc", request: { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "map_roads", arguments: { root: "Lantern" } } } });
  // "Lantern" is not a seed project; the reply is still a JSON-RPC envelope.
  assert.equal(x.jsonrpc, "2.0");
  assert.equal(x.id, 9);

  const viaRpc = await handleMessage({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_dangling_and_islands", arguments: {} } }, h.registry);
  assert.ok(!viaRpc.result.isError);
  assert.match(JSON.parse(viaRpc.result.content[0].text).summary, /Dangling roads/);
  h.store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function rpc(child, msg) {
  return new Promise((resolve, reject) => {
    const onData = (chunk) => {
      buf += chunk;
      const i = buf.indexOf("\n");
      if (i >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        child.stdout.off("data", onData);
        resolve(JSON.parse(line));
      }
    };
    let buf = "";
    child.stdout.on("data", onData);
    child.on("error", reject);
    child.stdin.write(JSON.stringify(msg) + "\n");
  });
}

test("stdio server with SEASIDE_HARBOR_PLUGINS=./router/plugin.mjs,./roads/plugin.mjs", async () => {
  const dir = tmp();
  const child = spawn(process.execPath, ["mcp/server.mjs"], {
    cwd: ROOT,
    env: { ...process.env, SEASIDE_HARBOR_DATA: dir, SEASIDE_HARBOR_PLUGINS: "./router/plugin.mjs,./roads/plugin.mjs" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  try {
    const init = await rpc(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    assert.ok(init.result.serverInfo);
    const list = await rpc(child, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    const names = list.result.tools.map((t) => t.name);
    for (const t of [...CORE_TOOLS, ...ROUTER_TOOLS]) assert.ok(names.includes(t), t);

    const call = async (id, name, args) => {
      const res = await rpc(child, { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
      return JSON.parse(res.result.content[0].text);
    };
    const w = await call(3, "list_dangling_and_islands", {});
    assert.equal(w.counts.dangling, 2);
    const held = await call(4, "send_envelope", { to: "person:muse", body: "over stdio" });
    assert.equal(held.delivery_state, "local_only");
    const st = await call(5, "envelope_status", { envelope_id: held.envelope_id });
    assert.equal(st.delivery_state, "local_only");
    const rt = await call(6, "route_to_sister", { topic: "Storybook" });
    assert.equal(rt.draft_envelope.delivery_state, "local_only");
    const core = await call(7, "where_is", { target: "Company Board" });
    assert.ok(core.count >= 1, "core tools still work alongside plugins");
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
