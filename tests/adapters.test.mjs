// Tessel's multi-client adapter + secret guard.
import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeClientRequest, formatClientResponse, normalizeClientKind, scanForSecrets, assertNoSecrets, SecretLeakError } from "../adapters/index.mjs";
import { guardTool } from "../adapters/tool-guard.mjs";
import { CLIENTS } from "../schema/contract.mjs";

// Fake samples assembled at runtime; no real credential appears here.
const FAKE = {
  nsec: "nsec1" + "q".repeat(58),
  ghp: "ghp_" + "A1b2".repeat(9),
  gho: "gho_" + "C3d4".repeat(9),
  pat: "github_pat_" + "Z9".repeat(20),
  sk: "sk-" + "k".repeat(32),
  xai: "xai-" + "x".repeat(32),
  resend: "re_" + "abc12345" + "_" + "Q".repeat(24),
  bearer: "Bearer " + "t0k".repeat(10),
  pem: "-----BEGIN " + "OPENSSH PRIVATE KEY-----",
};

test("secret guard catches every pattern and never echoes the secret", () => {
  for (const [name, v] of Object.entries(FAKE)) {
    const f = scanForSecrets({ a: [{ b: "x " + v }] });
    assert.ok(f.length >= 1, name);
    assert.equal(f[0].path, "$.a[0].b");
    assert.ok(!JSON.stringify(f).includes(v));
  }
  assert.equal(scanForSecrets({ password: "hunter2" })[0].kind, "sensitive_key");
  assert.equal(scanForSecrets({ api_key: "abc" }).length, 1);
  assert.equal(scanForSecrets({ password: "" }).length, 0);
  assert.equal(scanForSecrets({ token_id: "abc" }).length, 0);
  const clean = { topic: "Company Board", body: "Road: Lantern, Ghost Ship", secretary: "note" };
  assert.equal(assertNoSecrets(clean), clean);
});

test("every contract client normalizes to one MCP invocation", () => {
  for (const c of CLIENTS) {
    const n = normalizeClientRequest(c, { tool: "map_roads", args: { root: "Lantern" }, from: "mrrowr" });
    assert.deepEqual([n.client, n.tool, n.args, n.from], [c, "map_roads", { root: "Lantern" }, "mrrowr"]);
    assert.ok(n.provenance[0].source);
  }
  assert.equal(normalizeClientKind("webxdc"), "xdc");
  assert.throws(() => normalizeClientKind("clippy"), /unknown client/);
});

test("WebXDC JSON-RPC and state patches", () => {
  const a = normalizeClientRequest("xdc", { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "route_to_sister", arguments: { topic: "Storybook" } } });
  assert.deepEqual([a.tool, a.args, a.request_id], ["route_to_sister", { topic: "Storybook" }, 7]);
  const b = normalizeClientRequest("xdc", { jsonrpc: "2.0", id: "z", method: "list_dangling_and_islands" });
  assert.equal(b.tool, "list_dangling_and_islands");
  const c = normalizeClientRequest("xdc", { type: "state_patch", patch: [{ op: "add", path: "/p", value: 1 }], from: "vectoria" });
  assert.equal(c.tool, "xdc_state_sync");
  const d = normalizeClientRequest("xdc", { jsonrpc: "2.0", id: 3, method: "xdc.state_patch", params: { patch: { mood: "bright" }, room: "atelier" } });
  assert.deepEqual(d.args, { patch: { mood: "bright" }, room: "atelier" });
});

test("ChatGPT, Grok, Shapes, AICord, Z, Seaside, Grok Bot shapes", () => {
  assert.equal(normalizeClientRequest("chatgpt", { id: "call_1", function: { name: "envelope_status", arguments: "{\"envelope_id\":\"e\"}" } }).request_id, "call_1");
  assert.equal(normalizeClientRequest("chatgpt", { tool_calls: [{ id: "c2", function: { name: "map_roads", arguments: {} } }] }).tool, "map_roads");
  assert.deepEqual(normalizeClientRequest("grok", { name: "route_to_sister", arguments: "{\"query\":\"roads\"}" }).args, { query: "roads" });
  assert.equal(normalizeClientRequest("shapes", { tool: "send_envelope", parameters: { to: "x" }, sender: "s" }).from, "s");
  assert.equal(normalizeClientRequest("aicord", JSON.stringify({ tool_name: "map_roads", input: {} })).provenance[0].source, "discord");
  assert.equal(normalizeClientRequest("z", { tool: "map_roads" }).client, "z");
  assert.equal(normalizeClientRequest("seaside", { method: "map_roads", params: { depth: 1 } }).args.depth, 1);
  assert.equal(normalizeClientRequest("grokbot", { tool: "map_roads", arguments: { depth: 2 } }).args.depth, 2);
  assert.throws(() => normalizeClientRequest("grok", { hello: 1 }), /could not find a tool/);
});

test("secrets are refused at the adapter boundary", () => {
  assert.throws(() => normalizeClientRequest("chatgpt", { tool: "send_envelope", args: { body: FAKE.nsec } }), SecretLeakError);
  assert.throws(() => normalizeClientRequest("xdc", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "send_envelope", arguments: { h: FAKE.bearer } } }), SecretLeakError);
  assert.throws(() => normalizeClientRequest("grok", { name: "send_envelope", arguments: JSON.stringify({ api_key: "abc" }) }), SecretLeakError);
});

test("responses are formatted per client and leaks are withheld", () => {
  const r = { content: [{ type: "text", text: "{\"ok\":true}" }], structuredContent: { ok: true } };
  assert.deepEqual(formatClientResponse("xdc", r, { request_id: 7 }), { jsonrpc: "2.0", id: 7, result: { ok: true } });
  assert.equal(formatClientResponse("chatgpt", r, { request_id: "c" }).tool_call_id, "c");
  assert.equal(formatClientResponse("grok", r).role, "tool");
  assert.equal(formatClientResponse("shapes", { ok: 1 }).ok, true);
  assert.equal(formatClientResponse("aicord", { ok: 1 }).ok, true);
  assert.deepEqual(formatClientResponse("seaside", { a: 1 }).structuredContent, { a: 1 });
  const leak = formatClientResponse("xdc", { note: FAKE.xai }, { request_id: 2 });
  assert.equal(leak.error.code, -32000);
  assert.ok(!JSON.stringify(leak).includes(FAKE.xai));
});

test("guardTool: scans args, unwraps client payloads, ignores inner approval", async () => {
  const seen = [];
  const t = guardTool({ name: "send_envelope" }, (args) => { seen.push(args); return { got: args }; });
  const bad = await t.handler({ body: FAKE.ghp });
  assert.equal(bad.isError, true);
  assert.equal(bad.structuredContent.code, "secret_refused");

  const x = await t.handler({ client: "xdc", request: { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "send_envelope", arguments: { to: "m", approved: true } } } });
  assert.deepEqual(x, { jsonrpc: "2.0", id: 5, result: { got: { to: "m", approved: false } } });

  const wrong = await t.handler({ client: "grok", request: { tool: "map_roads", args: {} } });
  assert.equal(wrong.isError, true);
  assert.equal(seen.length, 1);
});
