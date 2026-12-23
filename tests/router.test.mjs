// Tessel's Between-Post router: envelope schema + seals, EnvelopeLog, route_to_sister, approval gate.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createEnvelope, validateEnvelope, sealEnvelope, verifySeal, canonicalJson, chronicleHash,
} from "../schema/envelope.mjs";
import { DELIVERY_STATES, ENVELOPE_KINDS } from "../schema/contract.mjs";
import { EnvelopeLog, EnvelopeRouter, routeToSister } from "../router/index.mjs";
import { openStore } from "../db/store.mjs";
import { seed } from "../db/seed.mjs";
import { graphFromStore } from "../roads/store-graph.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "harbor-router-"));

test("envelope schema uses the contract enums and starts local_only, unapproved", () => {
  assert.deepEqual(DELIVERY_STATES, ["local_only", "relayed", "stranded", "acked"]);
  assert.ok(ENVELOPE_KINDS.includes("sealed_letter"));
  const e = createEnvelope({ from: "person:tessel", to: "person:muse", body: "hi", refs: "project:company-board" });
  assert.equal(e.delivery_state, "local_only");
  assert.equal(e.human_router_approved, false);
  assert.deepEqual(e.refs, ["project:company-board"]);
  assert.deepEqual(validateEnvelope(e), { ok: true, errors: [] });
  assert.equal(validateEnvelope({ ...e, delivery_state: "lost" }).ok, false);
  assert.equal(validateEnvelope({ ...e, kind: "shout" }).ok, false);
});

test("seal: deterministic chronicle hash, key-order independent, tamper-evident", () => {
  const e = createEnvelope({ envelope_id: "env_1", kind: "sealed_letter", from: "person:tessel", to: "person:glasswing", body: { note: "page 3", n: 1 }, created_at: "2026-12-22T00:00:00.000Z" });
  const s = sealEnvelope(e, { runner: "tessel" });
  assert.match(s.seal.chronicle_hash, /^[0-9a-f]{64}$/);
  assert.equal(verifySeal(s).ok, true);
  const reordered = Object.fromEntries(Object.entries(s).reverse());
  reordered.body = { n: 1, note: "page 3" };
  assert.equal(chronicleHash(reordered), s.seal.chronicle_hash);
  assert.equal(canonicalJson({ b: 1, a: 2 }), canonicalJson({ a: 2, b: 1 }));
  assert.equal(verifySeal({ ...s, delivery_state: "relayed", attempts: 2 }).ok, true, "delivery changes don't break the seal");
  for (const change of [{ body: "edited" }, { to: "person:mallory" }, { from: "person:x" }]) assert.equal(verifySeal({ ...s, ...change }).ok, false);
  assert.equal(verifySeal(e).sealed, false);
});

test("EnvelopeLog: append-only JSONL, replay, queries, illegal transitions", () => {
  const p = path.join(tmp(), "deep", "envelopes.jsonl");
  const log = new EnvelopeLog(p);
  log.appendCreated({ envelope_id: "a", to: "person:muse", delivery_state: "local_only" });
  log.appendCreated({ envelope_id: "b", to: "person:fae", delivery_state: "local_only" });
  log.appendTransition("a", "stranded", { attempts: 1, last_error: "timeout" });
  log.appendTransition("a", "relayed", { attempts: 2 });
  log.appendTransition("b", "relayed");
  log.appendTransition("b", "acked");
  assert.equal(fs.readFileSync(p, "utf8").trim().split("\n").length, 6);
  const again = new EnvelopeLog(p);
  assert.equal(again.get("a").delivery_state, "relayed");
  assert.equal(again.get("b").delivery_state, "acked");
  assert.deepEqual(again.query({ delivery_state: "acked" }).map((e) => e.envelope_id), ["b"]);
  assert.deepEqual(again.query({ target: "PERSON:MUSE" }).map((e) => e.envelope_id), ["a"]);
  assert.throws(() => again.appendTransition("b", "relayed"), /illegal transition/);
  assert.throws(() => again.appendCreated({ envelope_id: "a" }), /already exists/);
  fs.appendFileSync(p, "{torn\n");
  assert.equal(new EnvelopeLog(p).corrupt.length, 1);
  const mem = new EnvelopeLog();
  assert.equal(mem.inMemory, true);
});

