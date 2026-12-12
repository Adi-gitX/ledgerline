import type { EnvLike } from "../core/llm";

/**
 * Opt-in, cookieless Cloudflare Web Analytics. The site token is public by design (it is
 * embedded in every page that uses the beacon), so /api/config hands it to the UI, which loads
 * the beacon itself. Anything that does not look like a site token is ignored rather than
 * echoed, so a misconfigured value never reaches the page.
 */

export interface AnalyticsConfig {
  provider: "cloudflare";
  token: string;
}

const TOKEN_RE = /^[A-Za-z0-9]{16,64}$/;

export function analyticsFromEnv(e: EnvLike): AnalyticsConfig | null {
  const token = typeof e.CF_WEB_ANALYTICS_TOKEN === "string" ? e.CF_WEB_ANALYTICS_TOKEN.trim() : "";
  return TOKEN_RE.test(token) ? { provider: "cloudflare", token } : null;
}
