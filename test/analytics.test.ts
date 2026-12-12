import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { analyticsFromEnv } from "../src/server/analytics";
import { createApp } from "../src/server/app";

describe("opt-in web analytics", () => {
  it("is off unless a site token is configured", async () => {
    expect(analyticsFromEnv({})).toBeNull();
    expect(analyticsFromEnv({ CF_WEB_ANALYTICS_TOKEN: "" })).toBeNull();
    const body = (await (await createApp().request("/api/config")).json()) as { analytics: unknown };
    expect(body).toHaveProperty("analytics", null);
  });

  it("hands a well-formed token to the UI and ignores anything else", () => {
    expect(analyticsFromEnv({ CF_WEB_ANALYTICS_TOKEN: "  0123456789abcdef0123456789abcdef " })).toEqual({ provider: "cloudflare", token: "0123456789abcdef0123456789abcdef" });
    for (const bad of ["short", '"><script>alert(1)</script>', "abc def 0123456789abcdef", "x".repeat(65)]) expect(analyticsFromEnv({ CF_WEB_ANALYTICS_TOKEN: bad }), bad).toBeNull();
  });

  it("keeps run ids away from the beacon: skipped on run links and never told about later navigation", () => {
    const src = readFileSync("web/src/analytics.ts", "utf8");
    expect(src).toContain('new URLSearchParams(location.search).has("run")');
    expect(src).toContain("spa: false");
    expect(src).toContain("globalPrivacyControl");
  });
});
