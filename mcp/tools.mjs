// mcp/tools.mjs — Fae's six core community-graph tools + the registerTools() plugin hook.
//
// A tool is { name, description, inputSchema, handler(args, ctx), annotations? }.
// handler returns any JSON-serializable value (sent as pretty JSON text) or a full MCP result
// { content: [...], isError? }. ctx = { store }.

import { NODE_TYPES, NODE_STATES, EDGE_KINDS, SOURCES, toIsoUtc } from "../db/store.mjs";

const str = (description, extra = {}) => ({ type: "string", description, ...extra });
const int = (description) => ({ type: "integer", description, minimum: 1, maximum: 100 });

const brief = (n) => n && ({ id: n.id, type: n.type, name: n.name, state: n.state });
const hit = (n) => ({
  id: n.id, type: n.type, slug: n.slug, name: n.name, summary: n.summary, state: n.state,
  by: n.by, provenance: n.provenance, updated_at: n.updated_at,
  ...(n.presence ? { presence: n.presence } : {}),
  score: n.score, kw_rank: n.kw_rank, sem_rank: n.sem_rank, cosine: n.cosine,
});

function related(store, id) {
  const { outbound, inbound } = store.edgesOf(id);
  const rel = [];
  for (const e of outbound) rel.push({ direction: "out", kind: e.kind, id: e.to_id, raw_target: e.raw_target, resolved: e.resolved, node: e.to_id ? brief(store.getNode(e.to_id)) : null });
  for (const e of inbound) rel.push({ direction: "in", kind: e.kind, id: e.from_id, resolved: e.resolved, node: brief(store.getNode(e.from_id)) });
  return rel;
}

const roomMatches = (store, id, room) => {
  if (!room) return true;
  const r = String(room).toLowerCase();
  return store.roomsOf(id).some((x) => x.id.toLowerCase() === r || x.slug.toLowerCase() === r || x.slug.toLowerCase().endsWith(":" + r) || x.name.toLowerCase() === r);
};