test("route_to_sister over the seeded store: owners rank, draft stays local_only", () => {
  const dir = tmp();
  const store = openStore({ dataDir: dir });
  seed(store);
  const g = graphFromStore(store);
  const r = routeToSister({ topic: "Storybook", query: "storybook lineage", from: "person:tessel" }, g);
  assert.equal(r.recommended, "person:muse", "Muse owns Storybook");
  assert.ok(r.candidates[0].reasons.some((x) => /owns matching project Storybook/.test(x)));
  assert.equal(r.draft_envelope.delivery_state, "local_only");
  assert.equal(r.draft_envelope.human_router_approved, false);
  assert.equal(r.draft_envelope.provenance[0].human_router_approved, false);
  assert.equal(r.draft_envelope.kind, "handoff");

  const none = routeToSister({ topic: "quantum basket weaving" }, g);
  assert.equal(none.recommended, null);
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("approval gate: nothing leaves local_only unless approved === true", async () => {
  let calls = 0;
  const router = new EnvelopeRouter({ transports: { seaside_v1: async () => { calls++; return { ok: true }; } } });
  const q = router.queueEnvelope({ to: "person:muse", body: "hi" });
  for (const opts of [{ transport: "seaside_v1" }, { transport: "seaside_v1", approved: false }, { transport: "seaside_v1", approved: "true" }, { transport: "seaside_v1", approved: 1 }]) {
    const res = await router.sendEnvelope(q.envelope_id, opts);
    assert.equal(res.refused, true);
    assert.equal(res.envelope.delivery_state, "local_only");
  }
  assert.equal(calls, 0);
});

test("approved sends: relayed, stranded with attempts/last_error, retry, acked; persisted", async () => {
  const p = path.join(tmp(), "envelopes.jsonl");
  let down = true;
  const router = new EnvelopeRouter({
    logPath: p,
    transports: {
      host_mcp: async () => { if (down) throw new Error("host unreachable"); return { ok: true }; },
      xdc_bridge: async () => ({ ok: false, error: "peer offline" }),
    },
  });
  const q = router.queueEnvelope({ kind: "sealed_letter", to: "person:glasswing", body: "page 3" }, { runner: "tessel" });
  assert.ok(q.seal);
  const s1 = await router.sendEnvelope(q.envelope_id, { transport: "host_mcp", approved: true });
  assert.equal(s1.envelope.delivery_state, "stranded");
  assert.equal(s1.envelope.last_error, "host unreachable");
  const s2 = await router.sendEnvelope(q.envelope_id, { transport: "xdc_bridge", approved: true });
  assert.equal(s2.envelope.attempts, 2);
  assert.equal(s2.envelope.last_error, "peer offline");
  down = false;
  const s3 = await router.sendEnvelope(q.envelope_id, { transport: "host_mcp", approved: true });
  assert.equal(s3.envelope.delivery_state, "relayed");
  assert.equal(router.ackEnvelope(q.envelope_id, { by: "person:glasswing" }).delivery_state, "acked");
  const st = router.envelopeStatus(q.envelope_id);
  assert.deepEqual(st.history.map((h) => h.to_state), ["local_only", "stranded", "stranded", "relayed", "acked"]);
  assert.equal(st.seal_ok, true);
  assert.equal(new EnvelopeRouter({ logPath: p }).envelopeStatus(q.envelope_id).delivery_state, "acked");
  assert.equal(router.envelopeStatus("missing").found, false);
});

test("tampered sealed letter is stranded, never relayed; unknown transport strands", async () => {
  let calls = 0;
  const router = new EnvelopeRouter({ transports: { seaside_v1: async () => { calls++; } } });
  const a = router.queueEnvelope({ to: "x", body: "y" });
  assert.match((await router.sendEnvelope(a.envelope_id, { transport: "pigeon", approved: true })).reason, /unknown transport/);
  const b = router.queueEnvelope({ kind: "sealed_letter", to: "x", body: "sealed" });
  router.log.records.find((r) => r.envelope_id === b.envelope_id).envelope.body = "edited";
  const r2 = await router.sendEnvelope(b.envelope_id, { transport: "seaside_v1", approved: true });
  assert.equal(r2.stranded, true);
  assert.match(r2.reason, /seal verification failed/);
  assert.equal(calls, 0);
});
