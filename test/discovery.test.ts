import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SCENARIOS } from "../src/core/scenarios";
import { toolCatalog } from "../src/core/tools";
import { FAULTS } from "../src/core/types";
import { createApp, VERSION } from "../src/server/app";
import { DISCOVERY_PATHS } from "../src/server/discovery";
import { MCP_TOOLS } from "../src/server/mcp";

const ORIGIN = "https://ledgerline.example.test";
const get = (path: string) => createApp().request(`${ORIGIN}${path}`);

describe("crawler and language model files", () => {
  it("serves robots.txt that keeps crawlers off the API and points at the sitemap on the request's own origin", async () => {
    const res = await get("/robots.txt");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain");
    const body = await res.text();
    expect(body).toContain("User-agent: *");
    expect(body).toContain("Disallow: /api/");
    expect(body).toContain("Disallow: /mcp");
    expect(body).toContain("Allow: /api/scenarios");
    expect(body).toContain(`Sitemap: ${ORIGIN}/sitemap.xml`);
  });

  it("serves a sitemap whose locations use the request origin", async () => {
    const res = await get("/sitemap.xml");
    expect(res.headers.get("content-type")).toContain("application/xml");
    const body = await res.text();
    expect(body).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');
    expect(body).toContain(`<loc>${ORIGIN}/</loc>`);
    expect(body).toContain(`<loc>${ORIGIN}/llms.txt</loc>`);
  });

  it("serves llms.txt in the llmstxt.org shape with every MCP tool named", async () => {
    const res = await get("/llms.txt");
    expect(res.headers.get("content-type")).toContain("text/markdown");
    const body = await res.text();
    expect(body.startsWith("# Ledgerline\n\n> ")).toBe(true);
    expect(body).toContain("## Docs");
    expect(body).toContain(`${ORIGIN}/llms-full.txt`);
    expect(body).toContain(`Version ${VERSION}`);
    for (const t of MCP_TOOLS) expect(body).toContain(t.name);
  });

  it("builds llms-full.txt from the code it describes: every incident, fault and tool", async () => {
    const body = await (await get("/llms-full.txt")).text();
    for (const s of SCENARIOS) expect(body).toContain(s.id);
    for (const f of FAULTS) expect(body).toContain(f);
    for (const t of toolCatalog()) expect(body).toContain(t.name);
    expect(body).toContain("it is not a probability");
  });

  it("uses no em-dashes in any generated file", async () => {
    for (const path of DISCOVERY_PATHS) expect(await (await get(path)).text()).not.toContain("\u2014");
  });

  it("routes every generated file to the worker on Cloudflare, where static assets would otherwise answer first", () => {
    const wrangler = readFileSync("wrangler.toml", "utf8");
    const line = wrangler.split("\n").find((l) => l.startsWith("run_worker_first")) ?? "";
    for (const path of DISCOVERY_PATHS) expect(line).toContain(`"${path}"`);
  });

  it("keeps the in-app Docs page in step with the server's MCP tools", () => {
    const docs = readFileSync("web/src/docs.ts", "utf8");
    const listed = [...docs.matchAll(/\{ name: "([a-z_]+)", desc:/g)].map((m) => m[1]);
    expect(listed).toEqual(MCP_TOOLS.map((t) => t.name));
  });

  it("ships valid page metadata: JSON-LD with the current version, and a manifest whose icon exists", () => {
    const html = readFileSync("web/index.html", "utf8");
    const ld = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)?.[1];
    expect(ld).toBeTruthy();
    const data = JSON.parse(ld!) as { "@type": string; softwareVersion: string; author: { name: string } };
    expect(data["@type"]).toBe("SoftwareApplication");
    expect(data.softwareVersion).toBe(VERSION);
    expect(data.author.name).toBe("Adithya Kammati");
    const manifest = JSON.parse(readFileSync("web/public/manifest.webmanifest", "utf8")) as { icons: { src: string }[] };
    for (const icon of manifest.icons) expect(existsSync(`web/public${icon.src}`)).toBe(true);
  });
});
