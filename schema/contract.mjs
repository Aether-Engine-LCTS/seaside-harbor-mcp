// schema/contract.mjs — the shared Seaside harbor contract as plain constants + validators.
// Kept dependency-free so Tessel's schema/, roads/, router/ and adapters/ can import the same enums.
export {
  NODE_TYPES, NODE_STATES, EDGE_KINDS, SOURCES, CONTRACT_VERSION,
  slugify, makeId, splitId, isCanonicalId, toIsoUtc,
} from "../db/store.mjs";

export const DELIVERY_STATES = ["local_only", "relayed", "stranded", "acked"];
export const ENVELOPE_KINDS = ["message", "tool_call", "tool_result", "presence", "handoff", "sealed_letter"];
export const CLIENTS = ["grokbot", "chatgpt", "grok", "z", "shapes", "aicord", "seaside", "xdc"];

/** Core tools in Glasswing's slice (Pandora Dee Fae's six). */
export const CORE_TOOLS = ["search_people", "search_projects", "search_threads", "search_links", "where_is", "what_changed_since"];
/** Tools Tessel's slice mounts through registerTools(). */
export const ROUTER_TOOLS = ["route_to_sister", "send_envelope", "envelope_status", "map_roads", "list_dangling_and_islands"];
