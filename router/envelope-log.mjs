import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { DELIVERY_STATES, DELIVERY_TRANSITIONS } from "../schema/constants.mjs";

export class EnvelopeLogError extends Error {
  constructor(message) {
    super(message);
    this.name = "EnvelopeLogError";
  }
}

/**
 * Append-only JSONL store of envelope events.
 *
 * Records:
 *   { seq, at, event: "created",    envelope_id, envelope }
 *   { seq, at, event: "transition", envelope_id, from_state, to_state, patch }
 *
 * Pass a file path for persistence, or nothing for in-memory mode.
 * Latest state per envelope_id is replayed from the records.
 */
export class EnvelopeLog {
  constructor(path = null, { clock } = {}) {
    this.path = path ?? null;
    this.clock = clock ?? (() => Date.now());
    this.records = [];
    this.corrupt = [];
    if (this.path) {
      mkdirSync(dirname(this.path), { recursive: true });
      this.reload();
    }
  }

  get inMemory() {
    return this.path === null;
  }

  now() {
    return new Date(this.clock()).toISOString();
  }

  /** Re-read the JSONL file (no-op in memory mode). */
  reload() {
    if (!this.path) return this.records.length;
    this.records = [];
    this.corrupt = [];
    if (!existsSync(this.path)) return 0;
    const text = readFileSync(this.path, "utf8");
    text.split("\n").forEach((line, i) => {
      if (!line.trim()) return;
      try {
        this.records.push(JSON.parse(line));
      } catch {
        this.corrupt.push({ line: i + 1 });
      }
    });
    return this.records.length;
  }

  #append(record) {
    const rec = { seq: this.records.length + 1, at: this.now(), ...record };
    if (this.path) appendFileSync(this.path, JSON.stringify(rec) + "\n", "utf8");
    this.records.push(rec);
    return rec;
  }

  /** Append a creation record. Refuses duplicate envelope_ids. */
  appendCreated(envelope) {
    if (!envelope || !envelope.envelope_id) throw new EnvelopeLogError("envelope_id is required");
    if (this.get(envelope.envelope_id)) throw new EnvelopeLogError(`envelope already exists: ${envelope.envelope_id}`);
    return this.#append({ event: "created", envelope_id: envelope.envelope_id, envelope: structuredClone(envelope) });
  }

  /** Append a state transition (or a patch-only update when to_state === current). */
  appendTransition(envelope_id, to_state, patch = {}, { allowSame = false } = {}) {
    const current = this.get(envelope_id);
    if (!current) throw new EnvelopeLogError(`unknown envelope: ${envelope_id}`);
    if (!DELIVERY_STATES.includes(to_state)) throw new EnvelopeLogError(`invalid delivery_state: ${to_state}`);
    const from = current.delivery_state;
    if (from !== to_state || !allowSame) {
      const legal = DELIVERY_TRANSITIONS[from] ?? [];
      if (!legal.includes(to_state)) {
        throw new EnvelopeLogError(`illegal transition ${from} -> ${to_state} for ${envelope_id}`);
      }
    }
    return this.#append({ event: "transition", envelope_id, from_state: from, to_state, patch: structuredClone(patch) });
  }

  /** Replay all records into a Map of envelope_id -> latest envelope state. */
  replay() {
    const latest = new Map();
    for (const r of this.records) {
      if (r.event === "created") {
        latest.set(r.envelope_id, { ...structuredClone(r.envelope), history: [{ seq: r.seq, at: r.at, event: "created", to_state: r.envelope.delivery_state }] });
      } else if (r.event === "transition") {
        const cur = latest.get(r.envelope_id);
        if (!cur) continue;
        Object.assign(cur, structuredClone(r.patch ?? {}), { delivery_state: r.to_state, updated_at: r.at });
        cur.history.push({ seq: r.seq, at: r.at, event: "transition", from_state: r.from_state, to_state: r.to_state, ...(r.patch?.last_error ? { last_error: r.patch.last_error } : {}) });
      }
    }
    return latest;
  }

  get(envelope_id) {
    return this.replay().get(envelope_id) ?? null;
  }

  all() {
    return [...this.replay().values()];
  }

  history(envelope_id) {
    return this.get(envelope_id)?.history ?? [];
  }

  /** Query latest states by envelope_id, delivery_state, and/or target (to). */
  query({ envelope_id, delivery_state, target } = {}) {
    let rows = this.all();
    if (envelope_id !== undefined) rows = rows.filter((e) => e.envelope_id === envelope_id);
    if (delivery_state !== undefined) rows = rows.filter((e) => e.delivery_state === delivery_state);
    if (target !== undefined) {
      const t = String(target).toLowerCase();
      rows = rows.filter((e) => (e.to ?? "").toLowerCase() === t);
    }
    return rows;
  }
}
