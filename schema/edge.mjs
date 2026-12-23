import { EDGE_KINDS } from "./constants.mjs";
import { slugify } from "./slug.mjs";
import { SchemaError, isPlainObject, normalizeProvenance, validateProvenance } from "./node.mjs";

function toIso(v) {
  if (v === undefined || v === null || v === "") return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  if (typeof v === "number") return new Date(v).toISOString();
  return String(v);
}

function nameFromId(id) {
  if (!id || typeof id !== "string") return "";
  const i = id.indexOf(":");
  return i >= 0 ? id.slice(i + 1) : id;
}

/**
 * Normalize a Shared Edge/Road. `to_id` may be null when the road is dangling.
 * `resolved` defaults to true iff `to_id` is set.
 */
export function normalizeEdge(input) {
  if (!isPlainObject(input)) throw new SchemaError("edge must be an object");
  const from_id = input.from_id ?? input.from ?? null;
  const to_id = input.to_id ?? input.to ?? null;
  const raw = input.raw_target ?? input.raw ?? (to_id ? nameFromId(to_id) : "");
  const raw_target = raw === null || raw === undefined ? "" : String(raw);
  const target_slug = input.target_slug
    ? slugify(input.target_slug)
    : slugify(raw_target) || slugify(nameFromId(to_id));
  const resolved = input.resolved === undefined ? Boolean(to_id) : Boolean(input.resolved);
  return {
    ...input,
    from_id: from_id === null ? null : String(from_id),
    to_id: resolved && to_id !== null && to_id !== undefined ? String(to_id) : null,
    raw_target,
    target_slug,
    kind: input.kind ? String(input.kind).trim().toLowerCase() : "road",
    resolved: resolved && to_id !== null && to_id !== undefined,
    provenance: normalizeProvenance(input.provenance),
    created_at: toIso(input.created_at),
  };
}

export function validateEdge(edge) {
  const errors = [];
  if (!isPlainObject(edge)) return { ok: false, errors: ["edge must be an object"] };
  if (typeof edge.from_id !== "string" || !edge.from_id) errors.push("from_id must be a non-empty string");
  if (!EDGE_KINDS.includes(edge.kind)) errors.push(`kind must be one of ${EDGE_KINDS.join("|")} (got ${JSON.stringify(edge.kind)})`);
  if (typeof edge.resolved !== "boolean") errors.push("resolved must be a boolean");
  if (edge.resolved) {
    if (typeof edge.to_id !== "string" || !edge.to_id) errors.push("resolved edge must have a non-empty to_id");
  } else if (edge.to_id !== null) {
    errors.push("dangling edge must have to_id null");
  }
  if (typeof edge.target_slug !== "string") errors.push("target_slug must be a string");
  if (!edge.resolved && !edge.raw_target && !edge.target_slug) errors.push("dangling edge must carry raw_target or target_slug");
  errors.push(...validateProvenance(edge.provenance ?? []));
  return { ok: errors.length === 0, errors };
}
