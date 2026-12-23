import { CLIENT_KINDS } from "../schema/constants.mjs";
import { assertNoSecrets, SecretLeakError } from "./secret-guard.mjs";

export class AdapterError extends Error {
  constructor(message, code = "adapter_error") {
    super(message);
    this.name = "AdapterError";
    this.code = code;
  }
}

const CLIENT_ALIASES = Object.freeze({
  grok_bot: "grokbot",
  "grok-bot": "grokbot",
  openai: "chatgpt",
  gpt: "chatgpt",
  xai: "grok",
  "chat.z.ai": "z",
  zai: "z",
  shapes_inc: "shapes",
  "shapes.inc": "shapes",
  ai_cord: "aicord",
  webxdc: "xdc",
  mini_app: "xdc",
});

const CLIENT_SOURCE = Object.freeze({
  grokbot: "seaside",
  chatgpt: "seaside",
  grok: "seaside",
  z: "seaside",
  shapes: "seaside",
  aicord: "discord",
  seaside: "seaside",
  xdc: "xdc",
});

export function normalizeClientKind(client) {
  const c = String(client ?? "").trim().toLowerCase();
  const k = CLIENT_ALIASES[c] ?? c;
  if (!CLIENT_KINDS.includes(k)) throw new AdapterError(`unknown client: ${JSON.stringify(client)}`, "unknown_client");
  return k;
}

function parseMaybeJson(v) {
  if (typeof v !== "string") return v;
  const s = v.trim();
  if (!s) return {};
  try {
    return JSON.parse(s);
  } catch {
    throw new AdapterError("arguments were a string but not valid JSON", "bad_arguments");
  }
}

