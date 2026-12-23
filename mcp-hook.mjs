// Between-Post MCP hook (Tessel Bridgewick).
// Dependency-injected: Glasswing's mcp/ server passes its own registerTool,
// a getGraph() that returns { nodes, edges }, and an EnvelopeRouter.
import { ENVELOPE_KINDS, CLIENT_KINDS } from "./schema/constants.mjs";
import { routeToSister } from "./router/sister-router.mjs";
import { EnvelopeRouter } from "./router/dispatcher.mjs";
import { mapRoads, listDanglingAndIslands, resolveBoardNodes } from "./roads/roads.mjs";
import { assertNoSecrets } from "./adapters/secret-guard.mjs";
import * as defaultAdapters from "./adapters/index.mjs";

const obj = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: true });

export const BETWEEN_POST_TOOL_DEFS = Object.freeze([
  {
    name: "route_to_sister",
    description: "Suggest which sister (person) should receive a topic, with reasons. Returns a draft envelope that stays local_only until Seaside, the human router, approves. Never sends.",
    inputSchema: obj({
      topic: { type: "string", description: "Short topic label" },
      query: { type: "string", description: "Free-text question or request" },
      from: { type: "string", description: "Who is asking" },
      room: { type: "string" },
      refs: { type: "array", items: { type: "string" } },
      limit: { type: "integer", minimum: 1, default: 5 },
    }),
  },
  {
    name: "send_envelope",
    description: "Queue a Between-Post envelope (always starts local_only). It is relayed only when approved === true, meaning the human router approved it; otherwise it stays local_only.",
    inputSchema: obj({
      envelope: { type: "object", description: "Envelope fields: kind, from, to, room, topic, subject, body, refs" },
      kind: { type: "string", enum: [...ENVELOPE_KINDS] },
      from: { type: "string" },
      to: { type: "string" },
      body: {},
      transport: { type: "string", description: "seaside_v1 | host_mcp | xdc_bridge | custom" },
      approved: { type: "boolean", default: false, description: "Human router approval. Defaults to false." },
      seal: { type: "boolean", default: false },
    }),
  },
  {
    name: "envelope_status",
    description: "Current delivery state and full transition history of an envelope.",
    inputSchema: obj({ envelope_id: { type: "string" } }, ["envelope_id"]),
  },
  {
    name: "map_roads",
    description: "Walk the community graph from a root along road/parent/owns edges; returns reachable nodes, edges, dangling roads and islands.",
    inputSchema: obj({
      root: { type: "string", description: "Node id, name or slug. Omit for the whole graph." },
      depth: { type: "integer", minimum: 0, default: 2 },
    }),
  },
  {
    name: "list_dangling_and_islands",
    description: "Road Watch: every dangling road (target not on the board yet) and every island project.",
    inputSchema: obj({}),
  },
]);

function looksLikeClientPayload(a) {
  if (typeof a === "string") return true;
  if (!a || typeof a !== "object") return false;
  return a.jsonrpc !== undefined || a.method !== undefined || a.function !== undefined || Array.isArray(a.tool_calls) || a.tool !== undefined || a.tool_name !== undefined || a.state_patch !== undefined || (a.name !== undefined && a.arguments !== undefined);
}

function mcpWrap(value, isError = false) {
  return {
    content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
    structuredContent: value && typeof value === "object" ? value : { value },
    isError,
  };
}

/**
 * Register the five Between-Post tools.
 *
 * @param {(def: object, handler: (args: object, extra?: object) => Promise<object>) => void} registerTool
 *        Called once per tool as registerTool(toolDef, handler). If the function
 *        declares 3+ parameters it is called as registerTool(name, toolDef, handler).
 * @param {object} deps
 * @param {() => (object|Promise<object>)} [deps.getGraph]  returns { nodes, edges } (or an array of nodes)
 * @param {EnvelopeRouter} [deps.router]                   defaults to an in-memory router
 * @param {object} [deps.adapters]                         optional { assertNoSecrets, normalizeClientRequest, formatClientResponse }
 * @param {boolean} [deps.wrapMcp=true]                    wrap results as MCP content; false returns plain objects
 * @returns {{ tools: string[], handlers: Record<string, Function>, router: EnvelopeRouter }}
 */
export function registerBetweenPostTools(registerTool, { getGraph, router, adapters, wrapMcp = true } = {}) {
  if (typeof registerTool !== "function") throw new TypeError("registerTool must be a function");
  const r = router ?? new EnvelopeRouter();
  const guard = adapters?.assertNoSecrets ?? defaultAdapters.assertNoSecrets ?? assertNoSecrets;
  const graphOf = async () => (typeof getGraph === "function" ? await getGraph() : getGraph ?? { nodes: [], edges: [] });

  const handlers = {
    async route_to_sister(args = {}) {
      const { limit, ...rest } = args;
      return routeToSister(rest, await graphOf(), limit ? { limit } : {});
    },

    async send_envelope(args = {}) {
      const input = { ...(args.envelope && typeof args.envelope === "object" ? args.envelope : {}) };
      for (const k of ["envelope_id", "kind", "from", "to", "room", "topic", "subject", "body", "refs", "in_reply_to"]) {
        if (args[k] !== undefined && input[k] === undefined) input[k] = args[k];
      }
      // A caller can never smuggle approval inside the envelope itself.
      delete input.delivery_state;
      delete input.human_router_approved;
      if (input.provenance && !Array.isArray(input.provenance) && typeof input.provenance === "object") {
        input.provenance = { ...input.provenance, human_router_approved: false };
      }
      const queued = r.queueEnvelope(input, { seal: args.seal === true });
      const approved = args.approved === true;
      if (!approved) {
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
      const sent = await r.sendEnvelope(queued.envelope_id, { transport: args.transport, approved: true });
      return { ...sent, queued: true, relayed: sent.ok === true, envelope_id: queued.envelope_id };
    },

    async envelope_status(args = {}) {
      if (!args.envelope_id) throw new Error("envelope_id is required");
      return r.envelopeStatus(args.envelope_id);
    },

    async map_roads(args = {}) {
      const depth = args.depth === undefined ? 2 : Number(args.depth);
      return mapRoads(await graphOf(), { root: args.root, depth });
    },

    async list_dangling_and_islands() {
      return listDanglingAndIslands(await graphOf());
    },
  };

  const tools = [];
  for (const def of BETWEEN_POST_TOOL_DEFS) {
    const raw = handlers[def.name];
    const handler = async (args = {}, extra) => {
      try {
        guard(args ?? {});
        const client = extra?.client;
        let callArgs = args ?? {};
        // Only unwrap when the caller handed us a raw client payload; MCP
        // servers normally pass already-extracted tool arguments.
        if (client && adapters?.normalizeClientRequest && looksLikeClientPayload(args)) {
          callArgs = adapters.normalizeClientRequest(client, args).args;
        }
        const value = await raw(callArgs, extra);
        if (!wrapMcp) return value;
        if (client && adapters?.formatClientResponse) return adapters.formatClientResponse(client, value, { request: extra?.request });
        return mcpWrap(value);
      } catch (err) {
        const value = { ok: false, error: String(err?.message ?? err), code: err?.code ?? "tool_error" };
        if (!wrapMcp) return value;
        return mcpWrap(value, true);
      }
    };
    if (registerTool.length >= 3) registerTool(def.name, def, handler);
    else registerTool(def, handler);
    tools.push(def.name);
  }

  return { tools, handlers, router: r };
}

export { resolveBoardNodes, CLIENT_KINDS };
export default registerBetweenPostTools;
