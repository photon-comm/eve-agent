import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import type { LanguageModel } from "ai";
import { defineAgent, defineDynamic, type DynamicResolveContext } from "eve";

export const PHOTON_DEFAULT_MODEL = "photon/interaction";
export const DEFAULT_PHOTON_API_URL = "https://api.photon.codes";
// Known context windows from Photon / Vercel AI Gateway model catalog.
const GATEWAY_CONTEXT_WINDOWS: Record<string, number> = {
  "photon/interaction": 1_000_000,
  "anthropic/claude-sonnet-5.5": 1_000_000,
  "openai/gpt-6.1-terra": 1_050_000,
  "google/gemini-3.8-flash": 1_000_000,
  "anthropic/claude-haiku-5.5": 1_000_000,
  "deepseek/deepseek-v4.1-flash-1017": 1_048_576,
};
const GATEWAY_FALLBACK_CONTEXT_WINDOW_TOKENS = 128_000;
// OpenRouter's Auto Router picks a model for each request, among those whose
// context window fits it, up to 2M tokens; eve compacts as for 1M tokens.
const OPENROUTER_AUTO_MODEL = "openrouter/auto";
const OPENROUTER_AUTO_CONTEXT_WINDOW_TOKENS = 1_000_000;
// When OpenRouter can't say how large a model's window is, eve compacts as for
// this many tokens, and the next step asks again.
const OPENROUTER_FALLBACK_CONTEXT_WINDOW_TOKENS = 128_000;
const REASONING_EFFORT = "low" as const;
const MAX_SESSION_ID_LENGTH = 256;

interface ModelSelection {
  model: LanguageModel;
  modelContextWindowTokens: number;
}

const gatewayWindowsCache = new Map<string, Map<string, number>>();
const openRouterWindowCache = new Map<string, number>();

const isContextWindow = (tokens: unknown): tokens is number =>
  typeof tokens === "number" && Number.isInteger(tokens) && tokens > 0;

function readAttribute(
  attributes: Readonly<Record<string, string | readonly string[]>> | undefined,
  key: string,
): string | undefined {
  const value = attributes?.[key];
  const raw = Array.isArray(value) ? value[0] : value;
  const trimmed = raw?.trim();
  return trimmed || undefined;
}

export function photonGatewayBaseUrl(
  apiUrl = process.env.PHOTON_API_URL,
  projectId = process.env.PHOTON_PROJECT_ID,
): string {
  const origin = (apiUrl?.trim() || DEFAULT_PHOTON_API_URL)
    .replace(/\/+$/, "")
    .replace(/\/v1$/, "");
  const trimmedProjectId = projectId?.trim();
  if (!trimmedProjectId) {
    throw new Error("PHOTON_PROJECT_ID is required to call Photon AI Gateway.");
  }
  return `${origin}/v1/projects/${trimmedProjectId}/ai/v1`;
}

export interface ResolvedModelTarget {
  target: "photon" | "openrouter";
  baseURL?: string;
  apiKey: string;
  modelId: string;
  sessionId?: string;
  messageId?: string;
}

export function resolveModelTarget(
  env: NodeJS.ProcessEnv = process.env,
  ctx?: Pick<DynamicResolveContext, "session">,
): ResolvedModelTarget {
  const attributes = ctx?.session.auth.current?.attributes;
  const rawSessionId = readAttribute(attributes, "photon_space_id") ?? ctx?.session.id?.trim();
  const sessionId = rawSessionId ? rawSessionId.slice(0, MAX_SESSION_ID_LENGTH) : undefined;
  const messageId = readAttribute(attributes, "photon_message_id");
  const selectedModel = env.MODEL?.trim() || PHOTON_DEFAULT_MODEL;

  const openRouterKey = env.OPENROUTER_API_KEY?.trim();
  if (openRouterKey) {
    const modelId =
      env.OPENROUTER_MODEL?.trim() ||
      (selectedModel !== PHOTON_DEFAULT_MODEL ? selectedModel : OPENROUTER_AUTO_MODEL);
    return {
      target: "openrouter",
      apiKey: openRouterKey,
      modelId,
      sessionId,
      messageId,
    };
  }

  const photonApiKey = env.PHOTON_API_KEY?.trim();
  if (!photonApiKey) {
    throw new Error("PHOTON_API_KEY is required to call Photon AI Gateway.");
  }

  return {
    target: "photon",
    baseURL: photonGatewayBaseUrl(env.PHOTON_API_URL, env.PHOTON_PROJECT_ID),
    apiKey: photonApiKey,
    modelId: selectedModel,
    sessionId,
    messageId,
  };
}

