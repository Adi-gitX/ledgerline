import { createApp } from "./server/app";

// Cloudflare Workers entry. Static files in dist/client are served by Workers Static Assets;
// /api/* runs this worker (see wrangler.toml). Set LLM_API_KEY with: wrangler secret put LLM_API_KEY
export default createApp();
