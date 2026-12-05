import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import type { LanguageModel } from "ai";
import { defineAgent, defineDynamic } from "eve";

const GATEWAY_MODEL = "openai/gpt-6-luna-fast";
const GATEWAY_CONTEXT_WINDOW_TOKENS = 1_050_000;
// OpenRouter's Auto Router picks a model for each request, among those whose
// context window fits it, up to 2M tokens; eve compacts as for 1M tokens.
const OPENROUTER_AUTO_MODEL = "openrouter/auto";
const OPENROUTER_AUTO_CONTEXT_WINDOW_TOKENS = 1_000_000;
const REASONING_EFFORT = "low" as const;

interface OpenRouterSelection {
  model: LanguageModel;
  modelContextWindowTokens: number;
}

let cachedOpenRouter: { apiKey: string; modelId: string; selection: OpenRouterSelection } | null =
  null;

// The smallest window among the model's OpenRouter endpoints, since
// OpenRouter may route a request to any of them.
async function contextWindowTokens(modelId: string): Promise<number> {
  const response = await fetch(`https://openrouter.ai/api/v1/models/${modelId}/endpoints`);
  if (!response.ok) {
    throw new Error(
      `OpenRouter has no model "${modelId}". Set OPENROUTER_MODEL to a model ID from https://openrouter.ai/models.`,
    );
  }
  const { data } = (await response.json()) as {
    data: { endpoints: { context_length: number }[] };
  };
  return Math.min(...data.endpoints.map((endpoint) => endpoint.context_length));
}

async function openRouterSelection(apiKey: string, modelId: string): Promise<OpenRouterSelection> {
  if (cachedOpenRouter?.apiKey === apiKey && cachedOpenRouter.modelId === modelId) {
    return cachedOpenRouter.selection;
  }
  const openrouter = createOpenRouter({ apiKey, compatibility: "strict" });
  const selection = {
    model: openrouter(modelId, {
      reasoning: { effort: REASONING_EFFORT },
      usage: { include: true },
    }),
    modelContextWindowTokens:
      modelId === OPENROUTER_AUTO_MODEL
        ? OPENROUTER_AUTO_CONTEXT_WINDOW_TOKENS
        : await contextWindowTokens(modelId),
  };
  cachedOpenRouter = { apiKey, modelId, selection };
  return selection;
}

// A model ID string routes through Vercel AI Gateway. On Vercel, the
// deployment signs in to AI Gateway with its OIDC token, so no API key is
// needed. When OPENROUTER_API_KEY is set, route through OpenRouter instead,
// to OPENROUTER_MODEL or the Auto Router.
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
          process.env.OPENROUTER_MODEL?.trim() || OPENROUTER_AUTO_MODEL,
        );
      },
    },
  }),
  reasoning: REASONING_EFFORT,
});
