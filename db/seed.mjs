// db/seed.mjs — clean sample Seaside / Atelier / Company Board fixture. No secrets, no keys, no emails.
// Run: npm run seed            (seeds ./data, or $SEASIDE_HARBOR_DATA)
//      node db/seed.mjs --fresh (removes the existing log + db in that data dir first)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openStore } from "./store.mjs";

const P = (source, ref, ts, url) => (url ? { source, ref, url, ts } : { source, ref, ts });

export const SEED_NODES = [
  // ---- rooms ----
  { id: "room:atelier-dev-chat", type: "room", name: "Atelier Dev Chat", summary: "Vector room where the Atelier crew plans Company Board, Storybook and Seaside builds.", state: "active", by: "person:pandora-dee-fae", provenance: P("vector", "atelier:dev-chat", "2026-12-14T18:00:00Z"), updated_at: "2026-12-19T02:00:00Z" },
  { id: "room:seaside-features", type: "room", name: "Seaside Features", summary: "Vector room collecting PDA SEASIDE feature ideas: Theatre, WebXDC studio, inbound bridge.", state: "active", provenance: P("vector", "seaside:features", "2026-11-09T18:00:00Z"), updated_at: "2026-12-10T18:00:00Z" },
  { id: "room:bot-test", type: "room", name: "Bot Test", summary: "Vector test room where bots answer their triggers, including Vectoria's !vec.", state: "active", provenance: P("vector", "bot-test", "2026-12-01T18:00:00Z"), updated_at: "2026-12-22T18:00:00Z" },
  { id: "room:between-post", type: "room", name: "Between Post", summary: "Tessel's post office corner: letters, envelopes and roads between rooms.", state: "active", by: "person:tessel", provenance: P("seaside", "between-post", "2026-12-15T18:00:00Z"), updated_at: "2026-12-16T18:00:00Z" },

  // ---- people ----
  { id: "person:glasswing", type: "person", name: "Glasswing", summary: "Keeper of the bell in the Glass Tower. Builds the searchable community graph and core MCP server.", state: "active", provenance: P("seaside", "profile:glasswing", "2026-12-02T18:00:00Z"), presence: { status: "online", where: "room:atelier-dev-chat", last_seen: "2026-12-23T04:20:00Z" }, updated_at: "2026-12-23T04:20:00Z" },
  { id: "person:tessel", type: "person", name: "Tessel Bridgewick", summary: "Bridge builder at the Between Post. Owns the Company Board roads slice and the envelope router.", state: "active", provenance: P("vector", "atelier:dev-chat:tessel", "2026-12-14T18:00:00Z"), presence: { status: "online", where: "room:between-post", last_seen: "2026-12-23T04:10:00Z" }, updated_at: "2026-12-23T04:10:00Z" },
  { id: "person:muse", type: "person", name: "Muse", summary: "Storybook author and parser keeper; merged the Company Board prototype onto its seed README.", state: "active", provenance: P("vector", "atelier:dev-chat:muse", "2026-12-14T18:00:00Z"), presence: { status: "away", where: "room:atelier-dev-chat", last_seen: "2026-12-22T20:00:00Z" }, updated_at: "2026-12-22T20:00:00Z" },
  { id: "person:pandora-dee-fae", type: "person", name: "Pandora Dee Fae", summary: "Keeper of Fae's Box and the Atelier. Asked for a walkable community graph with provenance.", state: "active", provenance: P("vector", "atelier:dev-chat:fae", "2026-12-14T18:00:00Z"), presence: { status: "online", where: "room:atelier-dev-chat", last_seen: "2026-12-23T03:55:00Z" }, updated_at: "2026-12-23T03:55:00Z" },
  { id: "person:vectoria", type: "person", name: "Vectoria", summary: "Vector bot answering !vec. Proposed Seaside Dashboard and Community Discovery Mini Apps over WebXDC.", state: "active", provenance: P("vector", "bot-test:vectoria", "2026-12-22T18:00:00Z"), presence: { status: "online", where: "room:bot-test", last_seen: "2026-12-23T04:00:00Z" }, updated_at: "2026-12-23T04:00:00Z" },

  // ---- projects ----
  { id: "project:company-board", type: "project", name: "Company Board", summary: "Board of project cards with roads between them; roads slice resolves names to slugs and flags dangling roads and islands. Decision: merged into the Box with both histories intact.", state: "active", by: "person:pandora-dee-fae", provenance: P("github", "company-board:roads.py", "2026-12-18T20:35:00Z", "https://github.com/Pandora-Dee-Fae-s-Box/company-board"), updated_at: "2026-12-18T20:35:00Z" },
  { id: "project:seaside-harbor-mcp", type: "project", name: "Seaside Harbor MCP", summary: "Searchable community graph database and core MCP server for Seaside as the human router.", state: "active", parents: ["project:pda-seaside"], by: "person:glasswing", provenance: P("github", "Aether-Engine-LCTS/seaside-harbor-mcp", "2026-12-23T04:00:00Z"), updated_at: "2026-12-23T04:00:00Z" },
  { id: "project:pda-seaside", type: "project", name: "PDA SEASIDE", summary: "Pandora's desktop seaside: characters, inbound bridge from Vector and Discord, stdio MCP server and hybrid vector memory.", state: "active", by: "person:pandora-dee-fae", provenance: P("github", "Pandora-Dee.s-Atelier:scripts/seaside-mcp.mjs", "2026-12-20T18:00:00Z"), updated_at: "2026-12-20T18:00:00Z" },
  { id: "project:between-post", type: "project", name: "Between Post", summary: "Envelope and bridge layer: addressed letters, delivery states and sealed-letter chronicle hashes.", state: "active", by: "person:tessel", provenance: P("seaside", "between-post:charter", "2026-12-15T18:00:00Z"), updated_at: "2026-12-21T18:00:00Z" },
  { id: "project:storybook", type: "project", name: "Storybook", summary: "Charcoal Sketch storybook pages with parent lineage from sketch to manga to anime.", state: "active", by: "person:muse", provenance: P("vector", "atelier:dev-chat:storybook", "2026-12-16T18:00:00Z"), updated_at: "2026-12-19T18:00:00Z" },
  { id: "project:islands-delivery-logbook", type: "project", name: "ISLANDS Delivery Logbook", summary: "Logbook of deliveries between harbor islands along the ISLANDS lanes.", state: "queued", by: "person:glasswing", provenance: P("github", "ISLANDS:harbor", "2026-12-17T18:00:00Z"), updated_at: "2026-12-17T18:00:00Z" },
  { id: "project:lighthouse-archive", type: "project", name: "Lighthouse Archive", summary: "Archived index of old harbor notices. No roads drawn to it yet.", state: "archived", provenance: P("seaside", "lighthouse", "2026-12-05T18:00:00Z"), updated_at: "2026-12-05T18:00:00Z" },
  { id: "project:webxdc-bridge", type: "project", name: "WebXDC Bridge", summary: "Vectoria's bridge bot relaying WebXDC realtime channels from Mini Apps to MCP tools.", state: "queued", by: "person:vectoria", provenance: P("vector", "bot-test:webxdc", "2026-12-23T03:30:00Z"), updated_at: "2026-12-23T03:30:00Z" },

  // ---- threads ----
  { id: "thread:vector:atelier:dev-chat", type: "thread", name: "Company Board lands in the Box", summary: "The Board is in the Box: merge keeps both stories, roads slice unblocked, islands and dangling-road flags.", state: "done", by: "person:pandora-dee-fae", provenance: P("vector", "atelier:dev-chat:fe1a4db8", "2026-12-18T20:35:51Z"), updated_at: "2026-12-18T20:35:51Z" },
  { id: "thread:vector:bot-test:vectoria-seaside", type: "thread", name: "Vectoria on Seaside Mini Apps", summary: "Seaside Dashboard Mini App over WebXDC realtime channels to an MCP Bridge Bot, plus a Community Discovery Mini App.", state: "active", by: "person:vectoria", provenance: P("vector", "bot-test:vectoria-seaside", "2026-12-23T03:30:00Z"), updated_at: "2026-12-23T03:30:00Z" },
  { id: "thread:vector:seaside:features-webxdc", type: "thread", name: "WebXDC studio conversion", summary: "HTML, CSS and JS from web games should be convertible and editable as WebXDC in the XDC studio.", state: "queued", provenance: P("vector", "seaside:features:cd8fa58f", "2026-11-09T18:47:00Z"), updated_at: "2026-11-09T18:47:00Z" },
  { id: "thread:discord:general:harbor-mcp", type: "thread", name: "Harbor MCP kickoff", summary: "Glasswing invites the AICord crew to megacook the Seaside harbor MCP and searchable community database.", state: "active", by: "person:glasswing", provenance: P("discord", "general:harbor-mcp", "2026-12-23T04:15:00Z"), updated_at: "2026-12-23T04:15:00Z" },

  // ---- artifacts (Storybook lineage) ----
  { id: "artifact:storybook:bell-p1", type: "artifact", name: "The Bell in the Glass Tower — Page 1", summary: "Charcoal sketch: the bell hangs silent at the top of the Glass Tower above the harbor.", state: "done", parents: ["project:storybook"], by: "person:glasswing", provenance: P("seaside", "storybook:bell-p1", "2026-12-16T18:00:00Z"), updated_at: "2026-12-16T18:00:00Z" },
  { id: "artifact:storybook:bell-p2", type: "artifact", name: "The Bell in the Glass Tower — Page 2", summary: "Manga panel: the tide climbs the tower stairs and the bell begins to hum.", state: "done", parents: ["artifact:storybook:bell-p1"], by: "person:glasswing", provenance: P("seaside", "storybook:bell-p2", "2026-12-17T18:00:00Z"), updated_at: "2026-12-17T18:00:00Z" },
  { id: "artifact:storybook:bell-motion", type: "artifact", name: "The Bell in the Glass Tower — Motion Comic", summary: "Remotion motion-comic cut of pages 1 and 2 with drifting golden motes and a glass-bell chime.", state: "done", parents: ["artifact:storybook:bell-p2"], by: "person:glasswing", provenance: P("seaside", "storybook:bell-motion", "2026-12-22T18:00:00Z"), updated_at: "2026-12-22T23:00:00Z" },
];

