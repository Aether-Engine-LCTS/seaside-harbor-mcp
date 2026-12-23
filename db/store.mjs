// db/store.mjs — Seaside harbor community graph store.
// Plain Node ESM + built-in node:sqlite (FTS5). Zero dependencies.
//
// Source of truth: append-only events.jsonl. SQLite (nodes, nodes_fts, node_vectors, edges) is a
// rebuildable cache: delete it and call rebuildFromJsonl().
//
// Shared contract (Tessel Bridgewick / Pandora Dee Fae / Glasswing):
//   node: id "type:slug", type person|project|thread|artifact|room, slug, name, summary,
//         state active|queued|blocked|archived|done, parents string[], by "person:<slug>",
//         provenance { source vector|discord|github|seaside|xdc, ref, url?, ts },
//         presence? { status, where, last_seen }, updated_at ISO-8601 UTC
//   edge: from_id, to_id (null if dangling), raw_target, target_slug,
//         kind road|parent|mentions|owns|lives_in, resolved bool, provenance, created_at

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

export const NODE_TYPES = ["person", "project", "thread", "artifact", "room"];
export const NODE_STATES = ["active", "queued", "blocked", "archived", "done"];
export const EDGE_KINDS = ["road", "parent", "mentions", "owns", "lives_in"];
export const SOURCES = ["vector", "discord", "github", "seaside", "xdc"];
export const RRF_K = 60;
export const VECTOR_DIM = 512;
export const CONTRACT_VERSION = "seaside-harbor/1";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_DATA_DIR = path.join(HERE, "..", "data");

// ---------- helpers ----------

