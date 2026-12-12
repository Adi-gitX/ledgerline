import type { AppConfig } from "./api";

/**
 * Cloudflare Web Analytics, only when the deployment sets a site token. It is cookieless and
 * stores nothing in the browser. Run ids are capability tokens that live in the query string,
 * so the beacon is skipped on any page opened with ?run= and runs with spa: false, which means
 * it never reports the URL again after a run id is added to it.
 */

export type AnalyticsState = "off" | "on" | "skipped-run-link" | "skipped-dnt";

const BEACON = "https://static.cloudflareinsights.com/beacon.min.js";
let state: AnalyticsState = "off";

export const analyticsState = (): AnalyticsState => state;

function prefersNoTracking(): boolean {
  const nav = navigator as Navigator & { globalPrivacyControl?: boolean };
  return nav.doNotTrack === "1" || nav.globalPrivacyControl === true;
}

export function startAnalytics(cfg: AppConfig | null): AnalyticsState {
  if (!cfg?.analytics || cfg.analytics.provider !== "cloudflare") return (state = "off");
  if (new URLSearchParams(location.search).has("run")) return (state = "skipped-run-link");
  if (prefersNoTracking()) return (state = "skipped-dnt");
  if (!document.querySelector(`script[src="${BEACON}"]`)) {
    const s = document.createElement("script");
    s.type = "module";
    s.src = BEACON;
    s.defer = true;
    s.dataset.cfBeacon = JSON.stringify({ token: cfg.analytics.token, spa: false });
    document.body.append(s);
  }
  return (state = "on");
}

export function analyticsNote(s: AnalyticsState): string {
  switch (s) {
    case "on":
      return "This deployment counts page loads with Cloudflare Web Analytics: no cookies, nothing stored in your browser, no personal data. Run links and later navigation inside the app are never reported.";
    case "skipped-run-link":
      return "This deployment uses Cloudflare Web Analytics, but not on this page: it was opened with a run link, and run ids are never sent anywhere.";
    case "skipped-dnt":
      return "This deployment uses Cloudflare Web Analytics, but your browser asks not to be tracked, so it is not loaded.";
    default:
      return "This deployment runs no analytics. Nothing about your visit is sent anywhere except the runs you start.";
  }
}
