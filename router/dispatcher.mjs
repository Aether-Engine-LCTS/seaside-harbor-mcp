import { EnvelopeLog } from "./envelope-log.mjs";
import { createEnvelope, validateEnvelope, sealEnvelope, verifySeal } from "../schema/envelope.mjs";

export class RouterError extends Error {
  constructor(message, code = "router_error") {
    super(message);
    this.name = "RouterError";
    this.code = code;
  }
}

/**
 * EnvelopeRouter: queues envelopes locally, and only relays them past
 * local_only when the human router (Seaside) has approved.
 *
 * Transports are pluggable adapters keyed by name:
 *   "seaside_v1", "host_mcp", "xdc_bridge", or any custom name.
 * A transport is either a function (envelope) => result, or an object
 * { send(envelope) => result }. Throwing, or returning { ok: false },
 * strands the envelope.
 */
export class EnvelopeRouter {
  constructor({ log, logPath = null, transports = {}, clock, guard } = {}) {
    this.log = log ?? new EnvelopeLog(logPath, { clock });
    this.transports = new Map();
    for (const [name, t] of Object.entries(transports)) this.registerTransport(name, t);
    this.clock = clock;
    this.guard = guard ?? null; // optional (value) => void, e.g. assertNoSecrets
  }

  registerTransport(name, transport) {
    const fn = typeof transport === "function" ? transport : transport?.send?.bind(transport);
    if (typeof fn !== "function") throw new RouterError(`transport ${name} must be a function or have send()`, "bad_transport");
    this.transports.set(name, fn);
    return this;
  }

  listTransports() {
    return [...this.transports.keys()];
  }

  #check(value) {
    if (this.guard) this.guard(value);
  }

  /**
   * Store an envelope as local_only. sealed_letter envelopes (or seal: true)
   * are sealed on queue.
   */
  queueEnvelope(input = {}, { seal = false, runner = null } = {}) {
    this.#check(input);
    let env = createEnvelope({ ...input, delivery_state: "local_only" }, { clock: this.clock });
    env.human_router_approved = false;
    const v = validateEnvelope(env);
    if (!v.ok) throw new RouterError(`invalid envelope: ${v.errors.join("; ")}`, "invalid_envelope");
    if (seal || env.kind === "sealed_letter") env = sealEnvelope(env, { runner, clock: this.clock });
    this.log.appendCreated(env);
    return this.log.get(env.envelope_id);
  }

  #resolve(envelopeOrId) {
    if (typeof envelopeOrId === "string") {
      const env = this.log.get(envelopeOrId);
      if (!env) throw new RouterError(`unknown envelope: ${envelopeOrId}`, "unknown_envelope");
      return env;
    }
    if (envelopeOrId && typeof envelopeOrId === "object") {
      const id = envelopeOrId.envelope_id;
      if (id && this.log.get(id)) return this.log.get(id);
      return this.queueEnvelope(envelopeOrId);
    }
    throw new RouterError("sendEnvelope needs an envelope id or envelope object", "bad_argument");
  }

  /**
   * Relay an envelope. Without approved === true it stays local_only and
   * returns { refused: true }. With approval it goes to the named transport
   * and becomes relayed on success or stranded (attempts++, last_error) on failure.
   */
  async sendEnvelope(envelopeOrId, { transport, approved = false } = {}) {
    const env = this.#resolve(envelopeOrId);
    const id = env.envelope_id;

    if (env.delivery_state === "acked") {
      return { ok: false, refused: true, reason: "envelope already acked", envelope: env };
    }
    if (approved !== true) {
      return {
        ok: false,
        refused: true,
        reason: "human router approval required: Seaside decides before anything leaves local_only",
        delivery_state: env.delivery_state,
        envelope: env,
      };
    }
    if (env.seal && !verifySeal(env).ok) {
      this.log.appendTransition(id, "stranded", {
        attempts: (env.attempts ?? 0) + 1,
        last_error: "seal verification failed: content changed after sealing",
      }, { allowSame: true });
      const after = this.log.get(id);
      return { ok: false, stranded: true, reason: after.last_error, envelope: after };
    }

    const name = transport ?? env.transport ?? null;
    const fn = name ? this.transports.get(name) : null;
    if (!fn) {
      this.log.appendTransition(id, "stranded", {
        attempts: (env.attempts ?? 0) + 1,
        last_error: name ? `unknown transport: ${name}` : "no transport specified",
        transport: name,
      }, { allowSame: true });
      const after = this.log.get(id);
      return { ok: false, stranded: true, reason: after.last_error, envelope: after };
    }

    const outbound = { ...env, human_router_approved: true, delivery_state: "relayed" };
    try {
      this.#check(env);
      const result = await fn(outbound);
      if (result && typeof result === "object" && result.ok === false) {
        throw new Error(result.error ?? result.reason ?? "transport reported failure");
      }
      this.log.appendTransition(id, "relayed", {
        attempts: (env.attempts ?? 0) + 1,
        last_error: null,
        transport: name,
        human_router_approved: true,
        transport_result: result === undefined ? null : sanitizeResult(result),
      });
      return { ok: true, delivery_state: "relayed", envelope: this.log.get(id) };
    } catch (err) {
      this.log.appendTransition(id, "stranded", {
        attempts: (env.attempts ?? 0) + 1,
        last_error: String(err?.message ?? err),
        transport: name,
      }, { allowSame: true });
      const after = this.log.get(id);
      return { ok: false, stranded: true, reason: after.last_error, envelope: after };
    }
  }

  /** Mark a relayed (or stranded-but-delivered) envelope as acked. */
  ackEnvelope(envelopeId, { by = null, note = null } = {}) {
    const env = this.log.get(envelopeId);
    if (!env) throw new RouterError(`unknown envelope: ${envelopeId}`, "unknown_envelope");
    this.log.appendTransition(envelopeId, "acked", { acked_by: by, ack_note: note });
    return this.log.get(envelopeId);
  }

  /** Current state plus full transition history. */
  envelopeStatus(envelopeId) {
    const env = this.log.get(envelopeId);
    if (!env) return { found: false, envelope_id: envelopeId, delivery_state: null, history: [] };
    const { history, ...rest } = env;
    return {
      found: true,
      envelope_id: envelopeId,
      delivery_state: env.delivery_state,
      attempts: env.attempts ?? 0,
      last_error: env.last_error ?? null,
      sealed: Boolean(env.seal),
      seal_ok: env.seal ? verifySeal(env).ok : null,
      envelope: rest,
      history,
    };
  }
}

function sanitizeResult(result) {
  try {
    return JSON.parse(JSON.stringify(result));
  } catch {
    return String(result);
  }
}
