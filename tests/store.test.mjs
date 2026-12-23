
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openStore, slugify, isCanonicalId, embed, cosine } from "../db/store.mjs";
import { seed } from "../db/seed.mjs";

let dir, store;
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "harbor-store-"));
  store = openStore({ dataDir: dir });
  seed(store);
});
after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test("node:sqlite ships FTS5 and the slug rule matches roads.py", () => {
  assert.equal(store.stats().fts_rows, store.stats().nodes);
  assert.equal(slugify("  Tessel Bridgewick! "), "tessel-bridgewick");
  assert.equal(slugify("ISLANDS Delivery Logbook"), "islands-delivery-logbook");
  assert.ok(isCanonicalId("thread:vector:atelier:dev-chat"));
  assert.ok(isCanonicalId("artifact:storybook:bell-p1"));
  assert.ok(!isCanonicalId("Company Board"));
  assert.ok(!isCanonicalId("place:harbor"));
});

test("nodes follow the shared contract shape", () => {
  const n = store.getNode("project:company-board");
  assert.equal(n.type, "project");
  assert.equal(n.slug, "company-board");
  assert.ok(Array.isArray(n.parents));
  assert.equal(n.by, "person:pandora-dee-fae");
  assert.deepEqual(Object.keys(n.provenance).sort(), ["ref", "source", "ts", "url"]);
  assert.match(n.updated_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  const t = store.getNode("thread:vector:atelier:dev-chat");
  assert.equal(t.slug, "vector:atelier:dev-chat");
  const p = store.getNode("person:tessel");
  assert.deepEqual(Object.keys(p.presence).sort(), ["last_seen", "status", "where"]);
  assert.throws(() => store.upsertNode({ id: "project:Bad Slug", type: "project", name: "x" }), /canonical/);
  assert.throws(() => store.upsertNode({ type: "project", name: "x", state: "sleeping" }), /state/);
});

test("hybrid search fuses BM25 and cosine via RRF", () => {
  const hits = store.search("roads islands dangling");
  assert.ok(hits.length >= 3);
  assert.equal(hits[0].id, "project:company-board");
  for (const h of hits) {
    const expect = (h.kw_rank ? 1 / (60 + h.kw_rank) : 0) + (h.sem_rank ? 1 / (60 + h.sem_rank) : 0);
    assert.ok(Math.abs(h.score - expect) < 1e-5, "RRF score adds both ranks");
  }
  assert.ok(hits.some((h) => h.kw_rank > 0 && h.sem_rank > 0), "some hits come from both rankers");
  for (let i = 1; i < hits.length; i++) assert.ok(hits[i - 1].score >= hits[i].score);
});

test("local vector catches near spellings that keyword prefix search misses", () => {
  const kw = store.search("lighthouze", { mode: "keyword" }).map((n) => n.id);
  const sem = store.search("lighthouze", { mode: "semantic" }).map((n) => n.id);
  const hy = store.search("lighthouze", { mode: "hybrid" }).map((n) => n.id);
  assert.ok(!kw.includes("project:lighthouse-archive"), "keyword search does not match a misspelling");
  assert.equal(sem[0], "project:lighthouse-archive");
  assert.ok(hy.includes("project:lighthouse-archive"));
  const a = embed("glass tower bell");
  assert.ok(cosine(a, embed("glass tower bell")) > 0.999);
  assert.ok(cosine(a, embed("delivery logbook")) < cosine(a, embed("bell in the glass tower")));
});

test("search handles FTS punctuation safely and respects type filters", () => {
  assert.doesNotThrow(() => store.search('"bell" (tower) OR * NEAR/2'));
  const people = store.search("atelier", { type: "person" });
  assert.ok(people.every((n) => n.type === "person"));
});

test("provenance is preserved on nodes and edges", () => {
  const e = store.listEdges({ kind: "road" }).find((x) => x.from_id === "project:company-board" && x.raw_target === "Between Post");
  assert.equal(e.provenance.source, "github");
  assert.equal(e.to_id, "project:between-post");
  assert.equal(e.resolved, true);
  const log = store.readLog();
  assert.ok(log.every((ev, i) => ev.seq === i + 1), "log seq is monotonic");
  assert.ok(log.some((ev) => ev.op === "edge.upsert" && ev.edge.provenance.ref === "company-board:card:company-board"));
});

test("Storybook lineage walks parents[] and parent edges", () => {
  const chain = store.lineageOf("artifact:storybook:bell-motion").map((x) => x.id);
  assert.deepEqual(chain, ["artifact:storybook:bell-p2", "artifact:storybook:bell-p1", "project:storybook"]);
  assert.deepEqual(store.childrenOf("artifact:storybook:bell-p1").map((x) => x.id), ["artifact:storybook:bell-p2"]);
  assert.deepEqual(store.lineageOf("project:seaside-harbor-mcp").map((x) => x.id), ["project:pda-seaside"]);
});

test("dangling edges and islands stay first-class views (roads.py invariants)", () => {
  const dangling = store.dangling();
  assert.deepEqual(dangling.map((d) => d.raw_target).sort(), ["Moonlit Ferry", "Tide Chart"]);
  assert.ok(dangling.every((d) => d.resolved === false && d.to_id === null));
  assert.equal(dangling.find((d) => d.raw_target === "Moonlit Ferry").from_slug, "company-board");
  const islands = store.islands().map((i) => i.slug).sort();
  assert.deepEqual(islands, ["islands-delivery-logbook", "lighthouse-archive"]);
  assert.equal(store.listEdges().length, 37, "dangling edges are never dropped");
});

test("a dangling edge resolves when its target appears, and dangles again if the target goes", () => {
  const d2 = fs.mkdtempSync(path.join(os.tmpdir(), "harbor-reresolve-"));
  const s = openStore({ dataDir: d2 });
  seed(s);
  s.upsertNode({ id: "project:moonlit-ferry", type: "project", name: "Moonlit Ferry", summary: "Night ferry between islands.", provenance: { source: "seaside", ref: "ferry" } });
  const e = s.listEdges({ kind: "road" }).find((x) => x.raw_target === "Moonlit Ferry");
  assert.equal(e.resolved, true);
  assert.equal(e.to_id, "project:moonlit-ferry");
  assert.ok(!s.islands().some((i) => i.slug === "moonlit-ferry"), "ferry now has an inbound road");
  s.deleteNode("project:moonlit-ferry");
  const again = s.dangling().find((d) => d.raw_target === "Moonlit Ferry");
  assert.ok(again && again.to_id === null && again.resolved === false);
  s.close();
  fs.rmSync(d2, { recursive: true, force: true });
});

test("events.jsonl is append-only and the SQLite cache rebuilds from it", () => {
  const d3 = fs.mkdtempSync(path.join(os.tmpdir(), "harbor-rebuild-"));
  const s = openStore({ dataDir: d3 });
  seed(s);
  const logFile = path.join(d3, "events.jsonl");
  const before = fs.readFileSync(logFile, "utf8");
  s.upsertNode({ id: "project:company-board", type: "project", name: "Company Board", summary: "Updated summary after the bell was hung.", state: "active", by: "person:pandora-dee-fae", provenance: { source: "github", ref: "company-board:update", ts: "2026-12-23T05:00:00Z" }, updated_at: "2026-12-23T05:00:00Z" });
  const afterLog = fs.readFileSync(logFile, "utf8");
  assert.ok(afterLog.startsWith(before), "earlier log lines are never rewritten");
  assert.equal(afterLog.trim().split("\n").length, before.trim().split("\n").length + 1);
  const snap = (x) => JSON.stringify({ nodes: x.listNodes(), edges: x.listEdges(), dangling: x.dangling(), islands: x.islands(), search: x.search("roads islands").map((n) => n.id) });
  const expected = snap(s);
  s.close();

  fs.rmSync(path.join(d3, "harbor.db"), { force: true });
  const s2 = openStore({ dataDir: d3 });
  assert.equal(s2.stats().nodes, 0, "fresh db file starts empty");
  const r = s2.rebuildFromJsonl();
  assert.equal(r.events, afterLog.trim().split("\n").length);
  assert.equal(snap(s2), expected);
  assert.equal(s2.getNode("project:company-board").summary, "Updated summary after the bell was hung.");
  assert.equal(fs.readFileSync(logFile, "utf8"), afterLog, "rebuild does not append to the log");
  s2.close();
  fs.rmSync(d3, { recursive: true, force: true });
});

test("what_changed_since is chronological and filterable", () => {
  const all = store.changesSince("2026-12-19T00:00:00Z");
  assert.ok(all.length > 5);
  for (let i = 1; i < all.length; i++) assert.ok(all[i - 1].at <= all[i].at);
  assert.ok(all.every((c) => c.at >= "2026-12-19T00:00:00.000Z"));
  const projects = store.changesSince("2026-12-01T00:00:00Z", { type: "project" });
  assert.ok(projects.length >= 7 && projects.every((c) => c.type === "project"));
  const discord = store.changesSince("2026-12-01T00:00:00Z", { source: "discord" });
  assert.ok(discord.length >= 1 && discord.every((c) => c.provenance.source === "discord"));
  assert.throws(() => store.changesSince("not a date"), /Invalid timestamp/);
});
