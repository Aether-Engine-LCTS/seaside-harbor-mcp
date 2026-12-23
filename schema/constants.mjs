// Between-Post constants. The shared enums come from schema/contract.mjs, the single
// source of truth for nodes, edges, envelopes and clients (Glasswing's slice).
import { SOURCES, CLIENTS } from "./contract.mjs";

export {
  NODE_TYPES, NODE_STATES, EDGE_KINDS, CONTRACT_VERSION,
  DELIVERY_STATES, ENVELOPE_KINDS,
} from "./contract.mjs";

/** Provenance sources (contract name: SOURCES). */
export const PROVENANCE_SOURCES = SOURCES;
export { SOURCES };

/** Client kinds for the multi-client adapter (contract name: CLIENTS). */
export const CLIENT_KINDS = CLIENTS;
export { CLIENTS };

/** Legal delivery-state transitions for the envelope log. */
export const DELIVERY_TRANSITIONS = Object.freeze({
  local_only: Object.freeze(["relayed", "stranded"]),
  relayed: Object.freeze(["acked"]),
  stranded: Object.freeze(["relayed", "stranded", "acked"]),
  acked: Object.freeze([]),
});
