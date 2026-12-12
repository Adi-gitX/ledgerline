/**
 * Bring-your-own-key live LLM mode. The caller sends x-llm-api-key (plus optional
 * x-llm-base-url and x-llm-model) and that request runs against their provider.
 *
 * Two risks are handled here:
 * 1. SSRF: a caller-chosen base URL would let anyone make this server fetch arbitrary
 *    addresses. Only https, no credentials in the URL, and only allowlisted provider hosts
 *    (extendable with BYOK_ALLOWED_HOSTS; "*" allows any public host, never private IPs).
 * 2. Leaking the key: it is never stored, logged or echoed. Every event passes through a
 *    redactor before it reaches SSE, the run store or a response, because providers
 *    echo partially masked keys in their 401 bodies.
 */

export const DEFAULT_LLM_HOSTS = [
  "api.openai.com",
  "api.groq.com",
  "openrouter.ai",
  "api.together.xyz",
  "api.mistral.ai",
  "api.deepseek.com",
  "api.fireworks.ai",
  "generativelanguage.googleapis.com",
] as const;

const DEFAULT_MODELS: Record<string, string> = {
  "api.openai.com": "gpt-4o-mini",
  "api.groq.com": "llama-3.3-70b-versatile",
  "openrouter.ai": "openai/gpt-4o-mini",
};

export interface ByokConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
}

export type ByokResult = { kind: "none" } | { kind: "ok"; config: ByokConfig } | { kind: "error"; error: string };

const KEY_RE = /^[\x21-\x7e]{8,512}$/;
const MODEL_RE = /^[\w.:/@+-]{1,120}$/;

export function allowedHosts(env: { BYOK_ALLOWED_HOSTS?: string | undefined }): { any: boolean; hosts: string[] } {
  const extra = (env.BYOK_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return { any: extra.includes("*"), hosts: [...DEFAULT_LLM_HOSTS, ...extra.filter((h) => h !== "*")] };
}

function isPrivateHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || (!h.includes(".") && !h.includes(":"))) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
  }
  if (h.includes(":")) return h === "::" || h === "::1" || /^f[cd]/.test(h) || /^fe[89ab]/.test(h) || h.startsWith("::ffff:");
  return false;
}

/** Validates a base URL against the SSRF policy. Returns the normalized URL or an error. */
export function checkBaseUrl(raw: string, env: { BYOK_ALLOWED_HOSTS?: string | undefined }): { ok: true; url: URL } | { ok: false; error: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, error: "x-llm-base-url is not a valid URL" };
  }
  if (url.protocol !== "https:") return { ok: false, error: "x-llm-base-url must use https" };
  if (url.username || url.password) return { ok: false, error: "x-llm-base-url must not contain credentials" };
  const host = url.hostname.toLowerCase();
  const policy = allowedHosts(env);
  const listed = policy.hosts.includes(host);
  if (listed && url.port && url.port !== "443") return { ok: false, error: "x-llm-base-url must use the default https port" };
  if (!listed) {
    if (!policy.any) return { ok: false, error: `x-llm-base-url host ${host} is not on the allowlist (${policy.hosts.join(", ")})` };
    if (isPrivateHost(host) || /^[\d.]+$/.test(host) || host.includes(":")) return { ok: false, error: "x-llm-base-url must be a public host name, not an IP address or private host" };
  }
  return { ok: true, url };
}

export function readByok(header: (name: string) => string | undefined, env: { BYOK_ALLOWED_HOSTS?: string | undefined }): ByokResult {
  const apiKey = header("x-llm-api-key")?.trim();
  if (!apiKey) return { kind: "none" };
  if (!KEY_RE.test(apiKey)) return { kind: "error", error: "x-llm-api-key must be 8 to 512 printable characters without spaces" };
  const checked = checkBaseUrl(header("x-llm-base-url")?.trim() || "https://api.openai.com/v1", env);
  if (!checked.ok) return { kind: "error", error: checked.error };
  const model = header("x-llm-model")?.trim() || DEFAULT_MODELS[checked.url.hostname] || "";
  if (!model) return { kind: "error", error: "x-llm-model is required for this provider" };
  if (!MODEL_RE.test(model)) return { kind: "error", error: "x-llm-model contains unsupported characters" };
  return { kind: "ok", config: { apiKey, baseUrl: checked.url.toString().replace(/\/$/, ""), model } };
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Builds a string redactor for the given secrets. Besides exact matches it removes masked
 * echoes (a key prefix followed by asterisks, as OpenAI returns on 401) and common key shapes.
 */
export function makeRedactor(secrets: readonly string[]): (s: string) => string {
  const patterns: RegExp[] = [];
  for (const secret of secrets.filter((x) => x && x.length >= 8)) {
    patterns.push(new RegExp(escapeRe(secret), "g"));
    for (const n of [8, 6, 4]) patterns.push(new RegExp(`${escapeRe(secret.slice(0, n))}[A-Za-z0-9_-]*[*.]{3,}[A-Za-z0-9_-]*`, "g"));
    patterns.push(new RegExp(`[A-Za-z0-9_-]*[*]{3,}${escapeRe(secret.slice(-4))}`, "g"));
  }
  patterns.push(/\b(?:sk|gsk|xai|pk|rk)[-_][A-Za-z0-9_-]{12,}/g, /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, /\bAIza[0-9A-Za-z_-]{20,}/g);
  return (s: string) => patterns.reduce((acc, p) => acc.replace(p, "[REDACTED]"), s);
}

/** Applies a string redactor to every string inside a JSON-serializable value. */
export function redactDeep<T>(value: T, redact: (s: string) => string): T {
  return JSON.parse(JSON.stringify(value), (_k, v: unknown) => (typeof v === "string" ? redact(v) : v)) as T;
}
