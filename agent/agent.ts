import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import type { LanguageModel } from "ai";
import { defineAgent, defineDynamic } from "eve";

const GATEWAY_MODEL = "openai/gpt-6-luna-fast";
const GATEWAY_CONTEXT_WINDOW_TOKENS = 1_050_000;
const OPENROUTER_DEFAULT_MODEL = "openai/gpt-5-mini";
// OpenRouter's Auto Router picks a model for each request, among those whose
// context window fits it, up to 2M tokens; eve compacts as for 1M tokens.
const OPENROUTER_AUTO_MODEL = "openrouter/auto";
const OPENROUTER_AUTO_CONTEXT_WINDOW_TOKENS = 1_000_000;
// When OpenRouter can't say how large a model's window is, eve compacts as for
// this many tokens, and the next step asks again.
const OPENROUTER_FALLBACK_CONTEXT_WINDOW_TOKENS = 128_000;
const REASONING_EFFORT = "low" as const;

interface OpenRouterSelection {
  model: LanguageModel;
  modelContextWindowTokens: number;
}

let cachedOpenRouter: { apiKey: string; modelId: string; selection: OpenRouterSelection } | null =
  null;

const isContextWindow = (tokens: unknown): tokens is number =>
  typeof tokens === "number" && Number.isInteger(tokens) && tokens > 0;

// The smallest window among the model's OpenRouter endpoints, since
// OpenRouter may route a request to any of them. A router such as
// openrouter/free lists no endpoints, so its window comes from OpenRouter's
// model list. Undefined when OpenRouter can't be reached or names no window.
async function contextWindowTokens(modelId: string): Promise<number | undefined> {
  const response = await fetch(`https://openrouter.ai/api/v1/models/${modelId}/endpoints`).catch(
    () => undefined,
  );
  if (response?.status === 404) {
    throw new Error(
      `OpenRouter has no model "${modelId}". Set OPENROUTER_MODEL to a model ID from https://openrouter.ai/models.`,
    );
  }
  if (!response?.ok) {
    return undefined;
  }
  try {
    const { data } = (await response.json()) as {
      data: { endpoints: { context_length?: unknown }[] };
    };
    const windows = data.endpoints
      .map((endpoint) => endpoint.context_length)
      .filter(isContextWindow);
    if (windows.length > 0) {
      return Math.min(...windows);
    }
    const list = await fetch("https://openrouter.ai/api/v1/models");
    if (!list.ok) {
      return undefined;
    }
    const { data: models } = (await list.json()) as {
      data: { id: string; context_length?: unknown }[];
    };
    const listed = models.find((model) => model.id === modelId)?.context_length;
    return isContextWindow(listed) ? listed : undefined;
  } catch {
    return undefined;
  }
}

async function openRouterSelection(apiKey: string, modelId: string): Promise<OpenRouterSelection> {
  if (cachedOpenRouter?.apiKey === apiKey && cachedOpenRouter.modelId === modelId) {
    return cachedOpenRouter.selection;
  }
  const openrouter = createOpenRouter({ apiKey, compatibility: "strict" });
  const tokens =
    modelId === OPENROUTER_AUTO_MODEL
      ? OPENROUTER_AUTO_CONTEXT_WINDOW_TOKENS
      : await contextWindowTokens(modelId);
  const selection = {
    model: openrouter(modelId, {
      reasoning: { effort: REASONING_EFFORT },
      usage: { include: true },
    }),
    modelContextWindowTokens: tokens ?? OPENROUTER_FALLBACK_CONTEXT_WINDOW_TOKENS,
  };
  // A window OpenRouter didn't give is asked for again on the next step.
  if (tokens !== undefined) {
    cachedOpenRouter = { apiKey, modelId, selection };
  }
  return selection;
}

// A model ID string routes through Vercel AI Gateway. On Vercel, the
// deployment signs in to AI Gateway with its OIDC token, so no API key is
// needed. When OPENROUTER_API_KEY is set, route through OpenRouter instead,
// to OPENROUTER_MODEL or the fixed default.
export default defineAgent({
  model: defineDynamic({
    events: {
      "step.started": async () => {
        const apiKey = process.env.OPENROUTER_API_KEY?.trim();
        if (!apiKey) {
          // Only a Vercel deployment signs in to AI Gateway on its own.
          if (process.env.RAILWAY_PROJECT_ID && !process.env.AI_GATEWAY_API_KEY?.trim()) {
            throw new Error(
              "Set OPENROUTER_API_KEY or AI_GATEWAY_API_KEY: on Railway, the agent can't sign in to AI Gateway on its own.",
            );
          }
          return {
            model: GATEWAY_MODEL,
            modelContextWindowTokens: GATEWAY_CONTEXT_WINDOW_TOKENS,
          };
        }
        return openRouterSelection(
          apiKey,
          process.env.OPENROUTER_MODEL?.trim() || OPENROUTER_DEFAULT_MODEL,
        );
      },
    },
  }),
  reasoning: REASONING_EFFORT,
});
