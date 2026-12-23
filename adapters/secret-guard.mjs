// Boundary guard: keeps credentials out of MCP tool traffic and logs.
// Findings never echo the secret itself, only its kind and location.

export class SecretLeakError extends Error {
  constructor(findings) {
    super(`secret material refused at boundary: ${findings.map((f) => `${f.kind} at ${f.path}`).join(", ")}`);
    this.name = "SecretLeakError";
    this.code = "secret_refused";
    this.findings = findings;
  }
}

const VALUE_PATTERNS = [
  { kind: "nostr_nsec", re: /\bnsec1[02-9ac-hj-np-z]{20,}/i },
  { kind: "github_token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/ },
  { kind: "github_pat", re: /\bgithub_pat_[A-Za-z0-9_]{20,}/ },
  { kind: "openai_key", re: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}/ },
  { kind: "xai_key", re: /\bxai-[A-Za-z0-9_-]{20,}/ },
  { kind: "resend_key", re: /\bre_[A-Za-z0-9]{6,}_[A-Za-z0-9]{16,}/ },
  { kind: "bearer_token", re: /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/i },
  { kind: "private_key_pem", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
];

const SENSITIVE_KEY = /(?:^|[_.-])(?:password|passwd|pwd|secret|token|api[_-]?key|private[_-]?key|nsec|authorization|credential)s?(?:$|[_.-])/i;
const SAFE_KEY_SUFFIX = /(?:_id|_name|_type|_count|_url|_kind)$/i;

function isNonEmpty(v) {
  if (v === undefined || v === null) return false;
  if (typeof v === "string") return v.trim() !== "" && !/^(\$\{.*\}|<.*>|\*+|x+|redacted|null|none)$/i.test(v.trim());
  if (typeof v === "number") return true;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "object") return Object.keys(v).length > 0;
  return Boolean(v);
}

/**
 * Recursively scan strings, arrays and objects. Returns a list of
 * { kind, path } findings (empty when clean).
 */
export function scanForSecrets(value, path = "$", out = [], seen = new WeakSet()) {
  if (typeof value === "string") {
    for (const p of VALUE_PATTERNS) if (p.re.test(value)) out.push({ kind: p.kind, path });
    return out;
  }
  if (value === null || typeof value !== "object") return out;
  if (seen.has(value)) return out;
  seen.add(value);
  if (Array.isArray(value)) {
    value.forEach((v, i) => scanForSecrets(v, `${path}[${i}]`, out, seen));
    return out;
  }
  for (const [k, v] of Object.entries(value)) {
    const childPath = `${path}.${k}`;
    if (SENSITIVE_KEY.test(k) && !SAFE_KEY_SUFFIX.test(k) && isNonEmpty(v)) {
      out.push({ kind: "sensitive_key", path: childPath });
    }
    scanForSecrets(v, childPath, out, seen);
  }
  return out;
}

/** Throw SecretLeakError if any secret pattern is found; otherwise return the value. */
export function assertNoSecrets(value) {
  const findings = scanForSecrets(value);
  if (findings.length) throw new SecretLeakError(findings);
  return value;
}
