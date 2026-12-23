// Tessel's roads slice: roads.py semantics + store-backed map_roads / Road Watch.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { splitRoads, resolveBoardNodes, mapRoads, listDanglingAndIslands, slugify } from "../roads/roads.mjs";
import { mapRoadsFromStore, roadWatchFromStore, graphFromStore } from "../roads/store-graph.mjs";
import { openStore, slugify as storeSlugify } from "../db/store.mjs";
import { seed } from "../db/seed.mjs";

// Same board as company-board/test_roads.py
const ROWS = [
  { name: "Company Board", road: "Lantern" },
  { name: "Lantern", road: "company-board, Ghost Ship" },
  { name: "Tessel on Discord", road: "Company Board, Lantern" },
  { name: "Lonely Sketch", road: "Nowhere Yet" },
  { name: "Self Loop", road: "Self Loop" },
];

let store;
let dir;
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "harbor-roads-"));
  store = openStore({ dataDir: dir });
  seed(store);
});
after(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("slugify matches roads.py and the store", () => {
  assert.equal(slugify("Company Board"), "company-board");
  assert.equal(slugify("Tessel on Discord"), "tessel-on-discord");
  assert.equal(slugify("  Pandora Dee Fae's Box!  "), "pandora-dee-fae-s-box");
  for (const s of ["Company Board", "  Pandora Dee Fae's Box!  ", "!!!", ""]) assert.equal(slugify(s), storeSlugify(s));
});

test("splitRoads: comma-separated, unique by slug, order kept", () => {
  assert.deepEqual(splitRoads("Company Board, lantern, company-board, , Bell"), ["Company Board", "lantern", "Bell"]);
  assert.deepEqual(splitRoads(""), []);
  assert.deepEqual(splitRoads(undefined), []);
});

test("resolveBoardNodes: resolution, inbound, dangling roads, islands (roads.py parity)", () => {
  const board = resolveBoardNodes(ROWS);
  const by = Object.fromEntries(board.rows.map((r) => [r.slug, r]));
  assert.deepEqual(by["company-board"].roads, [{ raw: "Lantern", slug: "lantern", target: "Lantern", resolved: true }]);
  assert.deepEqual(by["lantern"].roads[1], { raw: "Ghost Ship", slug: "ghost-ship", target: null, resolved: false });
  assert.deepEqual(by["company-board"].inbound, ["lantern", "tessel-on-discord"]);
  assert.deepEqual(by["lantern"].inbound, ["company-board", "tessel-on-discord"]);
  assert.equal(by["lonely-sketch"].island, true);
  assert.equal(by["self-loop"].island, true, "a self-road does not connect a card");
  assert.deepEqual(board.islands.map((i) => i.slug), ["lonely-sketch", "self-loop"]);
  assert.deepEqual(board.dangling.map((d) => [d.from_slug, d.raw_target, d.target_slug]), [
    ["lantern", "Ghost Ship", "ghost-ship"],
    ["lonely-sketch", "Nowhere Yet", "nowhere-yet"],
  ]);
  assert.ok(board.dangling.every((d) => d.from_id.startsWith("project:")));
});

test("existing road edges merge with raw road fields without duplicates", () => {
  const board = resolveBoardNodes(
    [{ type: "project", name: "Company Board" }, { type: "project", name: "Lantern", road: "Company Board" }, { type: "person", name: "Muse" }],
    [
      { from_id: "project:company-board", to_id: "project:lantern", kind: "road" },
      { from_id: "project:lantern", raw_target: "company-board", kind: "road" },
      { from_id: "project:lantern", raw_target: "Ghost Ship", kind: "road" },
    ],
  );
  const by = Object.fromEntries(board.rows.map((r) => [r.slug, r]));
  assert.equal(board.rows.length, 2);
  assert.deepEqual(by.lantern.roads.map((e) => e.slug), ["company-board", "ghost-ship"]);
  assert.deepEqual(board.dangling.map((d) => d.raw_target), ["Ghost Ship"]);
});

test("plain-graph mapRoads walks road/parent/owns and respects depth", () => {
  const g = {
    nodes: [...ROWS.map((r) => ({ type: "project", ...r })), { type: "person", name: "Muse" }, { type: "thread", name: "Plan", parents: ["project:company-board"] }],
    edges: [{ from_id: "person:muse", to_id: "project:company-board", kind: "owns" }],
  };
  const m = mapRoads(g, { root: "Company Board", depth: 1 });
  const ids = m.nodes.map((n) => n.id);
  for (const id of ["project:company-board", "project:lantern", "project:tessel-on-discord", "person:muse", "thread:plan"]) assert.ok(ids.includes(id), id);
  assert.deepEqual(mapRoads(g, { root: "nowhere" }).found, false);
  assert.equal(mapRoads(g, { root: "Lantern", depth: 0 }).nodes.length, 1);
});

test("store-backed Road Watch agrees with store.dangling() and store.islands()", () => {
  const w = roadWatchFromStore(store);
  const storeDanglingRoads = store.dangling().filter((e) => e.kind === "road");
  assert.equal(w.dangling.length, storeDanglingRoads.length);
  assert.deepEqual(w.islands.map((i) => i.id), store.islands().map((i) => i.id));
  assert.deepEqual(w.dangling.map((d) => [d.from_name, d.raw_target]), [["Company Board", "Moonlit Ferry"], ["ISLANDS Delivery Logbook", "Tide Chart"]]);
  assert.match(w.summary, /^Islands: .* · Dangling roads: Company Board -> Moonlit Ferry/);

  // and with the pure roads.py port over the same snapshot
  const pure = listDanglingAndIslands(graphFromStore(store));
  assert.deepEqual(pure.islands.map((i) => i.id).sort(), w.islands.map((i) => i.id).sort());
  assert.deepEqual(pure.dangling.map((d) => d.raw_target).sort(), w.dangling.map((d) => d.raw_target).sort());
});

test("store-backed map_roads resolves roots by name, slug and namespaced id", () => {
  const m = mapRoadsFromStore(store, { root: "Company Board", depth: 1 });
  assert.equal(m.found, true);
  assert.equal(m.root, "project:company-board");
  const ids = m.nodes.map((n) => n.id);
  for (const id of ["project:between-post", "project:storybook", "person:pandora-dee-fae", "person:tessel"]) assert.ok(ids.includes(id), id);
  assert.ok(m.dangling.some((d) => d.raw_target === "Moonlit Ferry"));
  const cb = m.nodes.find((n) => n.id === "project:company-board");
  assert.deepEqual(cb.roads, store.roadCount("project:company-board"));

  assert.equal(mapRoadsFromStore(store, { root: "company-board", depth: 0 }).nodes.length, 1);
  const t = mapRoadsFromStore(store, { root: "thread:vector:atelier:dev-chat", depth: 1 });
  assert.equal(t.root, "thread:vector:atelier:dev-chat", "namespaced ids keep ':'");
  assert.ok(!t.nodes.some((n) => n.id === "project:company-board"), "mentions edges are not walked");
  assert.ok(t.nodes.some((n) => n.id === "room:atelier-dev-chat") === false, "lives_in edges are not walked");

  const missing = mapRoadsFromStore(store, { root: "qqzzxxyy nowhere land" });
  // resolve() has a fuzzy fallback; either not found or a low-confidence node, never a crash
  assert.equal(typeof missing.found, "boolean");

  const all = mapRoadsFromStore(store, {});
  assert.equal(all.root, null);
  assert.equal(all.nodes.length, store.listNodes().length);
});
