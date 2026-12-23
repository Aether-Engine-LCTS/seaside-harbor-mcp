
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHarbor, handleMessage } from "../mcp/server.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Minimal newline-delimited JSON-RPC client over a spawned stdio server. */
function startServer(env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harbor-mcp-"));
  const child = spawn(process.execPath, [path.join(ROOT, "mcp", "server.mjs")], {
    cwd: ROOT, env: { ...process.env, SEASIDE_HARBOR_DATA: dir, ...env }, stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = new Map();
  let buf = "";
  const lines = [];
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      lines.push(line);
      const msg = JSON.parse(line);
      const p = pending.get(msg.id);
      if (p) { pending.delete(msg.id); p(msg); }
    }
  });
  let nextId = 1;
  const send = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error("timeout " + method)); } }, 10000).unref();
  });
  const notify = (method, params) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  const raw = (text) => child.stdin.write(text + "\n");
  const stop = () => new Promise((r) => { child.on("exit", r); child.stdin.end(); });
  return { child, dir, send, notify, raw, stop, lines };
}

const parse = (res) => JSON.parse(res.result.content[0].text);

let srv;
before(async () => {
  srv = startServer();
  const init = await srv.send("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
  assert.equal(init.result.serverInfo.name, "seaside-harbor");
  assert.ok(init.result.capabilities.tools);
  srv.notify("notifications/initialized");
});
after(async () => { await srv.stop(); fs.rmSync(srv.dir, { recursive: true, force: true }); });

test("initialize → tools/list exposes Fae's six core tools", async () => {
  const ping = await srv.send("ping");
  assert.deepEqual(ping.result, {});
  const list = await srv.send("tools/list");
  const names = list.result.tools.map((t) => t.name);
  assert.deepEqual(names, ["search_people", "search_projects", "search_threads", "search_links", "where_is", "what_changed_since"]);
  for (const t of list.result.tools) {
    assert.equal(t.inputSchema.type, "object");
    assert.equal(typeof t.description, "string");
    assert.equal(t.handler, undefined);
  }
});

test("tools/call search_people with state and presence filters", async () => {
  const r = parse(await srv.send("tools/call", { name: "search_people", arguments: { query: "bridge roads" } }));
  assert.equal(r.results[0].id, "person:tessel");
  assert.ok(r.results[0].provenance.source);
  const online = parse(await srv.send("tools/call", { name: "search_people", arguments: { presence: "online" } }));
  assert.ok(online.count >= 3 && online.results.every((p) => p.presence.status === "online"));
  const away = parse(await srv.send("tools/call", { name: "search_people", arguments: { presence: "away" } }));
  assert.deepEqual(away.results.map((p) => p.id), ["person:muse"]);
  const bot = parse(await srv.send("tools/call", { name: "search_people", arguments: { presence: "bot-test" } }));
  assert.deepEqual(bot.results.map((p) => p.id), ["person:vectoria"]);
});

test("tools/call search_projects returns owners, rooms, road count, dangling roads, provenance", async () => {
  const r = parse(await srv.send("tools/call", { name: "search_projects", arguments: { query: "company board" } }));
  const cb = r.results[0];
  assert.equal(cb.id, "project:company-board");
  assert.deepEqual(cb.owners.map((o) => o.id).sort(), ["person:pandora-dee-fae", "person:tessel"]);
  assert.ok(cb.active_owner);
  assert.deepEqual(cb.rooms.map((x) => x.id), ["room:atelier-dev-chat"]);
  assert.equal(cb.roads.total, 3);
  assert.equal(cb.island, false);
  assert.deepEqual(cb.dangling_roads, ["Moonlit Ferry"]);
  assert.equal(cb.provenance.source, "github");
  const owned = parse(await srv.send("tools/call", { name: "search_projects", arguments: { owner: "Tessel Bridgewick" } }));
  assert.deepEqual(owned.results.map((p) => p.id).sort(), ["project:between-post", "project:company-board"]);
  const queued = parse(await srv.send("tools/call", { name: "search_projects", arguments: { state: "queued" } }));
  assert.ok(queued.results.every((p) => p.state === "queued"));
  assert.ok(queued.results.find((p) => p.id === "project:islands-delivery-logbook").island);
});

test("tools/call search_threads with source and room filters", async () => {
  const r = parse(await srv.send("tools/call", { name: "search_threads", arguments: { query: "board", source: "vector" } }));
  assert.equal(r.results[0].id, "thread:vector:atelier:dev-chat");
  assert.ok(r.results[0].related.some((x) => x.kind === "mentions" && x.id === "project:company-board"));
  const room = parse(await srv.send("tools/call", { name: "search_threads", arguments: { room: "bot-test" } }));
  assert.deepEqual(room.results.map((t) => t.id), ["thread:vector:bot-test:vectoria-seaside"]);
  const dc = parse(await srv.send("tools/call", { name: "search_threads", arguments: { source: "discord" } }));
  assert.deepEqual(dc.results.map((t) => t.id), ["thread:discord:general:harbor-mcp"]);
});

test("tools/call search_links by node_id, by query, and dangling filter", async () => {
  const byNode = parse(await srv.send("tools/call", { name: "search_links", arguments: { node_id: "Company Board", kind: "road" } }));
  assert.equal(byNode.anchor, "project:company-board");
  assert.equal(byNode.count, 4, "two outbound roads, one dangling outbound road, one inbound road");
  assert.equal(byNode.results.filter((e) => e.dangling).length, 1);
  const dangling = parse(await srv.send("tools/call", { name: "search_links", arguments: { dangling: true } }));
  assert.deepEqual(dangling.results.map((e) => e.raw_target).sort(), ["Moonlit Ferry", "Tide Chart"]);
  assert.ok(dangling.results.every((e) => e.dangling && e.to_id === null));
  const q = parse(await srv.send("tools/call", { name: "search_links", arguments: { query: "tide chart" } }));
  assert.ok(q.results.some((e) => e.raw_target === "Tide Chart" && e.dangling));
  const owns = parse(await srv.send("tools/call", { name: "search_links", arguments: { node_id: "person:tessel", kind: "owns" } }));
  assert.equal(owns.count, 2);
});

test("tools/call where_is answers where X lives and who owns it, with lineage", async () => {
  for (const target of ["Company Board", "company-board", "project:company-board"]) {
    const r = parse(await srv.send("tools/call", { name: "where_is", arguments: { target } }));
    const cb = r.results[0];
    assert.equal(cb.id, "project:company-board");
    assert.deepEqual(cb.rooms.map((x) => x.id), ["room:atelier-dev-chat"]);
    assert.deepEqual(cb.owners.map((o) => o.id).sort(), ["person:pandora-dee-fae", "person:tessel"]);
    assert.match(cb.answer, /lives in Atelier Dev Chat and is owned by/);
  }
  const motion = parse(await srv.send("tools/call", { name: "where_is", arguments: { target: "artifact:storybook:bell-motion" } }));
  assert.deepEqual(motion.results[0].lineage.map((x) => x.id), ["artifact:storybook:bell-p2", "artifact:storybook:bell-p1", "project:storybook"]);
  const multi = parse(await srv.send("tools/call", { name: "where_is", arguments: { target: "between post" } }));
  assert.deepEqual(multi.results.map((x) => x.id).sort(), ["project:between-post", "room:between-post"]);
  const room = multi.results.find((x) => x.type === "room");
  assert.ok(room.members.some((m) => m.id === "project:between-post"));
  const proj = parse(await srv.send("tools/call", { name: "where_is", arguments: { target: "between post", type: "project" } }));
  assert.deepEqual(proj.results.map((x) => x.id), ["project:between-post"]);
  const none = parse(await srv.send("tools/call", { name: "where_is", arguments: { target: "zzqx nonexistent" } }));
  assert.equal(none.count, 0);
  const missing = await srv.send("tools/call", { name: "where_is", arguments: {} });
  assert.equal(missing.result.isError, true);
});

test("tools/call what_changed_since returns a chronological changelog with provenance", async () => {
  const r = parse(await srv.send("tools/call", { name: "what_changed_since", arguments: { since: "2026-12-21T00:00:00Z" } }));
  assert.ok(r.count > 0);
  for (let i = 1; i < r.changes.length; i++) assert.ok(r.changes[i - 1].at <= r.changes[i].at);
  assert.ok(r.changes.every((c) => c.at >= "2026-12-21T00:00:00.000Z" && (c.provenance || c.op === "node.delete")));
  const edges = parse(await srv.send("tools/call", { name: "what_changed_since", arguments: { since: "2026-12-01T00:00:00Z", type: "edge" } }));
  assert.ok(edges.count > 0 && edges.changes.every((c) => c.type === "edge" && c.edge));
  const bad = await srv.send("tools/call", { name: "what_changed_since", arguments: { since: "yesterday-ish" } });
  assert.equal(bad.result.isError, true);
});

test("protocol errors: unknown tool, unknown method, parse error; notifications get no reply", async () => {
  const ut = await srv.send("tools/call", { name: "nope", arguments: {} });
  assert.equal(ut.error.code, -32602);
  const um = await srv.send("resources/list");
  assert.equal(um.error.code, -32601);
  const before = srv.lines.length;
  srv.raw("{not json");
  const pong = await srv.send("ping");
  assert.deepEqual(pong.result, {});
  const slice = srv.lines.slice(before).map((l) => JSON.parse(l));
  assert.ok(slice.some((m) => m.error?.code === -32700));
  const n = srv.lines.length;
  srv.notify("notifications/cancelled", { requestId: 1 });
  await srv.send("ping");
  assert.equal(srv.lines.length, n + 1, "notification produced no response line");
  for (const l of srv.lines) assert.equal(JSON.parse(l).jsonrpc, "2.0");
});

const pluginSource = [
  "export default function register(api) {",
  "  api.registerTools([",
  "    { name: 'list_dangling_and_islands', description: 'roads.py views', inputSchema: { type: 'object', properties: {} },",
  "      handler: (_a, { store }) => ({ dangling: store.dangling().map((d) => d.raw_target), islands: store.islands().map((i) => i.slug) }) },",
  "    { name: 'route_to_sister', description: 'rank sisters', inputSchema: { type: 'object', properties: {} },",
  "      handler: (a, { store }) => ({ candidates: store.ownersOf(a.project ?? 'project:company-board').map((o) => o.id) }) },",
  "  ], { owner: 'tessel/roads' });",
  "}",
  "",
].join("\n");

test("registerTools mounts Tessel-style router/roads tools on the same server", async () => {
  const pdir = fs.mkdtempSync(path.join(os.tmpdir(), "harbor-plugin-"));
  const plugin = path.join(pdir, "router-plugin.mjs");
  fs.writeFileSync(plugin, pluginSource);
  const s = startServer({ SEASIDE_HARBOR_PLUGINS: plugin });
  try {
    await s.send("initialize", { protocolVersion: "2025-06-18" });
    const names = (await s.send("tools/list")).result.tools.map((t) => t.name);
    assert.equal(names.length, 8);
    assert.ok(names.includes("route_to_sister") && names.includes("list_dangling_and_islands"));
    const r = parse(await s.send("tools/call", { name: "list_dangling_and_islands", arguments: {} }));
    assert.deepEqual(r.dangling.sort(), ["Moonlit Ferry", "Tide Chart"]);
    assert.deepEqual(r.islands.sort(), ["islands-delivery-logbook", "lighthouse-archive"]);
    const rr = parse(await s.send("tools/call", { name: "route_to_sister", arguments: {} }));
    assert.deepEqual(rr.candidates.sort(), ["person:pandora-dee-fae", "person:tessel"]);
  } finally {
    await s.stop();
    fs.rmSync(s.dir, { recursive: true, force: true });
    fs.rmSync(pdir, { recursive: true, force: true });
  }
});

test("registerTools rejects clashes with core tools and accepts a name->def map", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harbor-reg-"));
  const h = await createHarbor({ dataDir: dir });
  try {
    assert.throws(() => h.registry.registerTools([{ name: "where_is", handler() {} }]), /already registered/);
    assert.deepEqual(h.registry.registerTools({ map_roads: { description: "walk roads", handler: () => "ok" } }), ["map_roads"]);
    assert.equal(h.registry.ownerOf("map_roads"), "plugin");
    const res = await handleMessage({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "map_roads" } }, h.registry);
    assert.equal(res.result.content[0].text, "ok");
    assert.equal(await handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, h.registry), null);
  } finally {
    h.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
