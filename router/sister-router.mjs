import { slugify } from "../schema/slug.mjs";
import { normalizeNode, normalizeEdge } from "../schema/index.mjs";
import { createEnvelope } from "../schema/envelope.mjs";

export const ROUTE_WEIGHTS = Object.freeze({
  owns: 5,
  road: 3,
  authored: 2,
  mentioned: 1.5,
  presence_active: 1,
  presence_away: -0.25,
  freshness_max: 0.5,
  freshness_window_hours: 72,
});

const STOP = new Set(["the", "a", "an", "of", "to", "and", "or", "for", "in", "on", "is", "it", "this", "that", "with", "please", "who", "what", "about"]);

function tokens(text) {
  return String(text ?? "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t && !STOP.has(t));
}

function asGraph(graph) {
  if (Array.isArray(graph)) return { nodes: graph, edges: [] };
  return { nodes: graph?.nodes ?? graph?.rows ?? [], edges: graph?.edges ?? [] };
}

function personKeys(p) {
  const keys = new Set([p.id.toLowerCase(), p.slug, p.name.trim().toLowerCase(), slugify(p.name)]);
  for (const a of p.aliases ?? []) {
    keys.add(String(a).toLowerCase());
    keys.add(slugify(a));
  }
  return keys;
}

function matchesPerson(value, keys) {
  if (value === undefined || value === null) return false;
  const v = String(value).trim();
  if (!v) return false;
  if (keys.has(v.toLowerCase()) || keys.has(slugify(v))) return true;
  // "person:pandora-dee-fae" style ids (Glasswing's store writes `by` as a node id)
  const i = v.indexOf(":");
  if (i > 0 && v.slice(0, i).toLowerCase() === "person") {
    const rest = v.slice(i + 1).toLowerCase();
    return keys.has(rest) || keys.has(slugify(rest));
  }
  return false;
}

function nodeText(n) {
  return [n.name, n.slug.replace(/-/g, " "), n.summary, n.topic, ...(Array.isArray(n.tags) ? n.tags : [])].filter(Boolean).join(" ");
}

/** Relevance of a node to the query tokens: fraction of query tokens found, with a phrase bonus. */
function relevance(node, qTokens, phrase) {
  if (!qTokens.length) return 0;
  const text = nodeText(node).toLowerCase();
  const words = new Set(tokens(text));
  let hits = 0;
  for (const t of qTokens) if (words.has(t) || (t.length >= 4 && text.includes(t))) hits++;
  let score = hits / qTokens.length;
  if (phrase && phrase.length >= 3 && text.includes(phrase)) score += 0.5;
  return Math.min(score, 1.5);
}

function timeOf(v) {
  if (!v) return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
}

function round(x) {
  return Math.round(x * 1000) / 1000;
}

/**
 * Suggest which sister (person node) should receive a topic. Pure suggestion:
 * the draft envelope is always local_only and not human-router approved.
 */
export function routeToSister({ topic, query, from, room, refs = [] } = {}, graph = {}, { now = Date.now(), limit = 5 } = {}) {
  const { nodes: rawNodes, edges: rawEdges } = asGraph(graph);
  const nodes = rawNodes.map((n) => normalizeNode(n));
  const edges = rawEdges.filter((e) => e && typeof e === "object").map((e) => normalizeEdge(e));
  const byId = new Map(nodes.map((n) => [n.id, n]));

  const phrase = [topic, query].filter(Boolean).join(" ").trim().toLowerCase();
  const qTokens = [...new Set(tokens(phrase))];
  const nowMs = typeof now === "function" ? now() : now;

  const people = nodes.filter((n) => n.type === "person");
  const projects = nodes.filter((n) => n.type === "project");
  const works = nodes.filter((n) => n.type === "thread" || n.type === "artifact");

  const projRel = new Map(projects.map((p) => [p.id, relevance(p, qTokens, phrase)]));
  const workRel = new Map(works.map((w) => [w.id, relevance(w, qTokens, phrase)]));

  const candidates = people.map((person) => {
    const keys = personKeys(person);
    const reasons = [];
    let score = 0;
    let topical = 0;

    // owns edges to matching projects (either direction)
    const owned = new Set();
    for (const e of edges) {
      if (e.kind !== "owns" || !e.resolved) continue;
      if (e.from_id === person.id && projRel.has(e.to_id)) owned.add(e.to_id);
      if (e.to_id === person.id && projRel.has(e.from_id)) owned.add(e.from_id);
    }
    for (const p of projects) {
      if ((p.by ?? []).some((b) => matchesPerson(b, keys)) || (Array.isArray(p.owners) && p.owners.some((b) => matchesPerson(b, keys)))) owned.add(p.id);
    }
    for (const pid of owned) {
      const rel = projRel.get(pid) ?? 0;
      if (rel > 0) {
        const add = ROUTE_WEIGHTS.owns * rel;
        score += add;
        topical += add;
        reasons.push(`owns matching project ${byId.get(pid)?.name ?? pid} (+${round(add)})`);
      }
    }

    // road adjacency to matching projects
    const adjacent = new Set();
    for (const e of edges) {
      if (e.kind !== "road" || !e.resolved) continue;
      if (e.from_id === person.id && projRel.has(e.to_id)) adjacent.add(e.to_id);
      if (e.to_id === person.id && projRel.has(e.from_id)) adjacent.add(e.from_id);
    }
    for (const pid of owned) {
      for (const e of edges) {
        if (e.kind !== "road" || !e.resolved) continue;
        if (e.from_id === pid && projRel.has(e.to_id) && e.to_id !== pid) adjacent.add(e.to_id);
        if (e.to_id === pid && projRel.has(e.from_id) && e.from_id !== pid) adjacent.add(e.from_id);
      }
    }
    for (const pid of adjacent) {
      const rel = projRel.get(pid) ?? 0;
      if (rel > 0) {
        const add = ROUTE_WEIGHTS.road * rel;
        score += add;
        topical += add;
        reasons.push(`road-adjacent to matching project ${byId.get(pid)?.name ?? pid} (+${round(add)})`);
      }
    }

    // recent thread / artifact provenance: authored (by) or mentions
    const mentionsBy = new Map();
    for (const e of edges) {
      if (e.kind !== "mentions" || !e.resolved) continue;
      if (e.to_id === person.id && workRel.has(e.from_id)) mentionsBy.set(e.from_id, true);
      if (e.from_id === person.id && workRel.has(e.to_id)) mentionsBy.set(e.to_id, true);
    }
    const workTimes = works.map((w) => timeOf(w.updated_at)).filter((t) => t !== null);
    const newest = workTimes.length ? Math.max(...workTimes) : null;
    for (const w of works) {
      const rel = workRel.get(w.id) ?? 0;
      if (rel <= 0) continue;
      const authored = (w.by ?? []).some((b) => matchesPerson(b, keys));
      const mentioned = mentionsBy.has(w.id);
      if (!authored && !mentioned) continue;
      const t = timeOf(w.updated_at);
      let recency = 1;
      if (t !== null && newest !== null) {
        const ageDays = Math.max(0, (newest - t) / 86400000);
        recency = 1 / (1 + ageDays / 7);
      }
      const base = authored ? ROUTE_WEIGHTS.authored : ROUTE_WEIGHTS.mentioned;
      const add = base * rel * recency;
      score += add;
      topical += add;
      reasons.push(`${authored ? "wrote" : "mentioned in"} matching ${w.type} ${w.name} (+${round(add)})`);
    }

    // presence: boost or gentle penalty, never exclusion
    const presence = person.presence ?? null;
    const status = presence?.status ?? null;
    if (status === "online" || status === "active") {
      score += ROUTE_WEIGHTS.presence_active;
      reasons.push(`presence ${status} (+${ROUTE_WEIGHTS.presence_active})`);
    } else if (status === "offline" || status === "away") {
      score += ROUTE_WEIGHTS.presence_away;
      reasons.push(`presence ${status} (${ROUTE_WEIGHTS.presence_away})`);
    }
    const seen = timeOf(presence?.last_seen);
    if (seen !== null) {
      const ageH = Math.max(0, (nowMs - seen) / 3600000);
      const fresh = ROUTE_WEIGHTS.freshness_max * Math.max(0, 1 - ageH / ROUTE_WEIGHTS.freshness_window_hours);
      if (fresh > 0) {
        score += fresh;
        reasons.push(`seen ${round(ageH)}h ago (+${round(fresh)})`);
      }
    }

    return { person_id: person.id, name: person.name, score: round(score), topical_score: round(topical), reasons, presence };
  });

  candidates.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  const top = candidates.slice(0, limit);
  const recommended = top.length && top[0].topical_score > 0 ? top[0].person_id : null;

  const draft_envelope = createEnvelope({
    kind: "handoff",
    from: from ?? null,
    to: recommended,
    room: room ?? null,
    topic: topic ?? null,
    subject: topic ? `Handoff: ${topic}` : null,
    body: query ?? topic ?? "",
    refs,
    delivery_state: "local_only",
    provenance: [{ source: "seaside", ref: "route_to_sister", at: new Date(nowMs).toISOString(), human_router_approved: false }],
  });
  draft_envelope.human_router_approved = false;
  draft_envelope.delivery_state = "local_only";

  return { candidates: top, recommended, draft_envelope };
}
