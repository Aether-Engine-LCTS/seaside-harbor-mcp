// Company Board roads, ported from /workspace/tessel-company-board-roads/roads.py
// with the same slug, split, resolution, dangling and island semantics, then
// extended to the Shared Node / Shared Edge graph.
import { slugify } from "../schema/slug.mjs";
import { normalizeNode } from "../schema/node.mjs";
import { normalizeEdge } from "../schema/edge.mjs";

export { slugify };

/**
 * Split a comma-separated Road: string into unique non-empty names, preserving order.
 * Uniqueness is keyed on slugify(item) (or item.lower() when the slug is empty),
 * exactly like roads.py split_roads.
 */
export function splitRoads(raw) {
  if (Array.isArray(raw)) raw = raw.filter((x) => x !== null && x !== undefined).map(String).join(",");
  const seen = new Set();
  const out = [];
  for (const piece of String(raw || "").split(",")) {
    const item = piece.trim();
    if (!item) continue;
    const key = slugify(item) || item.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

function asGraph(graph) {
  if (Array.isArray(graph)) return { nodes: graph, edges: [] };
  if (graph && typeof graph === "object") {
    return { nodes: graph.nodes ?? graph.rows ?? [], edges: graph.edges ?? [] };
  }
  return { nodes: [], edges: [] };
}

function idSlug(id) {
  if (!id || typeof id !== "string") return "";
  const i = id.indexOf(":");
  return slugify(i >= 0 ? id.slice(i + 1) : id);
}

/**
 * Resolve Company Board roads over Shared Nodes.
 *
 * Road sources per project node, merged in order and de-duplicated by slug:
 *   1. the raw `road` field on the node (string or array)
 *   2. existing `road` edges whose from_id is the project (raw_target, else to_id)
 *
 * Resolution matches roads.py: lowercase name first, then slug.
 * Returns { rows, edges, dangling, islands }.
 */
export function resolveBoardNodes(nodes, edges = []) {
  const projects = (nodes ?? [])
    .map((n) => (typeof n === "string" ? { name: n } : n))
    .map((n) => normalizeNode({ type: "project", ...n }))
    .filter((n) => n.type === "project");

  const bySlug = new Map();
  const byLower = new Map();
  for (const row of projects) {
    const s = slugify(row.name);
    if (!bySlug.has(s)) bySlug.set(s, row);
    byLower.set(row.name.trim().toLowerCase(), s);
  }
  const nodeById = new Map();
  for (const n of nodes ?? []) {
    if (n && typeof n === "object" && n.id) nodeById.set(n.id, n);
  }

  const roadEdgesByFrom = new Map();
  for (const e of edges ?? []) {
    if (!e || typeof e !== "object") continue;
    const kind = (e.kind ?? "road").toLowerCase();
    if (kind !== "road") continue;
    const from = e.from_id ?? e.from;
    if (!from) continue;
    if (!roadEdgesByFrom.has(from)) roadEdgesByFrom.set(from, []);
    roadEdgesByFrom.get(from).push(e);
  }

  const enriched = [];
  const inbound = new Map(projects.map((r) => [slugify(r.name), []]));
  const danglingAll = [];
  const outEdges = [];

  for (const row of projects) {
    const srcSlug = slugify(row.name);
    const srcId = `project:${srcSlug}`;
    const roadEntries = [];
    const rowDangling = [];

    const raws = [...splitRoads(row.road ?? "")];
    for (const e of roadEdgesByFrom.get(srcId) ?? roadEdgesByFrom.get(row.id) ?? []) {
      let raw = e.raw_target ?? e.raw ?? null;
      if (!raw && (e.to_id ?? e.to)) {
        const tid = e.to_id ?? e.to;
        raw = nodeById.get(tid)?.name ?? idSlug(tid);
      }
      if (raw) raws.push(...splitRoads(String(raw)));
    }
    const targets = splitRoads(raws.join(","));

    for (const rawTarget of targets) {
      const candSlug = byLower.get(rawTarget.toLowerCase()) ?? slugify(rawTarget);
      const targetRow = bySlug.get(candSlug);
      let entry;
      if (targetRow !== undefined) {
        entry = { raw: rawTarget, slug: candSlug, target: targetRow.name, resolved: true };
        if (candSlug !== srcSlug) {
          const list = inbound.get(candSlug);
          if (list && !list.includes(srcSlug)) list.push(srcSlug);
        }
        outEdges.push(normalizeEdge({
          from_id: srcId,
          to_id: `project:${candSlug}`,
          raw_target: rawTarget,
          target_slug: candSlug,
          kind: "road",
          resolved: true,
          provenance: row.provenance,
        }));
      } else {
        entry = { raw: rawTarget, slug: candSlug, target: null, resolved: false };
        rowDangling.push(rawTarget);
        danglingAll.push({
          from_id: srcId,
          from_slug: srcSlug,
          from_name: row.name,
          raw_target: rawTarget,
          target_slug: candSlug,
        });
        outEdges.push(normalizeEdge({
          from_id: srcId,
          to_id: null,
          raw_target: rawTarget,
          target_slug: candSlug,
          kind: "road",
          resolved: false,
          provenance: row.provenance,
        }));
      }
      roadEntries.push(entry);
    }

    enriched.push({ ...row, id: srcId, slug: srcSlug, roads: roadEntries, dangling_roads: rowDangling });
  }

  const islands = [];
  for (const item of enriched) {
    const srcSlug = item.slug;
    item.inbound = inbound.get(srcSlug) ?? [];
    const hasOutbound = item.roads.some((e) => e.resolved && e.slug !== srcSlug);
    const hasInbound = item.inbound.length > 0;
    item.island = !(hasOutbound || hasInbound);
    if (item.island) islands.push({ id: item.id, slug: srcSlug, name: item.name });
  }

  return { rows: enriched, edges: outEdges, dangling: danglingAll, islands };
}

const WALK_KINDS = new Set(["road", "parent", "owns"]);

/**
 * Build a normalized community view: nodes, non-road edges as given, and
 * road edges recomputed through resolveBoardNodes so dangling/islands stay
 * consistent with the Company Board semantics.
 */
export function buildCommunityGraph(graph) {
  const { nodes, edges } = asGraph(graph);
  const normNodes = nodes.map((n) => normalizeNode(n));
  const board = resolveBoardNodes(normNodes, edges);
  const boardById = new Map(board.rows.map((r) => [r.id, r]));
  const mergedNodes = normNodes.map((n) => (boardById.has(n.id) ? { ...n, ...boardById.get(n.id) } : n));
  // Projects that exist only as rows are already in normNodes.
  const otherEdges = edges
    .filter((e) => e && typeof e === "object" && (e.kind ?? "road").toLowerCase() !== "road")
    .map((e) => normalizeEdge(e));
  return {
    nodes: mergedNodes,
    edges: [...board.edges, ...otherEdges],
    dangling: board.dangling,
    islands: board.islands,
    board_rows: board.rows,
  };
}

function findNode(nodes, ref) {
  if (!ref) return null;
  const r = String(ref).trim();
  const lower = r.toLowerCase();
  const slug = slugify(r);
  return (
    nodes.find((n) => n.id === r) ??
    nodes.find((n) => n.id.toLowerCase() === lower) ??
    nodes.find((n) => n.name.trim().toLowerCase() === lower) ??
    nodes.find((n) => n.slug === slug) ??
    null
  );
}

/**
 * Walk the community graph from `root` along road/parent/owns edges (both
 * directions, like walking a road either way) up to `depth` hops.
 * Without a root, the whole graph is returned.
 * Returns { root, found, depth, nodes, edges, dangling, islands }.
 */
export function mapRoads(graph, { root, depth = 2 } = {}) {
  const g = buildCommunityGraph(graph);
  const maxDepth = Number.isFinite(depth) ? Math.max(0, Math.floor(depth)) : Infinity;
  const byId = new Map(g.nodes.map((n) => [n.id, n]));

  const adjacency = new Map();
  const link = (a, b) => {
    if (!adjacency.has(a)) adjacency.set(a, new Set());
    adjacency.get(a).add(b);
  };
  for (const e of g.edges) {
    if (!WALK_KINDS.has(e.kind) || !e.resolved || !e.to_id) continue;
    if (!byId.has(e.from_id) || !byId.has(e.to_id)) continue;
    link(e.from_id, e.to_id);
    link(e.to_id, e.from_id);
  }
  // Storybook lineage: parents listed on the node itself.
  for (const n of g.nodes) {
    for (const p of n.parents ?? []) {
      const parent = findNode(g.nodes, p);
      if (parent) {
        link(n.id, parent.id);
        link(parent.id, n.id);
      }
    }
  }

  let start = null;
  if (root !== undefined && root !== null && root !== "") {
    start = findNode(g.nodes, root);
    if (!start) {
      return { root, found: false, depth: maxDepth, nodes: [], edges: [], dangling: [], islands: [] };
    }
  }

  const reached = new Map(); // id -> hop distance
  if (!start) {
    for (const n of g.nodes) reached.set(n.id, 0);
  } else {
    reached.set(start.id, 0);
    let frontier = [start.id];
    for (let d = 1; d <= maxDepth && frontier.length; d++) {
      const next = [];
      for (const id of frontier) {
        for (const nb of adjacency.get(id) ?? []) {
          if (!reached.has(nb)) {
            reached.set(nb, d);
            next.push(nb);
          }
        }
      }
      frontier = next;
    }
  }

  const nodes = g.nodes
    .filter((n) => reached.has(n.id))
    .map((n) => ({ ...n, hops: reached.get(n.id) }));
  const edges = g.edges.filter((e) => reached.has(e.from_id) && (e.to_id === null || reached.has(e.to_id) || !e.resolved));
  const dangling = g.dangling.filter((d) => reached.has(d.from_id));
  const islands = g.islands.filter((i) => reached.has(i.id));

  return {
    root: start ? start.id : null,
    found: true,
    depth: start ? maxDepth : null,
    nodes,
    edges,
    dangling,
    islands,
  };
}

/** Concise summary of every dangling road and isolated island. */
export function listDanglingAndIslands(graph) {
  const g = buildCommunityGraph(graph);
  const dangling = g.dangling.map((d) => ({ ...d }));
  const islands = g.islands.map((i) => ({ ...i }));
  const parts = [];
  parts.push(
    islands.length
      ? `Islands: ${islands.map((i) => i.name).join(", ")}`
      : "Islands: none",
  );
  parts.push(
    dangling.length
      ? `Dangling roads: ${dangling.map((d) => `${d.from_name} -> ${d.raw_target}`).join(", ")}`
      : "Dangling roads: none",
  );
  return {
    dangling,
    islands,
    counts: { dangling: dangling.length, islands: islands.length },
    summary: parts.join(" · "),
  };
}