export const CORE_TOOL_DEFS = [
  {
    name: "search_people",
    description: "Hybrid search (FTS5 BM25 + local vector cosine, fused by reciprocal rank) over people in the Seaside community graph. Optional state and presence filters. Returns provenance and presence.",
    inputSchema: {
      type: "object",
      properties: {
        query: str("Words to look for (name, role, summary). Empty lists people."),
        state: str("Filter by node state.", { enum: NODE_STATES }),
        presence: str("Filter by presence: a status (online|away|offline...) or a place substring (room id, slug or name)."),
        limit: int("Max results (default 10)."),
      },
    },
    annotations: { readOnlyHint: true },
    handler(a, { store }) {
      let hits = store.search(a.query ?? "", { type: "person", state: a.state, limit: a.presence ? 100 : a.limit });
      if (a.presence) {
        const p = String(a.presence).toLowerCase();
        hits = hits.filter((n) => n.presence && (n.presence.status.toLowerCase() === p || n.presence.where.toLowerCase().includes(p)));
        hits = hits.slice(0, Number(a.limit) || 10);
      }
      return { tool: "search_people", query: a.query ?? "", count: hits.length, results: hits.map(hit) };
    },
  },
  {
    name: "search_projects",
    description: "Hybrid search over projects. Each result carries its active owners, last decision/summary, rooms it lives in, resolved road count, island flag, dangling roads and provenance.",
    inputSchema: {
      type: "object",
      properties: {
        query: str("Words to look for. Empty lists projects."),
        state: str("Filter by node state.", { enum: NODE_STATES }),
        owner: str("Filter by owner: person id, slug or name."),
        limit: int("Max results (default 10)."),
      },
    },
    annotations: { readOnlyHint: true },
    handler(a, { store }) {
      let ownerIds = null;
      if (a.owner) ownerIds = new Set(store.resolve(a.owner, { type: "person" }).map((p) => p.id));
      let hits = store.search(a.query ?? "", { type: "project", state: a.state, limit: ownerIds ? 100 : a.limit });
      const enrich = (n) => {
        const owners = store.ownersOf(n.id);
        const dangling = store.edgesOf(n.id).outbound.filter((e) => e.kind === "road" && !e.resolved).map((e) => e.raw_target);
        const roads = store.roadCount(n.id);
        return {
          ...hit(n),
          owners: owners.map((o) => ({ id: o.id, name: o.name, presence: o.presence ?? null })),
          active_owner: owners.find((o) => o.state === "active")?.id ?? owners[0]?.id ?? n.by ?? null,
          last_decision: n.summary,
          rooms: store.roomsOf(n.id).map(brief),
          roads,
          island: roads.total === 0,
          dangling_roads: dangling,
          parents: n.parents,
        };
      };
      let results = hits.map(enrich);
      if (ownerIds) results = results.filter((r) => r.owners.some((o) => ownerIds.has(o.id))).slice(0, Number(a.limit) || 10);
      return { tool: "search_projects", query: a.query ?? "", count: results.length, results };
    },
  },
  {
    name: "search_threads",
    description: "Hybrid search over conversation threads from Vector, Discord, GitHub, Seaside or WebXDC. Optional source and room filters. Returns provenance and related nodes (mentions, rooms, authors).",
    inputSchema: {
      type: "object",
      properties: {
        query: str("Words to look for. Empty lists threads."),
        source: str("Filter by provenance source.", { enum: SOURCES }),
        room: str("Filter by room id, slug or name the thread lives in."),
        state: str("Filter by node state.", { enum: NODE_STATES }),
        limit: int("Max results (default 10)."),
      },
    },
    annotations: { readOnlyHint: true },
    handler(a, { store }) {
      const wide = a.room ? 100 : a.limit;
      let hits = store.search(a.query ?? "", { type: "thread", state: a.state, source: a.source, limit: wide });
      if (a.room) hits = hits.filter((n) => roomMatches(store, n.id, a.room)).slice(0, Number(a.limit) || 10);
      return {
        tool: "search_threads", query: a.query ?? "", count: hits.length,
        results: hits.map((n) => ({ ...hit(n), rooms: store.roomsOf(n.id).map(brief), related: related(store, n.id) })),
      };
    },
  },
  {
    name: "search_links",
    description: "List edges/roads touching a node (node_id) or matching a query (raw target, slug, or nodes matching the words). Optional kind and dangling filters. Dangling links (resolved: false) are kept and flagged.",
    inputSchema: {
      type: "object",
      properties: {
        query: str("Words to match against link targets or linked nodes."),
        node_id: str("Canonical node id (or name/slug) whose links to list."),
        kind: str("Filter by edge kind.", { enum: EDGE_KINDS }),
        dangling: { type: "boolean", description: "true = only dangling (unresolved) links, false = only resolved links." },
        limit: int("Max results (default 50)."),
      },
    },
    annotations: { readOnlyHint: true },
    handler(a, { store }) {
      const dangling = typeof a.dangling === "boolean" ? a.dangling : undefined;
      let edges;
      let anchor = null;
      if (a.node_id) {
        const found = store.resolve(a.node_id);
        if (!found.length) return { tool: "search_links", node_id: a.node_id, count: 0, results: [], note: "no node matches node_id" };
        anchor = found[0].id;
        edges = store.listEdges({ kind: a.kind, dangling, node_id: anchor });
        if (a.query) {
          const q = String(a.query).toLowerCase();
          edges = edges.filter((e) => e.raw_target.toLowerCase().includes(q) || e.target_slug.includes(q) || (e.to_id ?? "").includes(q) || e.from_id.includes(q));
        }
      } else {
        edges = store.listEdges({ kind: a.kind, dangling });
        if (a.query) {
          const q = String(a.query).toLowerCase();
          const ids = new Set(store.search(a.query, { limit: 50 }).map((n) => n.id));
          edges = edges.filter((e) => e.raw_target.toLowerCase().includes(q) || e.target_slug.includes(q.replace(/\s+/g, "-")) || ids.has(e.from_id) || (e.to_id && ids.has(e.to_id)));
        }
      }
      const limit = Number(a.limit) || 50;
      const results = edges.slice(0, limit).map((e) => ({
        ...e,
        from: brief(store.getNode(e.from_id)),
        to: e.to_id ? brief(store.getNode(e.to_id)) : null,
        dangling: !e.resolved,
      }));
      return { tool: "search_links", anchor, query: a.query ?? "", count: results.length, results };
    },
  },
  {
    name: "where_is",
    description: "Where does X live and who owns it? Give a name, slug or canonical id. Returns matching nodes with rooms, owners, provenance, Storybook lineage (parents) and children.",
    inputSchema: {
      type: "object",
      properties: {
        target: str("Name, slug or canonical id, e.g. 'Company Board', 'company-board', 'project:company-board'."),
        type: str("Restrict to one node type.", { enum: NODE_TYPES }),
      },
      required: ["target"],
    },
    annotations: { readOnlyHint: true },
    handler(a, { store }) {
      if (!a.target) throw new Error("where_is needs 'target'");
      const matches = store.resolve(a.target, { type: a.type }).slice(0, 5);
      const results = matches.map((m) => {
        const n = store.getNode(m.id);
        const owners = store.ownersOf(n.id);
        const rooms = store.roomsOf(n.id);
        const members = n.type === "room"
          ? store.edgesOf(n.id).inbound.filter((e) => e.kind === "lives_in").map((e) => brief(store.getNode(e.from_id))).filter(Boolean)
          : undefined;
        const answer = n.type === "room"
          ? n.name + " is a room; " + (members?.length ?? 0) + " node(s) live here."
          : n.name + " lives in " + (rooms.length ? rooms.map((r) => r.name).join(", ") : "no recorded room") +
            " and is owned by " + (owners.length ? owners.map((o) => o.name).join(", ") : n.by ? n.by : "no recorded owner") + ".";
        return {
          ...brief(n), slug: n.slug, summary: n.summary, by: n.by,
          answer,
          rooms: rooms.map(brief),
          owners: owners.map((o) => ({ id: o.id, name: o.name, presence: o.presence ?? null })),
          presence: n.presence ?? null,
          provenance: n.provenance,
          lineage: store.lineageOf(n.id),
          children: store.childrenOf(n.id).map(brief),
          roads: n.type === "project" ? store.roadCount(n.id) : undefined,
          ...(members ? { members } : {}),
          updated_at: n.updated_at,
          match_score: m.score ?? null,
        };
      });
      return { tool: "where_is", target: a.target, count: results.length, results, ...(results.length ? {} : { note: "nothing in the harbor matches" }) };
    },
  },
  {
    name: "what_changed_since",
    description: "Chronological changelog from the append-only event log since an ISO-8601 timestamp (inclusive), with provenance. Optional type (person|project|thread|artifact|room|edge) and source filters.",
    inputSchema: {
      type: "object",
      properties: {
        since: str("ISO-8601 timestamp, e.g. 2026-12-20T00:00:00Z."),
        type: str("Filter by node type, or 'edge' for link changes.", { enum: [...NODE_TYPES, "edge"] }),
        source: str("Filter by provenance source.", { enum: SOURCES }),
        limit: int("Max entries (default all)."),
      },
      required: ["since"],
    },
    annotations: { readOnlyHint: true },
    handler(a, { store }) {
      if (!a.since) throw new Error("what_changed_since needs 'since' (ISO-8601)");
      const since = toIsoUtc(a.since);
      const changes = store.changesSince(since, { type: a.type, source: a.source, limit: a.limit });
      return { tool: "what_changed_since", since, count: changes.length, changes };
    },
  },
];

