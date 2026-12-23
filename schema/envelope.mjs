import { createHash, randomUUID } from "node:crypto";
import { ENVELOPE_KINDS, DELIVERY_STATES } from "./constants.mjs";
import { SchemaError, isPlainObject, normalizeProvenance, validateProvenance } from "./node.mjs";

function nowIso(clock) {
  return (clock ? new Date(clock()) : new Date()).toISOString();
}

/**
 * Deterministic canonical JSON: object keys sorted recursively, undefined
 * dropped, arrays kept in order. Two structurally equal values always
 * produce the same string, whatever key insertion order they had.
 */
export function canonicalJson(value) {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") {
    if (typeof value === "bigint") return JSON.stringify(value.toString());
    if (typeof value === "number" && !Number.isFinite(value)) return "null";
    return JSON.stringify(value);
  }
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return "[" + value.map((v) => canonicalJson(v)).join(",") + "]";
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(value[k])).join(",") + "}";
}

export function sha256Hex(text) {
  return createHash("sha256").update(String(text), "utf8").digest("hex");
}

/**
 * Fields covered by the seal: the letter's identity and content. Delivery
 * bookkeeping (delivery_state, attempts, last_error, updated_at, relay info)
 * is deliberately excluded so relaying or acking never breaks a seal, while
 * any change to who wrote what to whom is detected.
 */
export const SEALED_FIELDS = Object.freeze([
  "envelope_id",
  "kind",
  "from",
  "to",
  "room",
  "topic",
  "subject",
  "body",
  "refs",
  "in_reply_to",
  "created_at",
]);

export function chronicleHash(env) {
  const picked = {};
  for (const f of SEALED_FIELDS) if (env[f] !== undefined) picked[f] = env[f];
  return sha256Hex(canonicalJson(picked));
}

function toStringArray(v) {
  if (v === undefined || v === null || v === "") return [];
  const arr = Array.isArray(v) ? v : [v];
  return arr.filter((x) => x !== undefined && x !== null && x !== "").map((x) => String(x));
}

function party(v) {
  if (v === undefined || v === null || v === "") return null;
  if (isPlainObject(v)) return v.id ?? v.name ?? null;
  return String(v);
}

/**
 * Create a Between-Post Envelope. Always starts `local_only`; provenance
 * always carries `human_router_approved: false` unless explicitly given,
 * because Seaside stays the human router.
 */
export function createEnvelope(input = {}, { clock, idFactory } = {}) {
  if (!isPlainObject(input)) throw new SchemaError("envelope must be an object");
  const created_at = input.created_at ? String(input.created_at) : nowIso(clock);
  const prov = normalizeProvenance(input.provenance);
  const approved = input.provenance && !Array.isArray(input.provenance) && isPlainObject(input.provenance)
    ? input.provenance.human_router_approved
    : undefined;
  const env = {
    envelope_id: input.envelope_id ? String(input.envelope_id) : (idFactory ? idFactory() : "env_" + randomUUID()),
    kind: input.kind ? String(input.kind).trim().toLowerCase() : "message",
    from: party(input.from),
    to: party(input.to ?? input.target),
    room: input.room === undefined || input.room === null ? null : String(input.room),
    topic: input.topic === undefined || input.topic === null ? null : String(input.topic),
    subject: input.subject === undefined || input.subject === null ? null : String(input.subject),
    body: input.body === undefined || input.body === null ? "" : input.body,
    refs: toStringArray(input.refs),
    in_reply_to: input.in_reply_to ?? null,
    delivery_state: input.delivery_state ?? "local_only",
    attempts: Number.isInteger(input.attempts) ? input.attempts : 0,
    last_error: input.last_error ?? null,
    provenance: prov,
    human_router_approved: approved === true || input.human_router_approved === true,
    seal: input.seal ?? null,
    created_at,
    updated_at: input.updated_at ? String(input.updated_at) : created_at,
  };
  return env;
}

export function validateEnvelope(env) {
  const errors = [];
  if (!isPlainObject(env)) return { ok: false, errors: ["envelope must be an object"] };
  if (typeof env.envelope_id !== "string" || !env.envelope_id) errors.push("envelope_id must be a non-empty string");
  if (!ENVELOPE_KINDS.includes(env.kind)) errors.push(`kind must be one of ${ENVELOPE_KINDS.join("|")} (got ${JSON.stringify(env.kind)})`);
  if (!DELIVERY_STATES.includes(env.delivery_state)) errors.push(`delivery_state must be one of ${DELIVERY_STATES.join("|")} (got ${JSON.stringify(env.delivery_state)})`);
  for (const f of ["from", "to"]) {
    if (env[f] !== null && env[f] !== undefined && typeof env[f] !== "string") errors.push(`${f} must be a string or null`);
  }
  if (!Array.isArray(env.refs) || env.refs.some((x) => typeof x !== "string")) errors.push("refs must be an array of strings");
  if (env.attempts !== undefined && (!Number.isInteger(env.attempts) || env.attempts < 0)) errors.push("attempts must be a non-negative integer");
  errors.push(...validateProvenance(env.provenance ?? []));
  if (env.seal !== null && env.seal !== undefined) {
    if (!isPlainObject(env.seal)) errors.push("seal must be an object or null");
    else if (typeof env.seal.chronicle_hash !== "string" || !/^[0-9a-f]{64}$/.test(env.seal.chronicle_hash))
      errors.push("seal.chronicle_hash must be a 64-char lowercase hex sha256");
  }
  if (typeof env.created_at !== "string" || !env.created_at) errors.push("created_at must be a string");
  return { ok: errors.length === 0, errors };
}

/**
 * Seal an envelope with a deterministic SHA-256 chronicle hash. No secrets,
 * no keys: anyone can recompute and verify it. Returns a new envelope.
 */
export function sealEnvelope(env, { runner = null, clock } = {}) {
  if (!isPlainObject(env)) throw new SchemaError("envelope must be an object");
  const seal = {
    alg: "sha256",
    chronicle_hash: chronicleHash(env),
    sealed_at: nowIso(clock),
    runner: runner ?? null,
    fields: [...SEALED_FIELDS],
  };
  return { ...env, seal };
}

/**
 * Verify a seal. Returns { ok, sealed, expected, actual, reason }.
 */
export function verifySeal(env) {
  if (!isPlainObject(env) || !isPlainObject(env.seal)) {
    return { ok: false, sealed: false, expected: null, actual: null, reason: "envelope is not sealed" };
  }
  const actual = chronicleHash(env);
  const expected = env.seal.chronicle_hash ?? null;
  const ok = typeof expected === "string" && expected === actual;
  return { ok, sealed: true, expected, actual, reason: ok ? null : "chronicle hash mismatch: content changed after sealing" };
}
