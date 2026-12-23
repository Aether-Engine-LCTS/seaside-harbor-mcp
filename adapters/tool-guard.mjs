// Wraps plugin tool handlers with the secret guard and the multi-client adapter.
//
// - args are scanned with assertNoSecrets before the handler runs
// - if args carry { client, request } (a raw client payload), the request is
//   normalized with normalizeClientRequest and the reply formatted for that client
// - results are scanned too; a leak is withheld rather than returned
import { assertNoSecrets, SecretLeakError } from "./secret-guard.mjs";
import { normalizeClientRequest, formatClientResponse } from "./client-adapter.mjs";

function errorResult(err) {
  const value = { ok: false, error: err instanceof Error ? err.message : String(err), code: err?.code ?? "tool_error" };
  if (err instanceof SecretLeakError) value.findings = err.findings;
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }], structuredContent: value, isError: true };
}

export function guardTool(def, handler) {
  return {
    ...def,
    async handler(args = {}, ctx = {}) {
      try {
        let callArgs = args ?? {};
        let client = null;
        let requestId = null;
        if (callArgs && typeof callArgs === "object" && typeof callArgs.client === "string" && callArgs.request !== undefined) {
          const norm = normalizeClientRequest(callArgs.client, callArgs.request);
          if (norm.tool !== def.name) throw new Error(`client request names tool "${norm.tool}", not "${def.name}"`);
          client = norm.client;
          requestId = norm.request_id;
          // Approval is the human router's call: it can only come from the outer
          // MCP arguments, never from inside a forwarded client payload.
          const { approved: _inner, ...innerArgs } = norm.args ?? {};
          callArgs = { ...innerArgs, approved: callArgs.approved === true };
        }
        assertNoSecrets(callArgs);
        const value = await handler(callArgs, ctx);
        try {
          assertNoSecrets(value);
        } catch (err) {
          if (err instanceof SecretLeakError) return errorResult(err);
          throw err;
        }
        if (client) return formatClientResponse(client, value, { request_id: requestId });
        return value;
      } catch (err) {
        return errorResult(err);
      }
    },
  };
}