async function gatewayContextWindowTokens(baseURL: string, modelId: string): Promise<number> {
  let cached = gatewayWindowsCache.get(baseURL);
  if (!cached) {
    const response = await fetch(`${baseURL}/models`, {
      signal: AbortSignal.timeout(5_000),
    }).catch(() => undefined);
    if (response?.ok) {
      try {
        const { data } = (await response.json()) as {
          data?: { id?: unknown; context_window?: unknown }[];
        };
        if (Array.isArray(data)) {
          cached = new Map();
          for (const entry of data) {
            if (typeof entry.id === "string" && isContextWindow(entry.context_window)) {
              cached.set(entry.id, entry.context_window);
            }
          }
          gatewayWindowsCache.set(baseURL, cached);
        }
      } catch {
        // Fall back to known catalog windows.
      }
    }
  }
  return (
    cached?.get(modelId) ??
    GATEWAY_CONTEXT_WINDOWS[modelId] ??
    GATEWAY_FALLBACK_CONTEXT_WINDOW_TOKENS
  );
}

// The smallest window among the model's OpenRouter endpoints, since
// OpenRouter may route a request to any of them. A router such as
// openrouter/free lists no endpoints, so its window comes from OpenRouter's
// model list. Undefined when OpenRouter can't be reached or names no window.
async function openRouterContextWindowTokens(modelId: string): Promise<number | undefined> {
  const cached = openRouterWindowCache.get(modelId);
  if (cached !== undefined) {
    return cached;
  }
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
      const min = Math.min(...windows);
      openRouterWindowCache.set(modelId, min);
      return min;
    }
    const list = await fetch("https://openrouter.ai/api/v1/models");
    if (!list.ok) {
      return undefined;
    }
    const { data: models } = (await list.json()) as {
      data: { id: string; context_length?: unknown }[];
    };
    const listed = models.find((model) => model.id === modelId)?.context_length;
    if (isContextWindow(listed)) {
      openRouterWindowCache.set(modelId, listed);
      return listed;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

async function photonSelection(resolved: ResolvedModelTarget): Promise<ModelSelection> {
  const baseURL = resolved.baseURL!;
  const headers = resolved.messageId ? { "Photon-Message-Id": resolved.messageId } : undefined;
  const gateway = createOpenRouter({
    apiKey: resolved.apiKey,
    baseURL,
    compatibility: "compatible",
    ...(headers ? { headers } : {}),
  });
  const tokens = await gatewayContextWindowTokens(baseURL, resolved.modelId);
  return {
    model: gateway(
      resolved.modelId,
      resolved.sessionId ? { extraBody: { session_id: resolved.sessionId } } : undefined,
    ),
    modelContextWindowTokens: tokens,
  };
}

async function openRouterSelection(resolved: ResolvedModelTarget): Promise<ModelSelection> {
  const openrouter = createOpenRouter({ apiKey: resolved.apiKey, compatibility: "strict" });
  const tokens =
    resolved.modelId === OPENROUTER_AUTO_MODEL
      ? OPENROUTER_AUTO_CONTEXT_WINDOW_TOKENS
      : await openRouterContextWindowTokens(resolved.modelId);
  return {
    model: openrouter(resolved.modelId, {
      reasoning: { effort: REASONING_EFFORT },
      usage: { include: true },
      ...(resolved.sessionId ? { extraBody: { session_id: resolved.sessionId } } : {}),
    }),
    modelContextWindowTokens: tokens ?? OPENROUTER_FALLBACK_CONTEXT_WINDOW_TOKENS,
  };
}

// By default, model calls go through Photon AI Gateway using PHOTON_API_KEY
// and MODEL (defaulting to photon/interaction). When OPENROUTER_API_KEY is set,
// route through OpenRouter instead.
export default defineAgent({
  model: defineDynamic({
    events: {
      "step.started": async (_event, ctx) => {
        const resolved = resolveModelTarget(process.env, ctx);
        return resolved.target === "openrouter"
          ? openRouterSelection(resolved)
          : photonSelection(resolved);
      },
    },
  }),
  reasoning: REASONING_EFFORT,
});
