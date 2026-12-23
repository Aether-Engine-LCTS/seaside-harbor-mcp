import { NODE_TYPES, NODE_STATES } from "./constants.mjs";
import { slugify, nodeId } from "./slug.mjs";

export class SchemaError extends Error {
  constructor(message, errors = []) {
    super(message);
    this.name = "SchemaError";
    this.errors = errors;
  }
}

export function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function toStringArray(v) {
  if (v === undefined || v === null || v === "") return [];
  const arr = Array.isArray(v) ? v : [v];
  return arr.filter((x) => x !== undefined && x !== null && x !== "").map((x) => String(x));
}

function toIso(v) {
  if (v === undefined || v === null || v === "") return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  if (typeof v === "number") return new Date(v).toISOString();
  return String(v);
}

/**
 * Normalize provenance into an array of { source, ref, at, ...extra }.
 * Accepts a string source, a single object, or an array of either.
 */
export function normalizeProvenance(p) {
  if (p === undefined || p === null || p === "") return [];
  const arr = Array.isArray(p) ? p : [p];
  return arr
    .filter((x) => x !== undefined && x !== null && x !== "")
    .map((x) => {
      if (typeof x === "string") return { source: x, ref: null, at: null };
      if (isPlainObject(x)) return { ref: null, at: null, ...x, source: x.source ?? null };
      return { source: String(x), ref: null, at: null };
    });
}

export function validateProvenance(p, label = "provenance") {
  const errors = [];
  if (!Array.isArray(p)) return [`${label} must be an array`];
  p.forEach((x, i) => {
    if (!isPlainObject(x)) errors.push(`${label}[${i}] must be an object`);
    else if (x.source !== null && x.source !== undefined && typeof x.source !== "string")
      errors.push(`${label}[${i}].source must be a string`);
  });
  return errors;
}

/** Normalize a presence signal: string status or { status, last_seen, room }. */
export function normalizePresence(p) {
  if (p === undefined || p === null || p === "") return null;
  if (typeof p === "string") return { status: p.trim().toLowerCase(), last_seen: null, room: null };
  if (isPlainObject(p)) {
    return {
      ...p,
      status: p.status === undefined || p.status === null ? null : String(p.status).trim().toLowerCase(),
      last_seen: toIso(p.last_seen ?? p.at ?? null),
      room: p.room ?? null,
    };
  }
  return null;
}

/**
 * Normalize a Shared Node. Extra fields (e.g. a raw `road` string on project
 * nodes) are preserved so roads can resolve them later.
 */
export function normalizeNode(input) {
  if (typeof input === "string") input = { name: input };
  if (!isPlainObject(input)) throw new SchemaError("node must be an object");
  const type = input.type ? String(input.type).trim().toLowerCase() : "project";
  // Keep an explicit canonical slug verbatim (Glasswing's store allows ":" segments,
  // e.g. thread:vector:atelier:dev-chat); otherwise slugify it.
  const keepSlug = (s) => {
    const t = String(s).trim().toLowerCase();
    return /^[a-z0-9]+(?:-[a-z0-9]+)*(?::[a-z0-9]+(?:-[a-z0-9]+)*)+$/.test(t) || /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(t) ? t : slugify(t);
  };
  let slug = input.slug ? keepSlug(input.slug) : "";
  let name = input.name !== undefined && input.name !== null ? String(input.name).trim() : "";
  if (!slug && input.id && typeof input.id === "string" && input.id.includes(":")) {
    const [t, ...rest] = input.id.split(":");
    if (t === type) slug = keepSlug(rest.join(":"));
  }
  if (!slug) slug = slugify(name);
  if (!name) name = slug;
  const out = {
    ...input,
    id: nodeId(type, slug),
    type,
    slug,
    name,
    summary: input.summary === undefined || input.summary === null ? "" : String(input.summary),
    state: input.state ? String(input.state).trim().toLowerCase() : "active",
    parents: toStringArray(input.parents),
    by: toStringArray(input.by),
    provenance: normalizeProvenance(input.provenance),
    presence: normalizePresence(input.presence),
    updated_at: toIso(input.updated_at),
  };
  return out;
}

export function validateNode(node) {
  const errors = [];
  if (!isPlainObject(node)) return { ok: false, errors: ["node must be an object"] };
  if (!NODE_TYPES.includes(node.type)) errors.push(`type must be one of ${NODE_TYPES.join("|")} (got ${JSON.stringify(node.type)})`);
  if (typeof node.slug !== "string" || !node.slug) errors.push("slug must be a non-empty string");
  else if (slugify(node.slug.replace(/:/g, "-")) !== node.slug.replace(/:/g, "-")) errors.push(`slug is not canonical: ${node.slug}`);
  if (node.id !== nodeId(node.type, node.slug)) errors.push(`id must be ${nodeId(node.type, node.slug)} (got ${JSON.stringify(node.id)})`);
  if (typeof node.name !== "string" || !node.name) errors.push("name must be a non-empty string");
  if (node.summary !== undefined && typeof node.summary !== "string") errors.push("summary must be a string");
  if (!NODE_STATES.includes(node.state)) errors.push(`state must be one of ${NODE_STATES.join("|")} (got ${JSON.stringify(node.state)})`);
  for (const f of ["parents", "by"]) {
    if (!Array.isArray(node[f]) || node[f].some((x) => typeof x !== "string")) errors.push(`${f} must be an array of strings`);
  }
  errors.push(...validateProvenance(node.provenance ?? []));
  if (node.presence !== null && node.presence !== undefined && !isPlainObject(node.presence)) errors.push("presence must be an object or null");
  if (node.updated_at !== null && node.updated_at !== undefined && typeof node.updated_at !== "string") errors.push("updated_at must be a string or null");
  return { ok: errors.length === 0, errors };
}
