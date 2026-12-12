import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { createApp } from "./app";

const app = createApp();
app.use("/*", serveStatic({ root: "./dist/client" }));
app.get("*", serveStatic({ path: "./dist/client/index.html" }));

const port = Number(process.env.PORT ?? 8787);
serve({ fetch: app.fetch, port }, (info) => {
  const mode = process.env.LLM_API_KEY ? `live LLM (${process.env.LLM_MODEL || "gpt-4o-mini"})` : "simulation (no LLM_API_KEY set)";
  console.log(`Ledgerline listening on http://localhost:${info.port} in ${mode} mode`);
});
