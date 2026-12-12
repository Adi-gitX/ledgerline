import { RateLimitError, TransientError } from "./resilience";
import type { Reasoner, ReasonRequest } from "./types";

export interface LlmConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  fetchImpl?: typeof fetch;
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

/**
 * Any OpenAI compatible chat completions endpoint: OpenAI, Groq, OpenRouter,
 * Gemini's OpenAI endpoint, a local vLLM or Ollama server.
 */
export class OpenAICompatibleReasoner implements Reasoner {
  readonly mode = "llm" as const;

  constructor(private readonly cfg: LlmConfig) {}

  get model(): string {
    return this.cfg.model;
  }

  async generate(req: ReasonRequest, signal?: AbortSignal): Promise<string> {
    const f = this.cfg.fetchImpl ?? fetch;
    const user = JSON.stringify({ task: req.task, input: req.input, feedbackFromValidator: req.feedback ?? null });
    const res = await f(`${this.cfg.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.cfg.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: this.cfg.model,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: req.system },
          { role: "user", content: user },
        ],
      }),
      signal,
      // Never follow redirects: an allowlisted host must not be able to bounce us somewhere else.
      redirect: "manual",
    });
    if (res.status === 0 || (res.status >= 300 && res.status < 400)) throw new Error(`LLM provider answered with a redirect (${res.status}); refusing to follow it`);
    if (res.status === 429) throw new RateLimitError("LLM provider rate limited the request", parseRetryAfter(res.headers.get("retry-after")));
    if (res.status >= 500) throw new TransientError(`LLM provider returned ${res.status}`);
    if (!res.ok) throw new Error(`LLM provider error ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const json = (await res.json()) as { choices?: { message?: { content?: string | null } }[] };
    const content = json.choices?.[0]?.message?.content;
    if (!content) throw new TransientError("LLM provider returned an empty completion");
    return content;
  }
}

export interface EnvLike extends Record<string, unknown> {
  LLM_API_KEY?: string;
  LLM_BASE_URL?: string;
  LLM_MODEL?: string;
  /** Comma separated extra hosts allowed for BYOK base URLs; "*" allows any public host. */
  BYOK_ALLOWED_HOSTS?: string;
  /** Optional Cloudflare Web Analytics site token. Unset or malformed means no analytics. */
  CF_WEB_ANALYTICS_TOKEN?: string;
}
