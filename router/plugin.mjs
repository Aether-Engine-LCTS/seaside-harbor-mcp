// router/plugin.mjs — Tessel Bridgewick's Between-Post router as a Seaside harbor plugin.
//
//   SEASIDE_HARBOR_PLUGINS=./router/plugin.mjs,./roads/plugin.mjs node mcp/server.mjs
//
// Mounts route_to_sister, send_envelope and envelope_status. Seaside stays the
// human router: envelopes are queued local_only and only relay when the call
// passes approved: true.
//
// Envelope log: $BETWEEN_POST_LOG if set, otherwise <store data dir>/envelopes.jsonl
// (data/ is git-ignored). In-memory stores keep an in-memory log.
import path from "node:path";
import { BETWEEN_POST_TOOL_DEFS } from "../mcp-hook.mjs";
import { guardTool } from "../adapters/tool-guard.mjs";
import { assertNoSecrets } from "../adapters/secret-guard.mjs";
import { EnvelopeRouter } from "./dispatcher.mjs";
import { routeToSister } from "./sister-router.mjs";
import { graphFromStore } from "../roads/store-graph.mjs";

export const ROUTER_TOOL_NAMES = Object.freeze(["route_to_sister", "send_envelope", "envelope_status"]);
export const OWNER = "tessel/router";

export function envelopeLogPath(store) {
  if (process.env.BETWEEN_POST_LOG) return process.env.BETWEEN_POST_LOG;
  const dir = store?.dataDir;
  if (!dir || dir === ":memory:" || store?.dbPath === ":memory:") return null;
  return path.join(dir, "envelopes.jsonl");
}

export function createRouterForStore(store, { transports = {} } = {}) {
  return new EnvelopeRouter({ logPath: envelopeLogPath(store), transports, guard: assertNoSecrets });
}

export function routerTools(store, router) {
  const defs = Object.fromEntries(BETWEEN_POST_TOOL_DEFS.map((d) => [d.name, d]));
  return [
    guardTool(
      { ...defs.route_to_sister, annotations: { readOnlyHint: true } },
      (args) => {
        const { limit, ...rest } = args;
        return routeToSister(rest, graphFromStore(store), limit ? { limit: Number(limit) } : {});
      },
    ),
    guardTool(
      { ...defs.send_envelope, annotations: { readOnlyHint: false } },
      async (args) => {
        const input = { ...(args.envelope && typeof args.envelope === "object" ? args.envelope : {}) };
        for (const k of ["envelope_id", "kind", "from", "to", "room", "topic", "subject", "body", "refs", "in_reply_to", "client"]) {
          if (args[k] !== undefined && input[k] === undefined) input[k] = args[k];
        }
        delete input.delivery_state;
        delete input.human_router_approved;
        delete input.seal;
        if (input.provenance && !Array.isArray(input.provenance) && typeof input.provenance === "object") {
          input.provenance = { ...input.provenance, human_router_approved: false };
        }
        const queued = router.queueEnvelope(input, { seal: args.seal === true || input.kind === "sealed_letter" });
        if (args.approved !== true) {
          return {
            ok: true,
            queued: true,
            relayed: false,
            envelope_id: queued.envelope_id,
            delivery_state: queued.delivery_state,
            note: "Held local_only: waiting for the human router (Seaside) to approve.",
            envelope: queued,
          };
        }
        const sent = await router.sendEnvelope(queued.envelope_id, { transport: args.transport, approved: true });
        return { ...sent, queued: true, relayed: sent.ok === true, envelope_id: queued.envelope_id };
      },
    ),
    guardTool(
      { ...defs.envelope_status, annotations: { readOnlyHint: true } },
      (args) => {
        if (!args.envelope_id) throw new Error("envelope_status needs 'envelope_id'");
        return router.envelopeStatus(args.envelope_id);
      },
    ),
  ];
}

export function register(api, opts = {}) {
  const router = opts.router ?? createRouterForStore(api.store, opts);
  api.registerTools(routerTools(api.store, router), { owner: OWNER });
  return router;
}

export default register;
