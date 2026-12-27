import { parse } from "smol-toml";
import { beforeEach, expect, test } from "vitest";
import type { Effective } from "../../agents/config-resolver.ts";
import { buildAgentEnv } from "../../agents/runtime-spec.ts";
import { FakeDriver } from "../../agents/testing/fake-driver.ts";
import { DrivePrepare, type PrepareInput } from "../../drive/prepare.ts";
import { createFakeDrive } from "../../drive/testing/fake-drive.ts";
import { createClaudeAdapter } from "../claude/index.ts";
import { createHarnessRegistry } from "../registry.ts";
import { createCodexAdapter } from "./adapter.ts";
import { ACCOUNT_FILE_MISSING } from "./sign-in/accounts.ts";

const KEY = "sk-test-FAKE-env-only-0123456789";
const ACCOUNT = "/accounts/chatgpt/acct-1/auth.json";
const HOME = "/agents/dev/.codex-home";
/** A usable sign-in for `acct-1`, as Codex writes it. */
const SIGNED_IN = Buffer.from(
  JSON.stringify({ tokens: { account_id: "acct-1", access_token: "at", refresh_token: "rt" } }),
);

let drive: ReturnType<typeof createFakeDrive>;
let logged: { o: object; msg: string }[];
let lost: [string, string | undefined][];
beforeEach(() => {
  drive = createFakeDrive();
  logged = [];
  lost = [];
});

const codex = createCodexAdapter({ bins: { host: "codex", docker: "codex" } });
const harnesses = createHarnessRegistry([
  createClaudeAdapter({
    bins: { host: "claude", docker: "claude" },
    driver: new FakeDriver(),
    verifyDriver: new FakeDriver(),
  }),
  codex,
]);
const prepare = () =>
  new DrivePrepare({
    drive,
    aclDrive: drive,
    library: { resolveSkill: async () => ({ ok: false, reason: "not_added" }) },
    harnesses,
    generatedAcl: async () => [],
    rewriteAcl: () => {},
    onUnansweredAcl: () => {},
    hasSharedFolder: async () => false,
    listReachedShared: async () => false,
    log: { info: (o, msg) => void logged.push({ o, msg }), warn() {} },
    onSignInLost: async (_kind, accountKey, etag) => void lost.push([accountKey, etag]),
  });

/** A Codex start of `dev` on a Docker runner, on `credential`. */
const input = (credential: PrepareInput["credential"]): PrepareInput => ({
  ownerId: "id-dev",
  ownerRef: "dev",
  ref: "dev",
  owner: true,
  cwd: "/home/agent",
  driveRoot: "/home/agent/brownie",
  bwnPath: "/usr/local/bin/bwn",
  home: "/home/agent",
  handle: "dev",
  self: { ref: "dev", handle: "dev" },
  displayName: "Dev",
  description: "Builds things.",
  effective: {
    doc: { settings: {}, mcp: {} },
    config: { harness: "codex", skills: [], permissionMode: "auto" },
    persona: null,
    capabilities: { skills: [], mcpServers: [], env: [] },
  } as unknown as Effective,
  fromImage: true,
  manager: { kind: "human", ref: "u1", handle: "sam", name: "Sam" },
  peers: [],
  reports: [],
  humans: [],
  shared: { everyone: "/home/agent/brownie/shared/everyone", projects: [], all: false },
  mcpUrl: "http://relay/mcp",
  kind: "persistent",
  spawner: null,
  spawning: false,
  secretNames: [],
  descriptionWrittenBy: null,
  chiefOfStaff: null,
  credential,
});

const config = async () =>
  parse((await drive.read(`${HOME}/config.toml`))?.body.toString("utf8") ?? "");