/**
 * Create a tool registry bound to a store. Core tools are registered first; plugins add more.
 *
 *   const registry = createToolRegistry(store);
 *   registry.registerTools([{ name, description, inputSchema, handler(args, ctx) }]);
 */
export function createToolRegistry(store, { core = CORE_TOOL_DEFS } = {}) {
  const tools = new Map();
  const owners = new Map();

  function add(def, owner) {
    if (!def || typeof def.name !== "string" || !def.name) throw new Error("tool needs a name");
    if (typeof def.handler !== "function") throw new Error("tool " + def.name + " needs a handler(args, ctx)");
    if (tools.has(def.name)) throw new Error("tool already registered: " + def.name + " (by " + owners.get(def.name) + ")");
    tools.set(def.name, {
      name: def.name,
      description: def.description ?? "",
      inputSchema: def.inputSchema ?? { type: "object", properties: {} },
      ...(def.annotations ? { annotations: def.annotations } : {}),
      handler: def.handler,
    });
    owners.set(def.name, owner);
  }
  for (const t of core) add(t, "core");

  const registry = {
    store,
    /**
     * Mount extra tools (e.g. Tessel's route_to_sister, send_envelope, envelope_status, map_roads,
     * list_dangling_and_islands). Accepts an array of tool defs or a map { name: def }.
     * Returns the list of registered names. Throws on a name clash; nothing is half-registered.
     */
    registerTools(extraTools, { owner = "plugin" } = {}) {
      const list = Array.isArray(extraTools)
        ? extraTools
        : Object.entries(extraTools ?? {}).map(([name, def]) => ({ name, ...def }));
      for (const t of list) {
        if (tools.has(t?.name)) throw new Error("tool already registered: " + t.name + " (by " + owners.get(t.name) + ")");
        if (typeof t?.handler !== "function") throw new Error("tool " + t?.name + " needs a handler(args, ctx)");
      }
      for (const t of list) add(t, owner);
      return list.map((t) => t.name);
    },
    list: () => [...tools.values()].map(({ handler, ...pub }) => pub),
    has: (name) => tools.has(name),
    ownerOf: (name) => owners.get(name) ?? null,
    async call(name, args = {}) {
      const t = tools.get(name);
      if (!t) throw new Error("No tool called " + name + ".");
      return t.handler(args ?? {}, { store, registry });
    },
  };
  return registry;
}
