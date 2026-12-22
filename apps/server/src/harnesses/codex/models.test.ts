import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createFakeCodex } from "@brownie/harness/testing";
import { CODEX } from "@brownie/shared";
import { expect, onTestFinished, test } from "vitest";
import { thisMachineTestRunners } from "../../runners/testing/this-machine.ts";
import { codexModelHooks } from "./adapter.ts";
import { codexModels, openAiModels } from "./models.ts";

const effort = (reasoningEffort: string) => ({ reasoningEffort, description: reasoningEffort });
const MODELS = [
  {
    id: "gpt-6.2-sol",
    model: "gpt-6.2-sol",
    displayName: "GPT-6.2 Sol",
    hidden: false,
    isDefault: true,
    supportedReasoningEfforts: ["low", "medium", "high", "ultra"].map(effort),
    defaultReasoningEffort: "low",
  },
  {
    id: "gpt-6-luna",
    model: "gpt-6-luna",
    displayName: "GPT-6 Luna",
    hidden: false,
    isDefault: false,
    supportedReasoningEfforts: ["low", "medium", "high"].map(effort),
    defaultReasoningEffort: "medium",
  },
  {
    id: "codex-auto-review",
    model: "codex-auto-review",
    displayName: "Auto review",
    hidden: true,
    isDefault: false,
    supportedReasoningEfforts: [effort("low")],
    defaultReasoningEffort: "low",
  },
];
const fake = () => {
  const f = createFakeCodex({ scenario: { onTurn: [], models: MODELS } });
  onTestFinished(f.cleanup);
  return f;
};
const appServerStarts = (f: ReturnType<typeof fake>) =>
  f.log().filter((e) => e.kind === "start" && e.argv[0] === "app-server").length;

test("the list maps efforts, the default effort and the default model, and hides hidden models", async () => {
  expect(await codexModels(fake().bin)).toEqual([
    {
      id: "gpt-6.2-sol",
      label: "GPT-6.2 Sol",
      efforts: ["low", "medium", "high", "ultra"],
      defaultEffort: "low",
      default: true,
    },
    {
      id: "gpt-6-luna",
      label: "GPT-6 Luna",
      efforts: ["low", "medium", "high"],
      defaultEffort: "medium",
      default: false,
    },
  ]);
});

test("a second call for the same binary version doesn't start Codex again", async () => {
  const f = fake();
  const first = await codexModels(f.bin);
  expect(await codexModels(f.bin)).toEqual(first);
  expect(appServerStarts(f)).toBe(1);
});

test("the --version probe runs once per binary, not once per call", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bwn-codex-ver-"));
  const bin = path.join(dir, "codex");
  const count = path.join(dir, "count");
  writeFileSync(
    bin,
    `#!/bin/sh\nif [ "$1" = --version ]; then echo x >> ${count}; echo codex-cli 1.2.3; exit 0; fi\nexit 1\n`,
  );
  chmodSync(bin, 0o755);
  await codexModels(bin);
  await codexModels(bin);
  await codexModels(bin);
  expect(readFileSync(count, "utf8").trim().split("\n")).toHaveLength(1);
});

test("a binary that fails gives no models and no throw", async () => {
  const f = fake();
  writeFileSync(
    f.bin,
    '#!/bin/sh\nif [ "$1" = --version ]; then echo codex-cli 9.9.9; exit 0; fi\nexit 1\n',
  );
  chmodSync(f.bin, 0o755);
  expect(await codexModels(f.bin)).toEqual([]);
  expect(await codexModels("/nonexistent/codex")).toEqual([]);
});

test("efforts(model) reads the cached list; no model means the default model's", async () => {
  const hooks = codexModelHooks({ bin: fake().bin });
  expect(hooks.efforts("gpt-6-luna")).toEqual([]); // not loaded yet: unknown
  await hooks.models();
  expect(hooks.efforts("gpt-6-luna")).toEqual(["low", "medium", "high"]);
  expect(hooks.efforts()).toEqual(["low", "medium", "high", "ultra"]);
  expect(hooks.efforts("a-model-codex-doesnt-list")).toEqual([]);
});