/** Lowercase kebab slug, same rule as company-board/roads.py: [^a-z0-9]+ -> "-", trimmed. */
export function slugify(name) {
  return String(name ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

export function makeId(type, slug) {
  return type + ":" + slug;
}

export function splitId(id) {
  const s = String(id ?? "");
  const i = s.indexOf(":");
  if (i < 0) return { type: null, slug: s };
  return { type: s.slice(0, i), slug: s.slice(i + 1) };
}

/** Canonical id "type:slug". Slugs may carry ":" segments, e.g. thread:vector:atelier:dev-chat. */
export function isCanonicalId(id) {
  const { type, slug } = splitId(id);
  return NODE_TYPES.includes(type) && /^[a-z0-9]+(?:[-:][a-z0-9]+)*$/.test(slug);
}

export function toIsoUtc(ts) {
  if (ts == null || ts === "") return null;
  const d = ts instanceof Date ? ts : new Date(typeof ts === "number" ? ts : String(ts));
  if (Number.isNaN(d.getTime())) throw new Error("Invalid timestamp: " + ts);
  return d.toISOString();
}

const nowIso = () => new Date().toISOString();
const json = (v) => (v == null ? null : JSON.stringify(v));
const unjson = (s, fallback = null) => {
  if (s == null || s === "") return fallback;
  try { return JSON.parse(s); } catch { return fallback; }
};

// ---------- local vectors: hashed tokens + char trigrams (no external embedding API) ----------

const STOP = new Set("the and for are but not you your with this that what when where which who will would could should have has had was were been from they them their there here then than into about just also very some any all can its our out".split(" "));

export function tokens(s) {
  return (String(s ?? "").toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [])
    .filter((w) => !STOP.has(w))
    .map((w) => (w.length > 4 ? w.replace(/(ing|ed|es|s)$/, "") : w));
}

function fnv1a(str, seed = 0x811c9dc5) {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** Hashed bag of stemmed tokens (weight 2) + character trigrams (weight 1), L2-normalized. */
export function embed(text, dim = VECTOR_DIM) {
  const v = new Float32Array(dim);
  const add = (feature, w) => {
    const h = fnv1a(feature);
    const sign = fnv1a(feature, 0x9747b28c) & 1 ? 1 : -1; // signed hashing limits collision bias
    v[h % dim] += sign * w;
  };
  for (const t of tokens(text)) add("w:" + t, 2);
  const flat = " " + String(text ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim() + " ";
  for (let i = 0; i + 3 <= flat.length; i++) add("t:" + flat.slice(i, i + 3), 1);
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < dim; i++) v[i] /= n;
  return v;
}

export function cosine(a, b) {
  let d = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) d += a[i] * b[i];
  return d;
}

const vecToBlob = (v) => new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
const blobToVec = (b) => {
  const u = b instanceof Uint8Array ? b : new Uint8Array(b);
  return new Float32Array(u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength));
};

/** FTS5 MATCH expression: quoted prefix terms OR-ed, so user punctuation can't break the query. */
export function ftsQuery(q) {
  const terms = [...new Set(tokens(q))];
  if (!terms.length) return null;
  return terms.map((t) => '"' + t.replace(/"/g, '""') + '"*').join(" OR ");
}

// ---------- row <-> object ----------

function rowToNode(r) {
  if (!r) return null;
  const n = {
    id: r.id,
    type: r.type,
    slug: r.slug,
    name: r.name,
    summary: r.summary ?? "",
    state: r.state,
    parents: unjson(r.parents, []),
    by: r.by ?? null,
    provenance: unjson(r.provenance, null),
    updated_at: r.updated_at,
  };
  const p = unjson(r.presence, null);
  if (p) n.presence = p;
  return n;
}

function rowToEdge(r) {
  if (!r) return null;
  return {
    edge_id: r.edge_id,
    from_id: r.from_id,
    to_id: r.to_id ?? null,
    raw_target: r.raw_target,
    target_slug: r.target_slug,
    kind: r.kind,
    resolved: !!r.resolved,
    provenance: unjson(r.provenance, null),
    created_at: r.created_at,
  };
}

function normalizeProvenance(p, fallbackTs) {
  const src = p && typeof p === "object" ? p : {};
  const source = SOURCES.includes(src.source) ? src.source : "seaside";
  const out = { source, ref: String(src.ref ?? ""), ts: toIsoUtc(src.ts) ?? fallbackTs };
  if (src.url) out.url = String(src.url);
  return out;
}

// ---------- store ----------

export function openStore(opts = {}) {
  const dataDir = opts.dataDir ?? process.env.SEASIDE_HARBOR_DATA ?? DEFAULT_DATA_DIR;
  const memory = opts.memory === true || dataDir === ":memory:";
  if (!memory) fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = memory ? ":memory:" : (opts.dbPath ?? path.join(dataDir, "harbor.db"));
  const logPath = opts.logPath !== undefined ? opts.logPath : memory ? null : path.join(dataDir, "events.jsonl");

  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA foreign_keys = ON;");
  try {
    db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS _fts_probe USING fts5(x); DROP TABLE _fts_probe;");
  } catch (e) {
    throw new Error("node:sqlite was built without FTS5: " + e.message);
  }
  db.exec([
    "CREATE TABLE IF NOT EXISTS nodes (",
    "  id TEXT PRIMARY KEY,",
    "  type TEXT NOT NULL,",
    "  slug TEXT NOT NULL,",
    "  name TEXT NOT NULL,",
    "  summary TEXT NOT NULL DEFAULT '',",
    "  state TEXT NOT NULL DEFAULT 'active',",
    "  parents TEXT NOT NULL DEFAULT '[]',",
    "  by TEXT,",
    "  provenance TEXT,",
    "  presence TEXT,",
    "  updated_at TEXT NOT NULL",
    ");",
    "CREATE INDEX IF NOT EXISTS nodes_type ON nodes(type);",
    "CREATE INDEX IF NOT EXISTS nodes_slug ON nodes(slug);",
    "CREATE INDEX IF NOT EXISTS nodes_updated ON nodes(updated_at);",
    "CREATE VIRTUAL TABLE IF NOT EXISTS nodes_fts USING fts5(",
    "  id UNINDEXED, name, summary, slug, body, tokenize = 'porter unicode61'",
    ");",
    "CREATE TABLE IF NOT EXISTS node_vectors (id TEXT PRIMARY KEY, dim INTEGER NOT NULL, vec BLOB NOT NULL);",
    "CREATE TABLE IF NOT EXISTS edges (",
    "  edge_id INTEGER PRIMARY KEY AUTOINCREMENT,",
    "  from_id TEXT NOT NULL,",
    "  to_id TEXT,",
    "  raw_target TEXT NOT NULL,",
    "  target_slug TEXT NOT NULL,",
    "  kind TEXT NOT NULL,",
    "  resolved INTEGER NOT NULL DEFAULT 0,",
    "  provenance TEXT,",
    "  created_at TEXT NOT NULL,",
    "  edge_key TEXT NOT NULL UNIQUE",
    ");",
    "CREATE INDEX IF NOT EXISTS edges_from ON edges(from_id);",
    "CREATE INDEX IF NOT EXISTS edges_to ON edges(to_id);",
    "CREATE INDEX IF NOT EXISTS edges_kind ON edges(kind);",
  ].join("\n"));

  const S = {
    insNode: db.prepare("INSERT INTO nodes (id,type,slug,name,summary,state,parents,by,provenance,presence,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?) " +
      "ON CONFLICT(id) DO UPDATE SET type=excluded.type, slug=excluded.slug, name=excluded.name, summary=excluded.summary, " +
      "state=excluded.state, parents=excluded.parents, by=excluded.by, provenance=excluded.provenance, " +
      "presence=excluded.presence, updated_at=excluded.updated_at"),
    delFts: db.prepare("DELETE FROM nodes_fts WHERE id = ?"),
    insFts: db.prepare("INSERT INTO nodes_fts (id,name,summary,slug,body) VALUES (?,?,?,?,?)"),
    insVec: db.prepare("INSERT INTO node_vectors (id,dim,vec) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET dim=excluded.dim, vec=excluded.vec"),
    getNode: db.prepare("SELECT * FROM nodes WHERE id = ?"),
    insEdge: db.prepare("INSERT INTO edges (from_id,to_id,raw_target,target_slug,kind,resolved,provenance,created_at,edge_key) VALUES (?,?,?,?,?,?,?,?,?) " +
      "ON CONFLICT(edge_key) DO UPDATE SET to_id=excluded.to_id, resolved=excluded.resolved, provenance=excluded.provenance, raw_target=excluded.raw_target"),
  };

  function readLog() {
    if (!logPath || !fs.existsSync(logPath)) return [];
    const out = [];
    for (const line of fs.readFileSync(logPath, "utf8").split("\n")) {
      const t = line.trim();
      if (!t) continue;
      try { out.push(JSON.parse(t)); } catch { /* skip a torn line */ }
    }
    return out;
  }
  let seq = readLog().reduce((m, e) => Math.max(m, Number(e.seq) || 0), 0);

  function appendEvent(op, payload) {
    const ev = { seq: ++seq, op, ts: nowIso(), ...payload };
    if (logPath) fs.appendFileSync(logPath, JSON.stringify(ev) + "\n");
    return ev;
  }

  // ----- normalization -----

  function normalizeNode(input) {
    if (!input || typeof input !== "object") throw new Error("node must be an object");
    const type = input.type ?? splitId(input.id).type;
    if (!NODE_TYPES.includes(type)) throw new Error("node.type must be one of " + NODE_TYPES.join("|"));
    let slug;
    if (input.id) {
      const parts = splitId(input.id);
      if (parts.type !== type) throw new Error('node.id "' + input.id + '" does not start with "' + type + ':"');
      slug = parts.slug;
    } else {
      slug = input.slug ?? slugify(input.name);
    }
    slug = String(slug ?? "").toLowerCase().replace(/^:+|:+$/g, "");
    const id = makeId(type, slug);
    if (!isCanonicalId(id)) throw new Error('node id "' + id + '" is not canonical type:slug (lowercase kebab)');
    const state = input.state ?? "active";
    if (!NODE_STATES.includes(state)) throw new Error("node.state must be one of " + NODE_STATES.join("|"));
    const updated_at = toIsoUtc(input.updated_at) ?? nowIso();
    const parents = Array.isArray(input.parents) ? input.parents.map(String) : [];
    const node = {
      id, type, slug,
      name: String(input.name ?? slug),
      summary: String(input.summary ?? ""),
      state,
      parents,
      by: input.by ? String(input.by) : null,
      provenance: normalizeProvenance(input.provenance, updated_at),
      updated_at,
    };
    if (input.presence && typeof input.presence === "object") {
      node.presence = {
        status: String(input.presence.status ?? "unknown"),
        where: String(input.presence.where ?? ""),
        last_seen: toIsoUtc(input.presence.last_seen) ?? updated_at,
      };
    }
    return node;
  }

  /** Find the node a target refers to: full id, exact slug, slug tail, or exact name. */
  function resolveTarget(rawTarget, toId, kind) {
    if (toId) {
      const n = S.getNode.get(String(toId).toLowerCase());
      if (n) return n.id;
    }
    const raw = String(rawTarget ?? toId ?? "").trim();
    if (!raw) return null;
    const lower = raw.toLowerCase();
    if (isCanonicalId(lower) && S.getNode.get(lower)) return lower;
    const slug = slugify(raw);
    if (!slug) return null;
    const cands = db.prepare("SELECT id, type, slug FROM nodes WHERE slug = ? OR slug LIKE ?").all(slug, "%:" + slug);
    const exact = cands.filter((c) => c.slug === slug);
    let pool = exact.length ? exact : cands;
    if (!pool.length) {
      const byName = db.prepare("SELECT id, type, slug FROM nodes WHERE lower(name) = ?").all(lower);
      if (byName.length === 1) return byName[0].id;
      pool = byName;
    }
    if (!pool.length) return null;
    if (pool.length === 1) return pool[0].id;
    // Several node types share a slug: prefer the natural type for the edge kind.
    const pref = kind === "lives_in" ? ["room"] : kind === "parent" ? ["artifact", "project"] : ["project", "person", "room"];
    for (const t of pref) {
      const hit = pool.find((c) => c.type === t);
      if (hit) return hit.id;
    }
    return pool.slice().sort((a, b) => a.id.localeCompare(b.id))[0].id;
  }

  function normalizeEdge(input) {
    if (!input || typeof input !== "object") throw new Error("edge must be an object");
    const from_id = String(input.from_id ?? "");
    if (!S.getNode.get(from_id)) throw new Error('edge.from_id "' + from_id + '" is not a known node');
    const kind = input.kind ?? "road";
    if (!EDGE_KINDS.includes(kind)) throw new Error("edge.kind must be one of " + EDGE_KINDS.join("|"));
    const raw_target = String(input.raw_target ?? input.to_id ?? "").trim();
    if (!raw_target) throw new Error("edge needs raw_target or to_id");
    const rl = raw_target.toLowerCase();
    const target_slug = input.target_slug
      ? String(input.target_slug)
      : isCanonicalId(rl) ? splitId(rl).slug : slugify(raw_target);
    const resolvedTo = resolveTarget(raw_target, input.to_id, kind);
    const created_at = toIsoUtc(input.created_at) ?? nowIso();
    return {
      from_id,
      to_id: resolvedTo,
      raw_target,
      target_slug,
      kind,
      resolved: resolvedTo != null,
      provenance: normalizeProvenance(input.provenance, created_at),
      created_at,
    };
  }

  const edgeKey = (e) => [e.from_id, e.kind, e.target_slug].join("\u0001");

  // ----- apply = mutate SQLite only; public methods also append to the log -----

  function reresolveEdges() {
    const rows = db.prepare("SELECT * FROM edges").all();
    const upd = db.prepare("UPDATE edges SET to_id = ?, resolved = ? WHERE edge_id = ?");
    for (const r of rows) {
      const keep = r.to_id && S.getNode.get(r.to_id) ? r.to_id : null;
      const to = resolveTarget(r.raw_target, keep, r.kind);
      if ((to ?? null) !== (r.to_id ?? null) || !!to !== !!r.resolved) upd.run(to, to ? 1 : 0, r.edge_id);
    }
  }

  function applyNode(node) {
    S.insNode.run(node.id, node.type, node.slug, node.name, node.summary, node.state, json(node.parents), node.by,
      json(node.provenance), json(node.presence ?? null), node.updated_at);
    S.delFts.run(node.id);
    const body = [node.id, node.by ?? "", ...(node.parents ?? []), node.presence?.where ?? "", node.provenance?.source ?? ""].join(" ");
    S.insFts.run(node.id, node.name, node.summary, node.slug.replace(/[-:]/g, " "), body);
    S.insVec.run(node.id, VECTOR_DIM, vecToBlob(embed([node.name, node.name, node.summary, node.slug.replace(/[-:]/g, " ")].join(" "))));
    reresolveEdges();
  }

  function applyEdge(edge) {
    S.insEdge.run(edge.from_id, edge.to_id, edge.raw_target, edge.target_slug, edge.kind, edge.resolved ? 1 : 0,
      json(edge.provenance), edge.created_at, edgeKey(edge));
  }

  function applyDeleteNode(id) {
    db.prepare("DELETE FROM nodes WHERE id = ?").run(id);
    S.delFts.run(id);
    db.prepare("DELETE FROM node_vectors WHERE id = ?").run(id);
    db.prepare("DELETE FROM edges WHERE from_id = ?").run(id);
    reresolveEdges();
  }

  function tx(fn) {
    db.exec("BEGIN");
    try { const r = fn(); db.exec("COMMIT"); return r; }
    catch (e) { db.exec("ROLLBACK"); throw e; }
  }

  // ----- public API -----

  const store = {
    db, dataDir, dbPath, logPath, contract: CONTRACT_VERSION,

    /** Insert or update a node (logged as node.upsert). */
    upsertNode(input, { log = true } = {}) {
      const node = normalizeNode(input);
      tx(() => applyNode(node));
      if (log) appendEvent("node.upsert", { node });
      return store.getNode(node.id);
    },

    /** Insert an edge (logged as edge.upsert). Resolution is computed against current nodes. */
    upsertEdge(input, { log = true } = {}) {
      const edge = normalizeEdge(input);
      tx(() => applyEdge(edge));
      if (log) appendEvent("edge.upsert", { edge: rowToEdge(db.prepare("SELECT * FROM edges WHERE edge_key = ?").get(edgeKey(edge))) });
      return rowToEdge(db.prepare("SELECT * FROM edges WHERE edge_key = ?").get(edgeKey(edge)));
    },

    /** Remove a node and its outgoing edges (logged as node.delete). Incoming edges become dangling. */
    deleteNode(id, { log = true } = {}) {
      tx(() => applyDeleteNode(id));
      if (log) appendEvent("node.delete", { id });
    },

    getNode(id) { return rowToNode(S.getNode.get(String(id ?? "").toLowerCase())); },

    listNodes({ type, state, source } = {}) {
      let sql = "SELECT * FROM nodes WHERE 1=1";
      const a = [];
      if (type) { sql += " AND type = ?"; a.push(type); }
      if (state) { sql += " AND state = ?"; a.push(state); }
      if (source) { sql += " AND json_extract(provenance, '$.source') = ?"; a.push(source); }
      sql += " ORDER BY id";
      return db.prepare(sql).all(...a).map(rowToNode);
    },

    listEdges({ kind, dangling, node_id } = {}) {
      let sql = "SELECT * FROM edges WHERE 1=1";
      const a = [];
      if (kind) { sql += " AND kind = ?"; a.push(kind); }
      if (dangling === true) sql += " AND resolved = 0";
      if (dangling === false) sql += " AND resolved = 1";
      if (node_id) { sql += " AND (from_id = ? OR to_id = ?)"; a.push(node_id, node_id); }
      sql += " ORDER BY edge_id";
      return db.prepare(sql).all(...a).map(rowToEdge);
    },

    /**
     * Hybrid search: FTS5 BM25 + local hashed-vector cosine, fused by Reciprocal Rank Fusion (k=60),
     * modeled on PDA SEASIDE server/vecmem.mjs. Empty query lists by filter.
     * filters: { type, state, source, limit, mode: "hybrid"|"keyword"|"semantic", minCosine }
     */
    search(query, filters = {}) {
      const limit = Math.max(1, Math.min(100, Number(filters.limit) || 10));
      const mode = filters.mode ?? "hybrid";
      const pool = store.listNodes({ type: filters.type, state: filters.state, source: filters.source });
      const allowed = new Set(pool.map((n) => n.id));
      const byId = new Map(pool.map((n) => [n.id, n]));
      const q = String(query ?? "").trim();
      if (!q) return pool.slice(0, limit).map((n) => ({ ...n, score: 0, kw_rank: 0, sem_rank: 0, cosine: null }));
      const N = Math.max(30, limit * 6);
      const kw = new Map(), sem = new Map(), cos = new Map();
      const match = ftsQuery(q);
      if (mode !== "semantic" && match) {
        const rows = db.prepare("SELECT id, bm25(nodes_fts, 0, 4.0, 1.0, 2.0, 0.5) AS s FROM nodes_fts WHERE nodes_fts MATCH ? ORDER BY s LIMIT ?").all(match, N * 2);
        rows.filter((r) => allowed.has(r.id)).slice(0, N).forEach((r, i) => kw.set(r.id, i + 1));
      }
      if (mode !== "keyword") {
        const qv = embed(q);
        const minC = filters.minCosine ?? 0.08;
        const scored = [];
        for (const r of db.prepare("SELECT id, vec FROM node_vectors").all()) {
          if (!allowed.has(r.id)) continue;
          const c = cosine(qv, blobToVec(r.vec));
          if (c >= minC) scored.push([r.id, c]);
        }
        scored.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
        scored.slice(0, N).forEach(([id, c], i) => { sem.set(id, i + 1); cos.set(id, c); });
      }
      const score = new Map();
      for (const [id, r] of kw) score.set(id, (score.get(id) ?? 0) + 1 / (RRF_K + r));
      for (const [id, r] of sem) score.set(id, (score.get(id) ?? 0) + 1 / (RRF_K + r));
      return [...score.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, limit)
        .map(([id, s]) => ({ ...byId.get(id), score: Number(s.toFixed(6)), kw_rank: kw.get(id) ?? 0, sem_rank: sem.get(id) ?? 0, cosine: cos.has(id) ? Number(cos.get(id).toFixed(4)) : null }));
    },

    /** Resolve a name, slug, or canonical id to candidate nodes (exact first, then hybrid search). */
    resolve(target, { type } = {}) {
      const t = String(target ?? "").trim();
      if (!t) return [];
      const lower = t.toLowerCase();
      const exact = S.getNode.get(lower);
      if (exact && (!type || exact.type === type)) return [rowToNode(exact)];
      const slug = slugify(t);
      let rows = db.prepare("SELECT * FROM nodes WHERE slug = ? OR slug LIKE ? OR lower(name) = ? ORDER BY id").all(slug, "%:" + slug, lower).map(rowToNode);
      if (type) rows = rows.filter((n) => n.type === type);
      if (rows.length) return rows;
      // fuzzy fallback only for confident vector matches, so gibberish resolves to nothing
      return store.search(t, { type, limit: 5, minCosine: 0.2 }).filter((n) => n.kw_rank > 0 || (n.cosine ?? 0) >= 0.2);
    },

    edgesOf(id) {
      const outbound = db.prepare("SELECT * FROM edges WHERE from_id = ? ORDER BY edge_id").all(id).map(rowToEdge);
      const inbound = db.prepare("SELECT * FROM edges WHERE to_id = ? AND from_id != ? ORDER BY edge_id").all(id, id).map(rowToEdge);
      return { outbound, inbound };
    },

    /** Owners of a node: inbound "owns" edges (person -> owned node). */
    ownersOf(id) {
      return db.prepare("SELECT from_id FROM edges WHERE kind = 'owns' AND to_id = ? AND resolved = 1 ORDER BY edge_id").all(id)
        .map((r) => store.getNode(r.from_id)).filter(Boolean);
    },

    /** Rooms a node lives in: outbound "lives_in" edges to rooms. */
    roomsOf(id) {
      return db.prepare("SELECT to_id FROM edges WHERE kind = 'lives_in' AND from_id = ? AND resolved = 1 ORDER BY edge_id").all(id)
        .map((r) => store.getNode(r.to_id)).filter(Boolean);
    },

    /** Storybook lineage: parents recursively (parents[] plus "parent" edges), nearest parent first. */
    lineageOf(id, seen = new Set()) {
      const n = store.getNode(id);
      if (!n || seen.has(id)) return [];
      seen.add(id);
      const parents = new Set(n.parents ?? []);
      for (const r of db.prepare("SELECT to_id, raw_target FROM edges WHERE kind = 'parent' AND from_id = ? ORDER BY edge_id").all(id)) {
        parents.add(r.to_id ?? r.raw_target);
      }
      const chain = [];
      for (const p of parents) {
        const pn = store.getNode(p);
        chain.push(pn ? { id: pn.id, name: pn.name, type: pn.type, found: true } : { id: p, found: false });
        if (pn) chain.push(...store.lineageOf(p, seen));
      }
      return chain;
    },

    /** Direct children: nodes listing this id among parents, or pointing at it with a "parent" edge. */
    childrenOf(id) {
      const ids = new Set(db.prepare("SELECT id FROM nodes WHERE EXISTS (SELECT 1 FROM json_each(nodes.parents) WHERE value = ?)").all(id).map((r) => r.id));
      for (const r of db.prepare("SELECT from_id FROM edges WHERE kind = 'parent' AND to_id = ?").all(id)) ids.add(r.from_id);
      return [...ids].sort().map((x) => store.getNode(x)).filter(Boolean);
    },

    /** roads.py dangling: edges whose target is not on the board (resolved: false). Never dropped. */
    dangling() {
      return db.prepare("SELECT * FROM edges WHERE resolved = 0 ORDER BY edge_id").all().map((r) => {
        const e = rowToEdge(r);
        const from = store.getNode(e.from_id);
        return { ...e, from_slug: from?.slug ?? splitId(e.from_id).slug, from_name: from?.name ?? e.from_id };
      });
    },

    /**
     * roads.py islands: project nodes with zero resolved inbound/outbound "road" edges to another project.
     * Self-roads don't count. Islands stay queryable, never dropped.
     */
    islands() {
      return store.listNodes({ type: "project" }).filter((p) => {
        const outb = db.prepare("SELECT 1 FROM edges WHERE kind = 'road' AND from_id = ? AND resolved = 1 AND to_id != ? LIMIT 1").get(p.id, p.id);
        const inb = db.prepare("SELECT 1 FROM edges WHERE kind = 'road' AND to_id = ? AND resolved = 1 AND from_id != ? LIMIT 1").get(p.id, p.id);
        return !outb && !inb;
      }).map((p) => ({ id: p.id, slug: p.slug, name: p.name, state: p.state }));
    },

    /** Resolved road degree for a node (in + out, excluding self-roads). */
    roadCount(id) {
      const outb = db.prepare("SELECT COUNT(*) c FROM edges WHERE kind = 'road' AND from_id = ? AND resolved = 1 AND to_id != ?").get(id, id).c;
      const inb = db.prepare("SELECT COUNT(*) c FROM edges WHERE kind = 'road' AND to_id = ? AND resolved = 1 AND from_id != ?").get(id, id).c;
      return { outbound: Number(outb), inbound: Number(inb), total: Number(outb) + Number(inb) };
    },

    /**
     * Chronological changelog since an ISO timestamp (inclusive). Node changes are reported by the node's
     * updated_at (contract: updated_at drives what_changed_since); edges by created_at; deletes by log time.
     */
    changesSince(since, { type, source, limit } = {}) {
      const s = toIsoUtc(since);
      if (!s) throw new Error("what_changed_since needs an ISO timestamp 'since'");
      const out = [];
      for (const ev of readLog()) {
        let at, subjectType, subjectSource = null, subjectId;
        if (ev.op === "node.upsert" && ev.node) {
          at = ev.node.updated_at; subjectType = ev.node.type; subjectSource = ev.node.provenance?.source ?? null; subjectId = ev.node.id;
        } else if (ev.op === "edge.upsert" && ev.edge) {
          at = ev.edge.created_at; subjectType = "edge"; subjectSource = ev.edge.provenance?.source ?? null; subjectId = ev.edge.from_id;
        } else if (ev.op === "node.delete") {
          at = ev.ts; subjectType = splitId(ev.id).type; subjectId = ev.id;
        } else continue;
        if (at < s) continue;
        if (type && subjectType !== type) continue;
        if (source && subjectSource !== source) continue;
        const item = { seq: ev.seq, op: ev.op, logged_at: ev.ts, at, id: subjectId, type: subjectType, provenance: ev.node?.provenance ?? ev.edge?.provenance ?? null };
        if (ev.node) Object.assign(item, { name: ev.node.name, state: ev.node.state, summary: ev.node.summary, by: ev.node.by });
        if (ev.edge) item.edge = { from_id: ev.edge.from_id, to_id: ev.edge.to_id ?? null, raw_target: ev.edge.raw_target, kind: ev.edge.kind, resolved: !!ev.edge.resolved };
        out.push(item);
      }
      out.sort((a, b) => a.at.localeCompare(b.at) || a.seq - b.seq);
      return limit ? out.slice(0, Number(limit)) : out;
    },

    readLog,

    /** Drop the SQLite cache and replay events.jsonl (later upserts win; deletes remove). */
    rebuildFromJsonl() {
      const events = readLog();
      tx(() => {
        db.exec("DELETE FROM edges; DELETE FROM nodes; DELETE FROM nodes_fts; DELETE FROM node_vectors;");
        for (const ev of events) {
          if (ev.op === "node.upsert" && ev.node) applyNode(normalizeNode(ev.node));
          else if (ev.op === "edge.upsert" && ev.edge) {
            try { applyEdge(normalizeEdge(ev.edge)); } catch { /* source node deleted later in the log */ }
          } else if (ev.op === "node.delete" && ev.id) applyDeleteNode(ev.id);
        }
        reresolveEdges();
      });
      seq = events.reduce((m, e) => Math.max(m, Number(e.seq) || 0), seq);
      return { events: events.length, ...store.stats() };
    },

    stats() {
      const c = (t) => Number(db.prepare("SELECT COUNT(*) c FROM " + t).get().c);
      return {
        nodes: c("nodes"), edges: c("edges"), fts_rows: c("nodes_fts"), vectors: c("node_vectors"),
        dangling: Number(db.prepare("SELECT COUNT(*) c FROM edges WHERE resolved = 0").get().c),
        islands: store.islands().length,
        log_events: readLog().length,
      };
    },

    close() { db.close(); },
  };
  return store;
}

// CLI: node db/store.mjs rebuild | stats
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cmd = process.argv[2] ?? "stats";
  const st = openStore();
  if (cmd === "rebuild") console.log(JSON.stringify(st.rebuildFromJsonl(), null, 2));
  else console.log(JSON.stringify(st.stats(), null, 2));
  st.close();
}