test("a Codex API key reaches the process as env and is never written to a file", async () => {
  // Left by an earlier start on a sign-in: an API-key agent keeps no auth.json.
  await drive.write(ACCOUNT, Buffer.from("{}"));
  await drive.link(`${HOME}/auth.json`, ACCOUNT);
  const delivery = codex.deliverCredential({ kind: "api_key", value: KEY });
  const prepared = await prepare().prepare(input({ kind: "api_key" }));
  const env = buildAgentEnv(
    {},
    {
      harnessEnv: prepared.env,
      credential: delivery,
      // A human's yaml may name the variable for other uses: the credential's value wins.
      env: { OPENAI_API_KEY: "sk-from-yaml" },
      listenerUrl: "http://relay",
      agentToken: "t",
    },
  );
  expect(env.OPENAI_API_KEY).toBe(KEY);
  expect(env.CODEX_HOME).toBe("/home/agent/brownie/agents/dev/.codex-home");
  for (const [p, body] of drive.files()) expect(body.includes(KEY), p).toBe(false);
  expect(await drive.stat(`${HOME}/auth.json`)).toBeUndefined();
});

test("an API-key agent's config.toml names the env-key provider; a ChatGPT agent's doesn't", async () => {
  await prepare().prepare(input({ kind: "api_key" }));
  const keyed = await config();
  expect(keyed.model_provider).toBe("openai-env");
  expect(keyed.model_providers).toEqual({
    "openai-env": {
      base_url: "https://api.openai.com/v1",
      env_key: "OPENAI_API_KEY",
      wire_api: "responses",
    },
  });

  await drive.write(ACCOUNT, SIGNED_IN);
  await prepare().prepare(input({ kind: "chatgpt", accountKey: "acct-1" }));
  const signedIn = await config();
  expect(signedIn.model_provider).toBeUndefined();
  expect(signedIn.model_providers).toBeUndefined();
});

test("an agent on a ChatGPT account has auth.json as a link to the account file", async () => {
  await drive.write(ACCOUNT, SIGNED_IN);
  // A file in its place (Codex or the agent wrote one) goes: the account file is the only sign-in.
  await drive.write(`${HOME}/auth.json`, Buffer.from('{"tokens":"own"}'));
  const prepared = await prepare().prepare(input({ kind: "chatgpt", accountKey: "acct-1" }));
  // The process is weighed later by the account file it started on.
  expect(prepared.accountEtag).toBe((await drive.stat(ACCOUNT))?.etag);
  expect(lost).toEqual([]);
  const link = await drive.stat(`${HOME}/auth.json`);
  expect(link).toMatchObject({ kind: "link", linkTarget: ACCOUNT });
  // The delivery hides an API key from Codex, whatever the yaml env calls it.
  const env = buildAgentEnv(
    {},
    {
      harnessEnv: {},
      credential: codex.deliverCredential({ kind: "chatgpt", accountKey: "acct-1" }),
      env: { OPENAI_API_KEY: "sk-from-yaml" },
      listenerUrl: "http://relay",
      agentToken: "t",
    },
  );
  expect(env.OPENAI_API_KEY).toBeUndefined();
});

test.each([
  ["is missing", undefined],
  ["doesn't parse", Buffer.from("{not json")],
  ["is empty", Buffer.alloc(0)],
  ["has no refresh token", Buffer.from('{"tokens":{"account_id":"acct-1","access_token":"at"}}')],
])(
  "a ChatGPT agent whose account file %s fails the start with the fixed message, and the sign-in is lost",
  async (_why, body) => {
    if (body) await drive.write(ACCOUNT, body);
    await expect(
      prepare().prepare(input({ kind: "chatgpt", accountKey: "acct-1" })),
    ).rejects.toMatchObject({ message: ACCOUNT_FILE_MISSING, fix: "credentials" });
    expect(await drive.stat(`${HOME}/config.toml`)).toBeUndefined();
    // The file the start read: the lost mark is made only while it is still there.
    expect(lost).toEqual([["acct-1", (await drive.stat(ACCOUNT))?.etag]]);
  },
);

test("the agent's own auth.json link missing alone is not a lost sign-in: the start puts it back", async () => {
  await drive.write(ACCOUNT, SIGNED_IN);
  await prepare().prepare(input({ kind: "chatgpt", accountKey: "acct-1" }));
  await drive.unlink(`${HOME}/auth.json`);
  await prepare().prepare(input({ kind: "chatgpt", accountKey: "acct-1" }));
  expect(await drive.stat(`${HOME}/auth.json`)).toMatchObject({
    kind: "link",
    linkTarget: ACCOUNT,
  });
  expect(lost).toEqual([]);
});