function isObj(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * Pull { tool, args, from, id, shape } out of the many request shapes
 * clients use.
 */
function extract(client, p) {
  if (typeof p === "string") p = parseMaybeJson(p);
  if (!isObj(p)) throw new AdapterError("payload must be an object", "bad_payload");

  // WebXDC state patch: { state_patch: {...} } / { xdc_state: {...} } / { patch: [...] , type: "state_patch" }
  const patch = p.state_patch ?? p.xdc_state ?? (p.type === "state_patch" || p.kind === "state_patch" ? p.patch ?? p.state : undefined);
  if (patch !== undefined && !p.method && !p.tool) {
    return { tool: p.target_tool ?? "xdc_state_sync", args: { patch, room: p.room ?? null }, from: p.from ?? p.sender ?? null, id: p.id ?? null, shape: "xdc_state_patch" };
  }

  // JSON-RPC 2.0 (WebXDC bridge, host /mcp, seaside)
  if (p.jsonrpc !== undefined || (p.method !== undefined && (p.params !== undefined || p.id !== undefined))) {
    const method = String(p.method ?? "");
    const params = isObj(p.params) || Array.isArray(p.params) ? p.params : {};
    if (method === "tools/call" || method === "tools.call" || method === "call_tool") {
      const tool = params.name ?? params.tool;
      const args = parseMaybeJson(params.arguments ?? params.args ?? params.input ?? {});
      return { tool, args, from: params.from ?? p.from ?? args?.from ?? null, id: p.id ?? null, shape: "jsonrpc_tools_call" };
    }
    if (method === "xdc.state_patch" || method === "state_patch" || method === "xdc/state") {
      return { tool: params.target_tool ?? "xdc_state_sync", args: { patch: params.patch ?? params.state ?? params, room: params.room ?? null }, from: params.from ?? p.from ?? null, id: p.id ?? null, shape: "xdc_state_patch" };
    }
    if (method.startsWith("tools/")) throw new AdapterError(`unsupported JSON-RPC method: ${method}`, "unsupported_method");
    const args = Array.isArray(params) ? { args: params } : { ...params };
    return { tool: method.replace(/^tools\//, ""), args, from: p.from ?? args.from ?? null, id: p.id ?? null, shape: "jsonrpc_method" };
  }

  // ChatGPT / OpenAI tool call: { function: { name, arguments } } or { tool_calls: [ { function } ] }
  const call = p.function ?? (Array.isArray(p.tool_calls) ? p.tool_calls[0]?.function ?? p.tool_calls[0] : undefined);
  if (call && isObj(call)) {
    const args = parseMaybeJson(call.arguments ?? call.args ?? {});
    return { tool: call.name, args, from: p.from ?? args?.from ?? null, id: p.id ?? p.call_id ?? p.tool_calls?.[0]?.id ?? null, shape: "function_call" };
  }

  // MCP-ish flat: { name, arguments } (Grok / xAI style tool use)
  if (p.name !== undefined && (p.arguments !== undefined || p.input !== undefined) && p.tool === undefined) {
    const args = parseMaybeJson(p.arguments ?? p.input ?? {});
    return { tool: p.name, args, from: p.from ?? args?.from ?? null, id: p.id ?? null, shape: "name_arguments" };
  }

  // Generic: { tool, args | arguments | parameters | input }
  if (p.tool !== undefined || p.tool_name !== undefined) {
    const rawArgs = p.args ?? p.arguments ?? p.parameters ?? p.input ?? {};
    const args = parseMaybeJson(rawArgs);
    return { tool: p.tool ?? p.tool_name, args, from: p.from ?? p.sender ?? p.user ?? args?.from ?? null, id: p.id ?? p.request_id ?? null, shape: "tool_args" };
  }

  throw new AdapterError(`could not find a tool call in ${client} payload`, "no_tool");
}

/**
 * Normalize any supported client's request into one MCP tool invocation:
 * { client, tool, args, from, provenance, request_id, shape }.
 * Runs the secret guard on the raw payload and the normalized args.
 */
export function normalizeClientRequest(client, rawPayload, { now = () => new Date() } = {}) {
  const kind = normalizeClientKind(client);
  assertNoSecrets(rawPayload);
  const x = extract(kind, rawPayload);
  if (typeof x.tool !== "string" || !x.tool.trim()) throw new AdapterError("tool name missing", "no_tool");
  let args = x.args ?? {};
  if (!isObj(args)) args = { value: args };
  const from = x.from === undefined || x.from === null ? null : isObj(x.from) ? x.from.id ?? x.from.name ?? null : String(x.from);
  const out = {
    client: kind,
    tool: x.tool.trim(),
    args,
    from,
    provenance: [{ source: CLIENT_SOURCE[kind], ref: `client:${kind}`, at: new Date(now()).toISOString(), shape: x.shape }],
    request_id: x.id ?? null,
    shape: x.shape,
  };
  assertNoSecrets(out.args);
  return out;
}

function toText(result) {
  if (typeof result === "string") return result;
  return JSON.stringify(result, null, 2);
}

function unwrap(mcpResult) {
  // Accept a plain value, or an MCP result { content: [{type:"text", text}], structuredContent, isError }
  if (isObj(mcpResult) && Array.isArray(mcpResult.content)) {
    const structured = mcpResult.structuredContent;
    const text = mcpResult.content.filter((c) => c && c.type === "text").map((c) => c.text).join("\n");
    return { value: structured !== undefined ? structured : text, text: text || toText(structured), isError: Boolean(mcpResult.isError) };
  }
  const isError = isObj(mcpResult) && (mcpResult.isError === true || mcpResult.ok === false && mcpResult.error !== undefined);
  return { value: mcpResult, text: toText(mcpResult), isError: Boolean(isError) };
}

/**
 * Format an MCP tool result back into the shape the calling client expects.
 * `opts.request` may be the normalized request (for request_id) or the raw one.
 */
export function formatClientResponse(client, mcpResult, opts = {}) {
  const kind = normalizeClientKind(client);
  const reqId = opts.request_id ?? opts.request?.request_id ?? opts.request?.id ?? null;
  const { value, text, isError } = unwrap(mcpResult);
  try {
    assertNoSecrets(value);
  } catch (err) {
    if (err instanceof SecretLeakError) {
      const safe = { error: "response withheld: secret material detected at boundary", findings: err.findings };
      return formatClientResponse(kind, { ...safe, isError: true }, opts);
    }
    throw err;
  }

  switch (kind) {
    case "xdc":
      return isError
        ? { jsonrpc: "2.0", id: reqId, error: { code: -32000, message: typeof value === "string" ? value : value?.error ?? text } }
        : { jsonrpc: "2.0", id: reqId, result: value };
    case "chatgpt":
      return { tool_call_id: reqId, output: text, is_error: isError };
    case "grok":
      return { role: "tool", tool_call_id: reqId, content: text };
    case "shapes":
    case "aicord":
      return { ok: !isError, reply: text, data: value };
    case "z":
      return { ok: !isError, content: text, data: value };
    case "grokbot":
    case "seaside":
    default:
      return { content: [{ type: "text", text }], structuredContent: isObj(value) || Array.isArray(value) ? value : { value }, isError };
  }
}
