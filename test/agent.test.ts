import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_PHOTON_API_URL,
  PHOTON_DEFAULT_MODEL,
  photonGatewayBaseUrl,
  photonSelection,
  resolveModelTarget,
} from "../agent/agent.ts";

describe("eve-agent model routing", () => {
  const baseEnv = {
    PHOTON_PROJECT_ID: "pho_prj_123",
    PHOTON_API_KEY: "pho_sk_secret",
  };

  it("builds production and staging gateway base URLs", () => {
    assert.equal(
      photonGatewayBaseUrl(undefined, "pho_prj_123"),
      `${DEFAULT_PHOTON_API_URL}/v1/projects/pho_prj_123/ai/v1`,
    );
    assert.equal(
      photonGatewayBaseUrl("https://api.staging.photon.codes", "pho_prj_123"),
      "https://api.staging.photon.codes/v1/projects/pho_prj_123/ai/v1",
    );
    assert.equal(
      photonGatewayBaseUrl("https://api.staging.photon.codes/v1/", "pho_prj_123"),
      "https://api.staging.photon.codes/v1/projects/pho_prj_123/ai/v1",
    );
  });

  it("uses Photon AI Gateway with photon/interaction and session_id by default", () => {
    const resolved = resolveModelTarget(
      { ...baseEnv, PHOTON_API_URL: "https://api.staging.photon.codes" },
      {
        session: {
          id: "eve_sess_1",
          auth: {
            current: {
              attributes: {
                photon_space_id: "spc_abc",
              },
              authenticator: "photon",
              issuer: "photon",
              principalId: "photon:usr_1",
              principalType: "user",
              subject: "usr_1",
            },
          },
        },
      },
    );

    assert.deepEqual(resolved, {
      target: "photon",
      baseURL: "https://api.staging.photon.codes/v1/projects/pho_prj_123/ai/v1",
      apiKey: "pho_sk_secret",
      modelId: PHOTON_DEFAULT_MODEL,
      sessionId: "spc_abc",
    });
  });

  it("sends session_id in the body without Photon-Message-Id or Photon-Space-Id headers", async () => {
    const resolved = resolveModelTarget(baseEnv, {
      session: {
        id: "eve_sess_headers",
        auth: {
          current: {
            attributes: {
              photon_space_id: "spc_headers_123",
              photon_message_id: "msg_should_not_send",
            },
            authenticator: "photon",
            issuer: "photon",
            principalId: "photon:usr_1",
            principalType: "user",
            subject: "usr_1",
          },
        },
      },
    });
    assert.equal("messageId" in resolved, false);

    const requests: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] =
      [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/models")) {
        return Response.json({
          data: [{ id: PHOTON_DEFAULT_MODEL, context_window: 1_000_000 }],
        });
      }
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      requests.push({ url, headers, body });
      return Response.json({
        id: "chatcmpl_1",
        choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    }) as typeof fetch;

    try {
      const selection = await photonSelection(resolved);
      const model = selection.model as unknown as {
        doGenerate: (opts: {
          prompt: { role: "user"; content: { type: "text"; text: string }[] }[];
        }) => Promise<unknown>;
      };
      await model.doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      });
    } finally {
      globalThis.fetch = originalFetch;
    }

    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.url, "https://api.photon.codes/v1/projects/pho_prj_123/ai/v1/chat/completions");
    assert.equal(requests[0]!.headers["photon-message-id"], undefined);
    assert.equal(requests[0]!.headers["photon-space-id"], undefined);
    assert.equal(requests[0]!.body.session_id, "spc_headers_123");
  });

  it("uses picked MODEL on Photon AI Gateway", () => {
    const resolved = resolveModelTarget(
      { ...baseEnv, MODEL: "anthropic/claude-haiku-5.5" },
      {
        session: {
          id: "eve_sess_2",
          auth: { current: null },
        },
      },
    );

    assert.equal(resolved.target, "photon");
    assert.equal(resolved.modelId, "anthropic/claude-haiku-5.5");
    assert.equal(resolved.sessionId, "eve_sess_2");
    assert.equal(resolved.baseURL, "https://api.photon.codes/v1/projects/pho_prj_123/ai/v1");
  });

  it("routes directly through OpenRouter when OPENROUTER_API_KEY is set", () => {
    const defaultWithOpenRouter = resolveModelTarget({
      ...baseEnv,
      MODEL: "photon/interaction",
      OPENROUTER_API_KEY: "sk-or-v1-test",
    });
    assert.deepEqual(defaultWithOpenRouter, {
      target: "openrouter",
      apiKey: "sk-or-v1-test",
      modelId: "openrouter/auto",
      sessionId: undefined,
    });

    const pickedWithOpenRouter = resolveModelTarget({
      ...baseEnv,
      MODEL: "anthropic/claude-sonnet-5.5",
      OPENROUTER_API_KEY: "sk-or-v1-test",
    });
    assert.equal(pickedWithOpenRouter.target, "openrouter");
    assert.equal(pickedWithOpenRouter.modelId, "anthropic/claude-sonnet-5.5");
  });
});
