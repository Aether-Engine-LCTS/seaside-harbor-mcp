// Bridge between Glasswing's store and the roads functions.
// The store already resolves every edge (to_id / resolved are computed, dangling kept),
// so roads are read from store.listEdges() rather than re-resolved from raw text.

/** Snapshot of the community graph from a store: { nodes, edges }. */
export function graphFromStore(store) {
  if (!store) return { nodes: [], edges: [] };
  if (typeof store.listNodes === "function" && typeof store.listEdges === "function") {
    return { nodes: store.listNodes(), edges: store.listEdges() };
  }
  return { nodes: store.nodes ?? [], edges: store.edges ?? [] };
}

const brief = (n) => (n ? { id: n.id, type: n.type, name: n.name } : null);

function roadView(store) {
  const nodes = store.listNodes();
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const projects = nodes.filter((n) => n.type === "project");
  const roads = store.listEdges({ kind: "road" });
  return { nodes, byId, projects, roads };
}

/**
 * Road Watch built on the store's own helpers: store.dangling() (filtered to road
 * edges) and store.islands(), enriched with the roads.py fields.
 */
export function roadWatchFromStore(store) {
  const { byId } = roadView(store);
  const dangling = store.dangling()
    .filter((e) => e.kind === "road")
    .map((e) => ({
      from_id: e.from_id,
      from_slug: e.from_slug,
      from_name: e.from_name,
      raw_target: e.raw_target,
      target_slug: e.target_slug,
      kind: e.kind,
      provenance: e.provenance ?? null,
    }));
  const islands = store.islands().map((p) => ({ id: p.id, slug: p.slug, name: p.name, state: p.state }));
  void byId;
  const summary =
    (islands.length ? `Islands: ${islands.map((i) => i.name).join(", ")}` : "Islands: none") +
    " · " +
    (dangling.length ? `Dangling roads: ${dangling.map((d) => `${d.from_name} -> ${d.raw_target}`).join(", ")}` : "Dangling roads: none");
  return { dangling, islands, counts: { dangling: dangling.length, islands: islands.length }, summary };
}

const WALK_KINDS = new Set(["road", "parent", "owns"]);

/**
 * Walk the store graph from a root along road / parent / owns edges (either
 * direction) plus parents[] lineage, up to `depth` hops. Uses store.resolve()
 * for the root and store.edgesOf() / lineageOf() for neighbours.
 */
export function mapRoadsFromStore(store, { root, depth = 2 } = {}) {
  const { nodes, byId, roads } = roadView(store);
  const allEdges = store.listEdges();
  const maxDepth = depth === undefined || depth === null || depth === "" ? 2 : Math.max(0, Math.floor(Number(depth)));
  const watch = roadWatchFromStore(store);

  let start = null;
  if (root !== undefined && root !== null && String(root).trim() !== "") {
    const hits = store.resolve(String(root));
    start = hits.length ? byId.get(hits[0].id) ?? hits[0] : null;
    if (!start) return { root, found: false, depth: maxDepth, nodes: [], edges: [], dangling: [], islands: [] };
  }

  const reached = new Map();
  if (!start) {
    for (const n of nodes) reached.set(n.id, 0);
  } else {
    reached.set(start.id, 0);
    let frontier = [start.id];
    for (let d = 1; d <= maxDepth && frontier.length; d++) {
      const next = [];
      for (const id of frontier) {
        const { outbound, inbound } = store.edgesOf(id);
        const neighbours = new Set();
        for (const e of [...outbound, ...inbound]) {
          if (!WALK_KINDS.has(e.kind) || !e.resolved) continue;
          const other = e.from_id === id ? e.to_id : e.from_id;
          if (other && other !== id) neighbours.add(other);
        }
        for (const p of byId.get(id)?.parents ?? []) if (byId.has(p)) neighbours.add(p);
        // children that list this node in parents[]
        for (const n of nodes) if ((n.parents ?? []).includes(id)) neighbours.add(n.id);
        for (const nb of neighbours) {
          if (byId.has(nb) && !reached.has(nb)) {
            reached.set(nb, d);
            next.push(nb);
          }
        }
      }
      frontier = next;
    }
  }

  const outNodes = nodes
    .filter((n) => reached.has(n.id))
    .map((n) => ({
      ...n,
      hops: reached.get(n.id),
      ...(n.type === "project"
        ? { roads: store.roadCount(n.id), island: store.roadCount(n.id).total === 0, owners: store.ownersOf(n.id).map(brief) }
        : {}),
      rooms: store.roomsOf(n.id).map(brief),
    }));
  const edges = allEdges
    .filter((e) => reached.has(e.from_id) && (e.to_id === null ? true : reached.has(e.to_id)))
    .map((e) => ({ ...e, dangling: !e.resolved }));
  const dangling = watch.dangling.filter((d) => reached.has(d.from_id));
  const islands = watch.islands.filter((i) => reached.has(i.id));
  void roads;

  return {
    root: start ? start.id : null,
    found: true,
    depth: start ? maxDepth : null,
    nodes: outNodes,
    edges,
    dangling,
    islands,
  };
}
