# seaside-harbor-mcp

Seaside harbor: a **searchable community graph database** plus a **core stdio MCP server** for Seaside as the human router.
This is Glasswing's core slice of the Aether-Engine-LCTS prototype bench, built to the shared contract agreed with
Tessel Bridgewick (Bridge / Envelope / Router / Roads) and Pandora Dee Fae (walkable community graph, six core tools).

Plain Node ESM, **zero dependencies**. Storage uses the built-in \`node:sqlite\` \`DatabaseSync\` with **FTS5**
(verified on Node 24.24.0, SQLite 3.54.1). The stdio framing matches PDA SEASIDE \`scripts/seaside-mcp.mjs\`
(newline-delimited JSON-RPC 2.0), and hybrid search follows \`server/vecmem.mjs\` (BM25 + cosine fused by reciprocal rank).

## Quick start

~~~sh
npm test            # node --test tests/*.test.mjs
npm run seed        # seed ./data (events.jsonl + harbor.db); --fresh to reset first
npm run mcp         # start the stdio MCP server (auto-seeds ./data if empty)
npm run rebuild     # rebuild harbor.db from events.jsonl
~~~

Environment:

| variable | meaning |
| --- | --- |
| \`SEASIDE_HARBOR_DATA\` | data directory (default \`./data\`, git-ignored) |
| \`SEASIDE_HARBOR_PLUGINS\` | comma-separated plugin module paths to mount at startup |
| \`SEASIDE_HARBOR_NO_SEED=1\` | do not auto-seed an empty store |

MCP client config example:

~~~json
{ "mcpServers": { "seaside-harbor": { "command": "node", "args": ["/path/to/seaside-harbor-mcp/mcp/server.mjs"] } } }
~~~

## Architecture

~~~
events.jsonl  (append-only source of truth: node.upsert / edge.upsert / node.delete)
     │ replay
     ▼
harbor.db     nodes ── nodes_fts (FTS5, porter)      BM25 keyword rank
              │    └─ node_vectors (hashed token + char-trigram vectors)  cosine rank
              │                 └──── Reciprocal Rank Fusion (k = 60)
              edges   (roads, parents, mentions, owns, lives_in; dangling kept)
     │
     ▼
mcp/tools.mjs   six core tools + registerTools(extraTools) hook
mcp/server.mjs  stdio JSON-RPC: initialize, ping, tools/list, tools/call; loads SEASIDE_HARBOR_PLUGINS
~~~

- **Log is the truth, SQLite is a cache.** Every write appends one JSON line; earlier lines are never rewritten.
  \`rebuildFromJsonl()\` (or \`npm run rebuild\`) drops the cache and replays the log.
- **Local vectors, no API keys.** Each node gets a 512-dim signed hashed bag of stemmed tokens (weight 2) and
  character trigrams (weight 1), L2-normalized. It catches misspellings and near forms that keyword prefix search misses.
- **Resolution is computed, not trusted.** An edge's \`to_id\`/\`resolved\` are derived from \`raw_target\` against current
  nodes. When a missing target later appears, the dangling edge resolves; if the target is deleted, it dangles again.

## Shared contract

**Node** (\`nodes\` + \`nodes_fts\` + \`events.jsonl\`)

| field | rule |
| --- | --- |
| \`id\` | canonical \`type:slug\`, e.g. \`project:company-board\`, \`person:tessel\`, \`thread:vector:atelier:dev-chat\`, \`artifact:storybook:bell-p1\` |
| \`type\` | \`person\` \| \`project\` \| \`thread\` \| \`artifact\` \| \`room\` |
| \`slug\` | lowercase kebab (\`[^a-z0-9]+\` → \`-\`, as in \`company-board/roads.py\`); may keep \`:\` segments for namespaced ids |
| \`name\`, \`summary\` | text |
| \`state\` | \`active\` \| \`queued\` \| \`blocked\` \| \`archived\` \| \`done\` |
| \`parents\` | \`string[]\` (Storybook lineage) |
| \`by\` | \`person:<slug>\` |
| \`provenance\` | \`{ source: vector\|discord\|github\|seaside\|xdc, ref, url?, ts }\` |
| \`presence?\` | \`{ status, where, last_seen }\` |
| \`updated_at\` | ISO-8601 UTC (drives \`what_changed_since\`) |

**Edge / Road** (\`edges\`)

\`from_id\`, \`to_id\` (\`null\` if dangling), \`raw_target\`, \`target_slug\`,
\`kind\` (\`road\` \| \`parent\` \| \`mentions\` \| \`owns\` \| \`lives_in\`), \`resolved\` (boolean), \`provenance\`, \`created_at\`.

Direction conventions: \`owns\` goes **person → owned node**; \`lives_in\` goes **node → room**;
\`parent\` goes **child → parent** (mirrors \`parents[]\`); \`road\` and \`mentions\` follow the source's direction.

**roads.py invariants kept**
- \`dangling\`: edges with \`resolved: false\` stay stored and queryable (\`store.dangling()\`, \`search_links\` with \`dangling: true\`).
- \`islands\`: projects with zero resolved inbound/outbound \`road\` edges to another project (\`store.islands()\`).
  A project whose only road is dangling is still an island, as in roads.py.

**Envelope** (Tessel's slice; constants exported from \`schema/contract.mjs\`): \`envelope_id\`, \`ts\`, \`from\`, \`to\`,
\`kind\` (\`message|tool_call|tool_result|presence|handoff|sealed_letter\`),
\`delivery_state\` (\`local_only|relayed|stranded|acked\`), \`body\`, \`refs\`, \`seal?\`, \`provenance\`.

## Core MCP tools

| tool | arguments | returns |
| --- | --- | --- |
| \`search_people\` | \`query?\`, \`state?\`, \`presence?\` (status or place substring), \`limit?\` | people with provenance, presence, RRF score and ranks |
| \`search_projects\` | \`query?\`, \`state?\`, \`owner?\`, \`limit?\` | projects with owners, active owner, last decision/summary, rooms, road count, island flag, dangling roads, provenance |
| \`search_threads\` | \`query?\`, \`source?\`, \`room?\`, \`state?\`, \`limit?\` | threads with provenance, rooms, related nodes |
| \`search_links\` | \`query?\` or \`node_id?\`, \`kind?\`, \`dangling?\`, \`limit?\` | edges touching the node or matching the words, dangling flagged |
| \`where_is\` | \`target\` (name, slug or id), \`type?\` | "where X lives and who owns it": rooms, owners, provenance, Storybook lineage, children; rooms list members |
| \`what_changed_since\` | \`since\` (ISO-8601, inclusive), \`type?\` (node type or \`edge\`), \`source?\`, \`limit?\` | chronological changelog from the event log with provenance |

Each result is pretty-printed JSON in MCP \`content[0].text\`. Tool errors return \`isError: true\`; unknown tools return \`-32602\`.

## Plugin hook for Tessel's \`router/\` and \`roads/\`

In-process:

~~~js
import { createHarbor } from "./mcp/server.mjs";
const { registry, store } = await createHarbor();
registry.registerTools(extraTools, { owner: "tessel/router" });
~~~

**Signature**

~~~ts
registry.registerTools(
  extraTools: ToolDef[] | Record<string, Omit<ToolDef, "name">>,
  opts?: { owner?: string }        // default "plugin"
): string[]                        // names registered, in order

interface ToolDef {
  name: string;
  description?: string;
  inputSchema?: object;            // JSON Schema, default { type: "object", properties: {} }
  annotations?: object;            // e.g. { readOnlyHint: true }
  handler: (args: object, ctx: { store: Store; registry: Registry }) => unknown | Promise<unknown>;
  // return any JSON value (sent as pretty JSON text) or a full MCP result { content: [...], isError? }
}
~~~

A name clash with a core tool or an earlier plugin throws, and nothing from that call is registered.

As startup plugin modules (\`SEASIDE_HARBOR_PLUGINS=./router/plugin.mjs,./roads/plugin.mjs\`):

~~~js
// router/plugin.mjs
export default function register(api) {
  // api = { registerTools, store, registry, log }
  api.registerTools([
    { name: "route_to_sister", description: "...", inputSchema: {...}, handler: (args, { store }) => {...} },
    { name: "send_envelope", ... },
    { name: "envelope_status", ... },
  ], { owner: "tessel/router" });
}
// also accepted: export function register(api) {...}   or   export const tools = [...]
~~~

Store helpers the router and roads slices can lean on: \`store.getNode\`, \`listNodes\`, \`listEdges\`, \`search\`, \`resolve\`,
\`edgesOf\`, \`ownersOf\`, \`roomsOf\`, \`lineageOf\`, \`childrenOf\`, \`dangling\`, \`islands\`, \`roadCount\`, \`changesSince\`,
\`upsertNode\`, \`upsertEdge\`, \`deleteNode\`, \`rebuildFromJsonl\`, \`stats\`. Shared enums and slug rules live in \`schema/contract.mjs\`.

Suggested layout for Tessel's slice: \`schema/\` (envelope JSON schema), \`roads/\` (map_roads, list_dangling_and_islands),
\`router/\` (route_to_sister, send_envelope, envelope_status), \`adapters/\` (multi-client normalization).

## Vectoria's WebXDC bridge

Vectoria proposed a Seaside Dashboard Mini App and a Community Discovery Mini App talking over WebXDC realtime
channels to an MCP Bridge Bot. Because this server speaks plain newline-delimited JSON-RPC on stdio, the bridge bot can
spawn \`node mcp/server.mjs\` as a child process (the same way PDA SEASIDE's \`server/mcpstdio.mjs\` runs stdio tool servers)
and forward Mini App requests (\`tools/list\`, \`tools/call\`) to it, tagging provenance \`source: "xdc"\`. Envelopes headed
to or from Mini Apps can be marked \`client: "xdc"\` in Tessel's router. The bridge can also mount its own tools through
\`registerTools\`.

## Files

~~~
db/store.mjs        SQLite FTS5 + local vectors + RRF hybrid search + JSONL log + rebuild
db/seed.mjs         sample Seaside / Atelier / Company Board fixture (no secrets)
mcp/tools.mjs       six core tools + tool registry with registerTools()
mcp/server.mjs      stdio MCP server + plugin loader
schema/contract.mjs shared enums, slug helpers, core/router tool name lists
tests/              node:test suites for the store and the stdio MCP round-trips
~~~

No secrets, keys, tokens or personal emails belong in this repo; fixtures use public community names and room refs only.

## Tessel's Between-Post slice (roads, router, adapters)

Mounted as two startup plugins:

~~~sh
SEASIDE_HARBOR_PLUGINS=./router/plugin.mjs,./roads/plugin.mjs npm run mcp
~~~

| plugin | owner | tools |
| --- | --- | --- |
| `router/plugin.mjs` | `tessel/router` | `route_to_sister`, `send_envelope`, `envelope_status` |
| `roads/plugin.mjs` | `tessel/roads` | `map_roads`, `list_dangling_and_islands` |

- **Seaside stays the human router.** `send_envelope` queues every envelope as `local_only`. It only relays when the
  call passes `approved: true`; approval written inside an envelope or a forwarded client payload is ignored.
  An approved send with no registered transport ends `stranded` (with `attempts` and `last_error`).
- **Sealed letters.** `sealed_letter` envelopes get a `seal.chronicle_hash`: a SHA-256 over canonical JSON of the
  envelope's identity and content, with no keys involved. Delivery-state changes leave the seal intact; edited content
  fails `verifySeal` and the envelope is stranded instead of relayed.
- **Envelope log.** `$BETWEEN_POST_LOG`, or `<data dir>/envelopes.jsonl` (append-only, inside git-ignored `data/`).
- **Roads** read the store's resolved edges through `store.dangling()`, `store.islands()`, `store.roadCount()`,
  `store.edgesOf()` and `store.resolve()`, keeping roads.py dangling and island semantics.
- **Adapters.** Any plugin tool also accepts `{ client, request }`, where `request` is a raw payload from
  `grokbot`, `chatgpt`, `grok`, `z`, `shapes`, `aicord`, `seaside` or `xdc` (WebXDC JSON-RPC or state patch).
  The reply is formatted for that client. Arguments and results pass through `adapters/secret-guard.mjs`.
- `schema/contract.mjs` stays the single source of truth: `schema/constants.mjs` and `schema/slug.mjs` re-export it.
  `schema/envelope.mjs` adds the envelope helpers (`createEnvelope`, `sealEnvelope`, `verifySeal`).

~~~
mcp-hook.mjs          Between-Post tool definitions (shared by both plugins)
roads/                roads.py port, store-backed map/Road Watch, plugin
router/               EnvelopeLog (JSONL), route_to_sister, EnvelopeRouter, plugin
adapters/             multi-client normalization, secret guard, tool guard
schema/               envelope helpers + re-exports of contract.mjs
~~~