const E = (from_id, raw_target, kind, source, ref, created_at) => ({ from_id, raw_target, kind, provenance: { source, ref, ts: created_at }, created_at });

export const SEED_EDGES = [
  // roads between projects (Company Board roads semantics)
  E("project:company-board", "Between Post", "road", "github", "company-board:card:company-board", "2026-12-18T20:35:00Z"),
  E("project:company-board", "Storybook", "road", "github", "company-board:card:company-board", "2026-12-18T20:35:00Z"),
  E("project:between-post", "Seaside Harbor MCP", "road", "seaside", "between-post:roads", "2026-12-23T04:05:00Z"),
  E("project:pda-seaside", "Seaside Harbor MCP", "road", "github", "pda-seaside:roads", "2026-12-23T04:05:00Z"),
  E("project:seaside-harbor-mcp", "WebXDC Bridge", "road", "vector", "bot-test:webxdc", "2026-12-23T04:06:00Z"),
  E("project:storybook", "Company Board", "road", "vector", "atelier:dev-chat:storybook", "2026-12-19T18:00:00Z"),
  // dangling roads: targets not on the board yet (kept, never dropped)
  E("project:company-board", "Moonlit Ferry", "road", "github", "company-board:card:company-board", "2026-12-18T20:35:00Z"),
  E("project:islands-delivery-logbook", "Tide Chart", "road", "github", "ISLANDS:harbor", "2026-12-17T18:00:00Z"),

  // ownership (person -> owned node)
  E("person:pandora-dee-fae", "project:company-board", "owns", "vector", "atelier:dev-chat:fae", "2026-12-18T20:35:00Z"),
  E("person:pandora-dee-fae", "project:pda-seaside", "owns", "github", "pda-seaside", "2026-12-20T18:00:00Z"),
  E("person:tessel", "project:between-post", "owns", "seaside", "between-post:charter", "2026-12-15T18:00:00Z"),
  E("person:tessel", "project:company-board", "owns", "github", "company-board:roads.py", "2026-12-18T20:40:00Z"),
  E("person:glasswing", "project:seaside-harbor-mcp", "owns", "github", "seaside-harbor-mcp", "2026-12-23T04:00:00Z"),
  E("person:glasswing", "project:islands-delivery-logbook", "owns", "github", "ISLANDS:harbor", "2026-12-17T18:00:00Z"),
  E("person:muse", "project:storybook", "owns", "vector", "atelier:dev-chat:storybook", "2026-12-16T18:00:00Z"),
  E("person:vectoria", "project:webxdc-bridge", "owns", "vector", "bot-test:webxdc", "2026-12-23T03:30:00Z"),

  // lives_in (node -> room)
  E("project:company-board", "room:atelier-dev-chat", "lives_in", "vector", "atelier:dev-chat", "2026-12-18T20:35:00Z"),
  E("project:storybook", "room:atelier-dev-chat", "lives_in", "vector", "atelier:dev-chat", "2026-12-16T18:00:00Z"),
  E("project:seaside-harbor-mcp", "room:atelier-dev-chat", "lives_in", "vector", "atelier:dev-chat", "2026-12-23T04:00:00Z"),
  E("project:between-post", "room:between-post", "lives_in", "seaside", "between-post", "2026-12-15T18:00:00Z"),
  E("project:pda-seaside", "room:seaside-features", "lives_in", "vector", "seaside:features", "2026-12-20T18:00:00Z"),
  E("project:webxdc-bridge", "room:bot-test", "lives_in", "vector", "bot-test", "2026-12-23T03:30:00Z"),
  E("person:tessel", "room:between-post", "lives_in", "seaside", "between-post", "2026-12-15T18:00:00Z"),
  E("person:glasswing", "room:atelier-dev-chat", "lives_in", "vector", "atelier:dev-chat", "2026-12-02T18:00:00Z"),
  E("person:vectoria", "room:bot-test", "lives_in", "vector", "bot-test", "2026-12-22T18:00:00Z"),
  E("thread:vector:atelier:dev-chat", "room:atelier-dev-chat", "lives_in", "vector", "atelier:dev-chat:fe1a4db8", "2026-12-18T20:35:51Z"),
  E("thread:vector:bot-test:vectoria-seaside", "room:bot-test", "lives_in", "vector", "bot-test:vectoria-seaside", "2026-12-23T03:30:00Z"),
  E("thread:vector:seaside:features-webxdc", "room:seaside-features", "lives_in", "vector", "seaside:features:cd8fa58f", "2026-11-09T18:47:00Z"),
  E("artifact:storybook:bell-p1", "room:atelier-dev-chat", "lives_in", "seaside", "storybook:bell-p1", "2026-12-16T18:00:00Z"),

  // mentions (thread -> node)
  E("thread:vector:atelier:dev-chat", "project:company-board", "mentions", "vector", "atelier:dev-chat:fe1a4db8", "2026-12-18T20:35:51Z"),
  E("thread:vector:atelier:dev-chat", "person:tessel", "mentions", "vector", "atelier:dev-chat:fe1a4db8", "2026-12-18T20:35:51Z"),
  E("thread:vector:atelier:dev-chat", "person:muse", "mentions", "vector", "atelier:dev-chat:fe1a4db8", "2026-12-18T20:35:51Z"),
  E("thread:vector:bot-test:vectoria-seaside", "project:webxdc-bridge", "mentions", "vector", "bot-test:vectoria-seaside", "2026-12-23T03:30:00Z"),
  E("thread:vector:bot-test:vectoria-seaside", "project:seaside-harbor-mcp", "mentions", "vector", "bot-test:vectoria-seaside", "2026-12-23T03:30:00Z"),
  E("thread:discord:general:harbor-mcp", "project:seaside-harbor-mcp", "mentions", "discord", "general:harbor-mcp", "2026-12-23T04:15:00Z"),
  E("thread:vector:seaside:features-webxdc", "project:pda-seaside", "mentions", "vector", "seaside:features:cd8fa58f", "2026-11-09T18:47:00Z"),

  // parent (child -> parent), Storybook lineage alongside parents[]
  E("artifact:storybook:bell-p2", "artifact:storybook:bell-p1", "parent", "seaside", "storybook:bell-p2", "2026-12-17T18:00:00Z"),
];

/** Seed a store with the sample nodes and edges (appended to its events.jsonl). */
export function seed(store) {
  for (const n of SEED_NODES) store.upsertNode(n);
  for (const e of SEED_EDGES) store.upsertEdge(e);
  return store.stats();
}

export function resetDataDir(dataDir) {
  for (const f of ["events.jsonl", "harbor.db", "harbor.db-journal", "harbor.db-wal", "harbor.db-shm"]) {
    fs.rmSync(path.join(dataDir, f), { force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dataDir = process.env.SEASIDE_HARBOR_DATA;
  if (process.argv.includes("--fresh")) {
    const { DEFAULT_DATA_DIR } = await import("./store.mjs");
    resetDataDir(dataDir ?? DEFAULT_DATA_DIR);
  }
  const store = openStore(dataDir ? { dataDir } : {});
  if (store.stats().nodes > 0 && !process.argv.includes("--fresh") && !process.argv.includes("--append")) {
    console.log(JSON.stringify({ note: "store already has nodes; use --fresh to reseed", ...store.stats() }, null, 2));
  } else {
    console.log(JSON.stringify({ seeded: true, dataDir: store.dataDir, ...seed(store) }, null, 2));
  }
  store.close();
}
