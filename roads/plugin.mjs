// roads/plugin.mjs — Tessel Bridgewick's roads slice as a Seaside harbor plugin.
//
//   SEASIDE_HARBOR_PLUGINS=./router/plugin.mjs,./roads/plugin.mjs node mcp/server.mjs
//
// Mounts map_roads and list_dangling_and_islands, wired to Glasswing's store
// (store.dangling(), store.islands(), store.roadCount(), store.edgesOf(), store.resolve()).
import { BETWEEN_POST_TOOL_DEFS } from "../mcp-hook.mjs";
import { guardTool } from "../adapters/tool-guard.mjs";
import { mapRoadsFromStore, roadWatchFromStore, graphFromStore } from "./store-graph.mjs";

export const ROADS_TOOL_NAMES = Object.freeze(["map_roads", "list_dangling_and_islands"]);
export const OWNER = "tessel/roads";

export function roadsTools(store) {
  const defs = Object.fromEntries(BETWEEN_POST_TOOL_DEFS.map((d) => [d.name, d]));
  return [
    guardTool(
      { ...defs.map_roads, annotations: { readOnlyHint: true } },
      (args) => mapRoadsFromStore(store, { root: args.root, depth: args.depth }),
    ),
    guardTool(
      { ...defs.list_dangling_and_islands, annotations: { readOnlyHint: true } },
      () => roadWatchFromStore(store),
    ),
  ];
}

export function register(api) {
  return api.registerTools(roadsTools(api.store), { owner: OWNER });
}

export { graphFromStore, mapRoadsFromStore, roadWatchFromStore };
export default register;
