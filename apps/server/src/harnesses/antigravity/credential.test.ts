import { expect, test } from "vitest";
import { buildAgentEnv } from "../../agents/runtime-spec.ts";
import { deliverAgyCredential, noAgyCredentialsMessage } from "./credential.ts";

const KEY = "AIzaFAKE-credential-test";

test("an api key delivers GEMINI_API_KEY and drops GOOGLE_/GEMINI_ yaml env", () => {
  const delivery = deliverAgyCredential({ kind: "api_key", value: KEY });
  expect(delivery.env).toEqual({ GEMINI_API_KEY: KEY });
  const env = buildAgentEnv(
    { PATH: "/usr/bin" },
    {
      harnessEnv: { BROWNIE_AGY_HOME: "/h" },
      credential: delivery,
      env: {
        GEMINI_API_KEY: "AIzaFAKE-from-yaml",
        GEMINI_MODEL: "x",
        GOOGLE_API_KEY: "AIzaFAKE-other",
        GOOGLE_CLOUD_PROJECT: "p",
        MY_GOOGLE_THING: "kept",
        LOG: "debug",
      },
      listenerUrl: "http://127.0.0.1:1",
      agentToken: "tok",
    },
  );
  expect(env.GEMINI_API_KEY).toBe(KEY);
  expect(Object.keys(env).filter((k) => /^(GOOGLE|GEMINI)_/.test(k))).toEqual(["GEMINI_API_KEY"]);
  expect(env.MY_GOOGLE_THING).toBe("kept");
  expect(env.LOG).toBe("debug");
});

test("a Google sign-in delivers no env and hides every GOOGLE_/GEMINI_ name", () => {
  const delivery = deliverAgyCredential({ kind: "google", accountKey: "0123456789abcdef" });
  expect(delivery.env).toEqual({});
  const env = buildAgentEnv(
    {},
    {
      harnessEnv: {},
      credential: delivery,
      env: { GEMINI_API_KEY: "AIzaFAKE-yaml" },
      listenerUrl: "http://127.0.0.1:1",
      agentToken: "tok",
    },
  );
  expect(env.GEMINI_API_KEY).toBeUndefined();
});

test("a kind Antigravity doesn't take is refused without its value", () => {
  expect(() => deliverAgyCredential({ kind: "oauth_token", value: KEY })).toThrow(
    "Antigravity has no Claude tokens.",
  );
  expect(() => deliverAgyCredential({ kind: "api_key" })).toThrow();
  expect(noAgyCredentialsMessage("google")).toBe("Antigravity has no Google accounts.");
  expect(noAgyCredentialsMessage("api_key")).toBe("Antigravity has no Gemini API keys.");
});