test("the validator's lookup loads the list first, so the check reaches Codex's models", async () => {
  const { effortLookupFor } = await import("../efforts.ts");
  const { validateConfigWrite } = await import("../../agents/config-validate.ts");
  const adapter = codexModelHooks({ bin: fake().bin });
  const doc = {
    yaml: {
      harness: "codex",
      runner: "this-machine-docker",
      credential: "openai-key",
      model: "gpt-6-luna",
      effort: "ultra",
    },
    settings: {},
    mcp: { mcpServers: {} },
  };
  const efforts = await effortLookupFor({ get: () => adapter as never }, doc);
  const issues = validateConfigWrite({
    ...(efforts ? { efforts } : {}),
    target: "agent",
    persistent: true,
    before: null,
    after: doc,
    actor: { kind: "human", ref: "k7x2m9qd", handle: "or" },
    handle: "dev",
    refs: {
      credentials: new Map([["openai-key", "codex"]]),
      profiles: new Set(),
      secrets: new Set(),
      kits: new Set(),
    },
    localKits: new Set(),
    runners: thisMachineTestRunners(),
  });
  expect(issues.map((i) => i.message)).toEqual(["gpt-6-luna doesn't support effort ultra."]);
});

test("an API key lists models over HTTP without starting Codex", async () => {
  const f = fake();
  const calls: { url: string; auth: string | null }[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    calls.push({ url, auth: new Headers(init?.headers).get("authorization") });
    return new Response(JSON.stringify({ data: [{ id: "gpt-6-luna" }, { id: "gpt-6.2-sol" }] }), {
      status: 200,
    });
  }) as typeof fetch;
  const hooks = codexModelHooks({
    bin: f.bin,
    source: {
      fetch: fetchFn,
      credential: async (name) =>
        name === "openai-key" ? { kind: "api_key", value: "sk-FAKE" } : undefined,
      chatgpt: async () => {
        throw new Error("not a ChatGPT credential");
      },
    },
  });
  expect(await hooks.models("openai-key")).toEqual([
    { id: "gpt-6-luna", label: "gpt-6-luna", efforts: [], default: false },
    { id: "gpt-6.2-sol", label: "gpt-6.2-sol", efforts: [], default: false },
  ]);
  expect(calls).toEqual([{ url: "https://api.openai.com/v1/models", auth: "Bearer sk-FAKE" }]);
  expect(appServerStarts(f)).toBe(0);
});

test("a key OpenAI refuses, or no answer, lists nothing and never throws", async () => {
  for (const answer of [
    async () => new Response("{}", { status: 401 }),
    async () => {
      throw new Error("offline sk-FAKE");
    },
  ]) {
    const hooks = codexModelHooks({
      bin: "/nonexistent/codex",
      source: {
        fetch: answer as unknown as typeof fetch,
        credential: async () => ({ kind: "api_key", value: "sk-FAKE" }),
        chatgpt: async () => [],
      },
    });
    expect(await hooks.models("openai-key")).toEqual([]);
  }
});

test("a ChatGPT credential lists through the account's model list, once per hour", async () => {
  const runs: string[] = [];
  let now = 0;
  const hooks = codexModelHooks({
    bin: "/nonexistent/codex",
    now: () => now,
    source: {
      credential: async () => ({ kind: "chatgpt", accountKey: "acct-1" }),
      chatgpt: async (account) => {
        runs.push(account);
        return [{ id: "gpt-6-luna", label: "GPT-6 Luna", efforts: ["low"], default: true }];
      },
    },
  });
  await hooks.models("ChatGPT");
  await hooks.models("ChatGPT");
  expect(runs).toEqual(["acct-1"]);
  expect(hooks.efforts()).toEqual(["low"]);
  now += 61 * 60_000;
  await hooks.models("ChatGPT");
  expect(runs).toEqual(["acct-1", "acct-1"]);
});

test("an API key's list keeps only the models Codex can run, with the harness's default efforts", async () => {
  const ids = [
    "gpt-6-luna",
    "o4-mini",
    "codex-mini-latest",
    "text-embedding-3-large",
    "gpt-6-embedding",
    "tts-1",
    "gpt-4o-mini-tts",
    "whisper-1",
    "dall-e-3",
    "omni-moderation-latest",
    "gpt-4o-audio-preview",
    "gpt-4o-realtime-preview",
    "gpt-4o-transcribe",
    "gpt-image-1",
    "davinci-002",
    "ollama-o1",
  ];
  const fetchFn = (async () =>
    new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), {
      status: 200,
    })) as unknown as typeof fetch;
  const list = await openAiModels("sk-FAKE", fetchFn);
  expect(list.map((m) => m.id)).toEqual(["gpt-6-luna", "o4-mini", "codex-mini-latest"]);
  expect(list.every((m) => m.efforts?.join() === CODEX.efforts.join() && !m.default)).toBe(true);
});
