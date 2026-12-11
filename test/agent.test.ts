import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_PHOTON_API_URL,
  PHOTON_DEFAULT_MODEL,
  photonGatewayBaseUrl,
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
                photon_message_id: "msg_xyz",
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
      messageId: "msg_xyz",
    });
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
      messageId: undefined,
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
