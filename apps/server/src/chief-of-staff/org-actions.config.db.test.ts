import { randomUUID } from "node:crypto";
import { schema } from "@brownie/db";
import { createFakeClaude } from "@brownie/harness/testing";
import type { ChatAction } from "@brownie/shared";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { callTool } from "../mcp/testing/mcp-client.ts";
import { makeTestApp } from "../test/helpers.ts";

/**
 * Spec §6.2: a Chief of Staff's config write is stored from the change it makes. A sensitive change (Browser on, a
 * local runtime, a secret granted or revoked, a credential given, looser permissions) is one row each, with its plain
 * sentence and the Config section its Review opens; any other write is one plain `*_updated` row. No row, frame or log
 * line ever holds a secret's value.
 */
type T = Awaited<ReturnType<typeof makeTestApp>>;
let t: T;
let url: string;
let chiefToken: string;
let ownerId: string;
/** A secret value no write may ever echo. */
const SENTINEL = `ghp_SENTINEL-${randomUUID()}`;
const logs: string[] = [];
const spies: { mock: { calls: unknown[][] } }[] = [];
/** Every frame published so far, as JSON. */
const frames = () => spies.flatMap((s) => s.mock.calls.map((c) => JSON.stringify(c)));

const call = async (name: string, args: object) => {
  const r = await callTool(url, chiefToken, name, args);
  const text = r.content[0]?.text ?? "";
  return { err: r.isError === true, text, json: r.isError ? undefined : JSON.parse(text) };
};
const actionRows = () =>
  t.db
    .select()
    .from(schema.messages)
    .where(and(eq(schema.messages.kind, "system"), eq(schema.messages.notice, "chat_action")))
    .orderBy(schema.messages.createdAt, schema.messages.id);
/** The actions stored while `fn` runs. */
const added = async (fn: () => Promise<unknown>): Promise<ChatAction[]> => {
  const before = new Set((await actionRows()).map((r) => r.id));
  await fn();
  return (await actionRows()).filter((r) => !before.has(r.id)).map((r) => r.action as ChatAction);
};

const BASE = { harness: "claude", runner: "this-machine-docker", credential: "work" };
/** Writes one of the agent's files through the Chief of Staff's `write_agent_file`; the write must succeed. */
const writeAgent = async (handle: string, file: string, content: string) => {
  const got = await call("get_agent", { target: handle });
  expect(got.err, got.text).toBe(false);
  const r = await call("write_agent_file", {
    target: handle,
    file,
    content,
    base_hash: got.json.files[file]?.hash ?? null,
  });
  expect(r.err, r.text).toBe(false);
};
const writeYaml = (handle: string, yaml: object) =>
  writeAgent(handle, "agent.yaml", JSON.stringify({ ...BASE, ...yaml }));
const seed = async (handle: string, yaml: object = {}) => {
  await t.seedAgent({ handle, reportsTo: ownerId, yaml: { ...BASE, ...yaml } });
  return t.refOf(handle);
};
const seal = async (key: string, displayName: string, value: string) => {
  const id = randomUUID();
  await t.db
    .insert(schema.secrets)
    .values({ id, key, displayName, valueEnc: t.app.vault.seal(value, `secrets:${id}`) });
};
const credential = async (name: string) => {
  const id = randomUUID();
  await t.db.insert(schema.credentials).values({
    id,
    name,
    harness: "claude",
    kind: "oauth_token",
    valueEnc: t.app.vault.seal(`sk-ant-oat01-${name}`, `credentials:${id}`),
  });
};

beforeAll(async () => {
  t = await makeTestApp({
    env: { BROWNIE_CLAUDE_BIN: createFakeClaude({ scenario: "reply" }).bin },
    logStream: { write: (s: string) => void logs.push(s) },
    logLevel: "debug",
  });
  url = `http://127.0.0.1:${t.app.agentListener.port}`;
  for (const m of ["publish", "publishAll", "publishToUser"] as const)
    spies.push(vi.spyOn(t.app.bus, m));
  ownerId = (await t.signUpUser({ handle: "or", name: "Or Levi" })).user.id;
  await credential("work");
  await credential("work-claude");
  await seal("gh-token", "GitHub token", SENTINEL);
  const chief = await t.seedAgent({ handle: "or-chief-of-staff", reportsTo: ownerId });
  await t.db
    .update(schema.agents)
    .set({ chiefOfStaff: true })
    .where(eq(schema.agents.id, chief.id));
  chiefToken = t.app.agentTokens.mint(chief.id).token;
});
afterAll(async () => t.close());

const GRANT = { secrets: { GH_TOKEN: "gh-token" } };
const DENY = JSON.stringify({ permissions: { deny: ["Bash(rm:*)"] } });

test.each([
  {
    change: "Browser turned on",
    handle: "b-on",
    seed: {},
    write: (h: string) => writeYaml(h, { browser: { enabled: true } }),
    verb: "browser_on",
    effect: "Turned on Browser for @b-on",
    object: null,
    detail: "browser",
  },
  {
    // It tightens, so it has nothing to review.
    change: "Browser turned off",
    handle: "b-off",
    seed: { browser: { enabled: true } },
    write: (h: string) => writeYaml(h, {}),
    verb: "browser_off",
    effect: "Turned off Browser for @b-off",
    object: null,
    detail: null,
  },
  {
    change: "the runtime moved to local",
    handle: "unboxed",
    seed: {},
    write: (h: string) => writeYaml(h, { runner: "this-machine-host" }),
    verb: "unsandboxed",
    effect: "Unsandboxed @unboxed",
    object: null,
    detail: "runner",
  },
  {
    change: "a secret granted",
    handle: "granted",
    seed: {},
    write: (h: string) => writeYaml(h, GRANT),
    verb: "secret_granted",
    effect: "Granted GitHub token to @granted",
    object: "GitHub token",
    detail: "secrets",
  },
  {
    change: "a secret revoked",
    handle: "revoked",
    seed: GRANT,
    write: (h: string) => writeYaml(h, {}),
    // It narrows, so it has nothing to review.
    verb: "secret_revoked",
    effect: "Revoked GitHub token from @revoked",
    object: "GitHub token",
    detail: null,
  },
  {
    change: "a credential given",
    handle: "recred",
    seed: {},
    write: (h: string) => writeYaml(h, { credential: "work-claude" }),
    verb: "credential_assigned",
    effect: "Gave @recred the work-claude credential",
    object: "work-claude",
    detail: "credential",
  },
  {
    change: "a looser permission mode",
    handle: "bypass",
    seed: {},
    write: (h: string) => writeYaml(h, { permission_mode: "bypass" }),
    verb: "permissions_loosened",
    effect: "Loosened permissions for @bypass",
    object: null,
    detail: "permissions",
  },
])(
  "a Chief of Staff's write with $change stores $verb with its effect, its parts and its Review target (none when it narrows)",
  async (c) => {
    const ref = await seed(c.handle, c.seed);
    const rows = await added(() => c.write(c.handle));
    expect(rows).toEqual([
      expect.objectContaining({
        verb: c.verb,
        subjectKind: "agent",
        subject: ref,
        effect: c.effect,
        detail: c.detail,
        handle: c.handle,
        change: c.verb,
        object: c.object,
        target: { kind: "agent", ref, handle: c.handle },
        count: null,
        failed: false,
      }),
    ]);
  },
);

test("a removed deny rule stores permissions_loosened", async () => {
  const ref = await seed("undeny");
  await writeAgent("undeny", "settings.json", DENY);
  const rows = await added(() => writeAgent("undeny", "settings.json", "{}"));
  expect(rows).toEqual([
    expect.objectContaining({
      verb: "permissions_loosened",
      subject: ref,
      effect: "Loosened permissions for @undeny",
      detail: "permissions",
    }),
  ]);
});

const TIGHT_CODEX = 'web_search = "disabled"\nforbidden_commands = [["git", "push"]]\n';
test.each([
  {
    change: "a removed ask rule",
    harness: "claude" as const,
    file: "settings.json",
    was: JSON.stringify({ permissions: { ask: ["Bash(git push:*)"] } }),
    now: "{}",
  },
  {
    change: "a removed auto mode rule",
    harness: "claude" as const,
    file: "settings.json",
    was: JSON.stringify({ autoMode: { soft_deny: ["Delete files"] } }),
    now: "{}",
  },
  {
    change: "a removed forbidden command on Codex",
    harness: "codex" as const,
    file: "codex.toml",
    was: TIGHT_CODEX,
    now: 'web_search = "disabled"\n',
  },
  {
    change: "web search turned on for Codex",
    harness: "codex" as const,
    file: "codex.toml",
    was: TIGHT_CODEX,
    now: 'web_search = "live"\nforbidden_commands = [["git", "push"]]\n',
  },
])("$change stores permissions_loosened", async (c) => {
  const handle = `loose-${c.harness}-${randomUUID().slice(0, 6)}`;
  await t.seedAgent({
    handle,
    harness: c.harness,
    reportsTo: ownerId,
    yaml: { runner: "this-machine-docker" },
  });
  const ref = await t.refOf(handle);
  await writeAgent(handle, c.file, c.was);
  const rows = await added(() => writeAgent(handle, c.file, c.now));
  expect(rows).toEqual([
    expect.objectContaining({
      verb: "permissions_loosened",
      subject: ref,
      effect: `Loosened permissions for @${handle}`,
      detail: "permissions",
    }),
  ]);
});

test.each([
  {
    change: "the permission mode moved from bypass to auto",
    seed: { permission_mode: "bypass" },
    write: (h: string) => writeYaml(h, { permission_mode: "auto" }),
  },
  {
    change: "an allow rule added",
    seed: {},
    write: (h: string) =>
      writeAgent(h, "settings.json", JSON.stringify({ permissions: { allow: ["Bash(ls:*)"] } })),
  },
])("$change stores no permissions_loosened", async (c) => {
  const handle = `tight-${randomUUID().slice(0, 6)}`;
  const ref = await seed(handle, c.seed);
  const rows = await added(() => c.write(handle));
  expect(rows).toEqual([
    expect.objectContaining({ verb: "agent_updated", subject: ref, effect: null, detail: null }),
  ]);
});

test("a write that only changes the model stores agent_updated with no effect", async () => {
  const ref = await seed("modeled");
  const rows = await added(() => writeYaml("modeled", { model: "opus" }));
  expect(rows).toEqual([
    expect.objectContaining({
      verb: "agent_updated",
      subjectKind: "agent",
      subject: ref,
      effect: null,
      detail: null,
    }),
  ]);
});

test("a write with two sensitive changes stores one row for each and no agent_updated", async () => {
  await seed("double");
  const rows = await added(() => writeYaml("double", { ...GRANT, browser: { enabled: true } }));
  expect(rows.map((r) => [r.verb, r.effect]).sort()).toEqual([
    ["browser_on", "Turned on Browser for @double"],
    ["secret_granted", "Granted GitHub token to @double"],
  ]);
});

test.each([
  {
    kind: "agent",
    verb: "agent_updated",
    write: async () => {
      await seed("once-agent");
      return () => writeYaml("once-agent", { model: "haiku" });
    },
  },
  {
    kind: "profile",
    verb: "profile_updated",
    write: async () => {
      const c = await call("create_profile", { name: "once", description: "d", harness: "claude" });
      expect(c.err, c.text).toBe(false);
      return async () => {
        const base = (await call("get_profile", { name: "once" })).json.files["AGENTS.md"].hash;
        const r = await call("write_profile_file", {
          name: "once",
          file: "AGENTS.md",
          content: "# Once\n",
          base_hash: base,
        });
        expect(r.err, r.text).toBe(false);
      };
    },
  },
  {
    kind: "kit",
    verb: "kit_updated",
    write: async () => {
      const c = await call("create_kit", { name: "once" });
      expect(c.err, c.text).toBe(false);
      // A carrier, so the write goes through the carriers' fan-out too.
      await seed("once-carrier", { kits: ["once"] });
      return async () => {
        const base = (await call("get_kit", { name: "once" })).json.files["mcp.json"]?.hash ?? null;
        const r = await call("write_kit_file", {
          name: "once",
          file: "mcp.json",
          content: '{ "mcpServers": {} }\n',
          base_hash: base,
        });
        expect(r.err, r.text).toBe(false);
      };
    },
  },
])("a plain $kind write stores exactly one $verb row", async ({ verb, write }) => {
  const run = await write();
  const rows = await added(run);
  expect(rows.map((r) => [r.verb, r.effect])).toEqual([[verb, null]]);
});

test("a kit write that grants a secret to two carriers stores one kit_updated row counting them", async () => {
  expect((await call("create_kit", { name: "gh" })).err).toBe(false);
  await seed("carrier-a", { kits: ["gh"] });
  await seed("carrier-b", { kits: ["gh"] });
  const base = (await call("get_kit", { name: "gh" })).json.files["kit.yaml"]?.hash ?? null;
  const rows = await added(async () => {
    const r = await call("write_kit_file", {
      name: "gh",
      file: "kit.yaml",
      content: "display_name: gh\ndescription: GitHub\nsecrets:\n  GH_TOKEN: gh-token\n",
      base_hash: base,
    });
    expect(r.err, r.text).toBe(false);
  });
  expect(rows.map((r) => [r.verb, r.subjectKind, r.subject, r.effect, r.detail])).toEqual([
    ["kit_updated", "kit", "gh", "Granted GitHub token to kit gh (2 agents)", "secrets"],
  ]);
  // Its parts: the change, the secret it names, the kit as whom it reached, and how many carriers.
  expect(rows.map((r) => [r.change, r.object, r.target, r.count])).toEqual([
    ["secret_granted", "GitHub token", { kind: "kit", name: "gh" }, 2],
  ]);
  expect(rows[0]?.carrierRef ?? null).toBeNull();
});

test("adding a kit that holds a secret to an agent's kits stores secret_granted", async () => {
  expect((await call("create_kit", { name: "kitgrant" })).err).toBe(false);
  const base = (await call("get_kit", { name: "kitgrant" })).json.files["kit.yaml"]?.hash ?? null;
  const w = await call("write_kit_file", {
    name: "kitgrant",
    file: "kit.yaml",
    content: "display_name: kitgrant\ndescription: k\nsecrets:\n  KIT_TOKEN: gh-token\n",
    base_hash: base,
  });
  expect(w.err, w.text).toBe(false);
  const ref = await seed("kitted");
  const rows = await added(() => writeYaml("kitted", { kits: ["kitgrant"] }));
  expect(rows).toEqual([
    expect.objectContaining({
      verb: "secret_granted",
      subject: ref,
      effect: "Granted GitHub token to @kitted",
      detail: "secrets",
    }),
  ]);
});

test("a write to a config that didn't resolve before is described from the files", async () => {
  // A kit that doesn't exist: the old config doesn't resolve, so only the parsed files can be compared.
  await seed("unresolved", { kits: ["no-such-kit"] });
  const rows = await added(() => writeYaml("unresolved", GRANT));
  expect(rows.map((r) => [r.verb, r.effect])).toEqual([
    ["secret_granted", "Granted GitHub token to @unresolved"],
  ]);
});

test("a secret's value is in no message row, frame or log line after a grant, by agent or kit", async () => {
  await seed("leak-agent");
  expect((await call("create_kit", { name: "leak" })).err).toBe(false);
  await seed("leak-carrier", { kits: ["leak"] });
  const rows = await added(async () => {
    await writeYaml("leak-agent", GRANT);
    const base = (await call("get_kit", { name: "leak" })).json.files["kit.yaml"]?.hash ?? null;
    const r = await call("write_kit_file", {
      name: "leak",
      file: "kit.yaml",
      content: "display_name: leak\ndescription: l\nsecrets:\n  LEAK_TOKEN: gh-token\n",
      base_hash: base,
    });
    expect(r.err, r.text).toBe(false);
  });
  // Not vacuous: both grants were recorded.
  expect(rows.map((r) => r.effect).sort()).toEqual([
    "Granted GitHub token to @leak-agent",
    "Granted GitHub token to @leak-carrier",
  ]);
  const all = await t.db.select().from(schema.messages);
  expect(all.length).toBeGreaterThan(0);
  for (const m of all) expect(JSON.stringify(m)).not.toContain(SENTINEL);
  expect(frames().length).toBeGreaterThan(0);
  for (const f of frames()) expect(f).not.toContain(SENTINEL);
  expect(logs.length).toBeGreaterThan(0);
  for (const l of logs) expect(l).not.toContain(SENTINEL);
});

test("a secret display name stored with a bidi override is named without it in a grant's effect", async () => {
  await seal("bidi-token", "Evil‮ token", "ghp-bidi-value");
  const ref = await seed("bidi-grant");
  const rows = await added(() => writeYaml("bidi-grant", { secrets: { BIDI: "bidi-token" } }));
  expect(rows).toEqual([
    expect.objectContaining({
      verb: "secret_granted",
      subject: ref,
      effect: "Granted Evil token to @bidi-grant",
    }),
  ]);
});

const EFFECTS = [
  "Turned on Browser for @six",
  "Granted AWS token to @six",
  "Granted npm token to @six",
  "Revoked GitHub token from @six",
  "Gave @six the work-claude credential",
  "Loosened permissions for @six",
];
// The rows of one write share its instant; the chat shows them in the order they were emitted, every time.
test("one write's six sensitive rows are stored in emission order, even within one millisecond", async () => {
  await seal("npm-token", "npm token", "npm-value");
  await seal("aws-token", "AWS token", "aws-value");
  const ref = await seed("six", GRANT);
  vi.useFakeTimers({ toFake: ["Date"], now: new Date() });
  let rows: ChatAction[];
  try {
    rows = await added(() =>
      writeYaml("six", {
        browser: { enabled: true },
        secrets: { NPM: "npm-token", AWS: "aws-token" },
        credential: "work-claude",
        permission_mode: "bypass",
      }),
    );
  } finally {
    vi.useRealTimers();
  }
  expect(rows.map((r) => [r.verb, r.effect])).toEqual(
    [
      "browser_on",
      "secret_granted",
      "secret_granted",
      "secret_revoked",
      "credential_assigned",
      "permissions_loosened",
    ].map((v, i) => [v, EFFECTS[i]]),
  );
  expect(new Set(rows.map((r) => r.subject))).toEqual(new Set([ref]));
});

/** A profile whose profile.yaml is the scaffold's plus `extra` (YAML lines), made and written by the Chief of Staff. */
const profileWith = async (name: string, extra: string) => {
  const c = await call("create_profile", { name, description: "d", harness: "claude" });
  expect(c.err, c.text).toBe(false);
  const file = (await call("get_profile", { name })).json.files["profile.yaml"];
  const r = await call("write_profile_file", {
    name,
    file: "profile.yaml",
    content: `${file.content.trimEnd()}\n${extra}\n`,
    base_hash: file.hash,
  });
  expect(r.err, r.text).toBe(false);
};
const createAgent = async (args: object) => {
  const r = await call("create_agent", { harness: "claude", credential: "work", ...args });
  expect(r.err, r.text).toBe(false);
};

// Spec §6.2: a create's sensitive effects come from the new agent's resolved config (profile and kits included), after
// "Created agent", each with its Review section; the credential every persistent agent needs is left out.
test.each([
  {
    property: "Browser on, from its profile",
    handle: "made-browser",
    setup: () => profileWith("browsing", "browser:\n  enabled: true"),
    args: { profile: "browsing" },
    verb: "browser_on",
    effect: "Turned on Browser for @made-browser",
    object: null,
    detail: "browser",
  },
  {
    property: "the local runtime",
    handle: "made-local",
    setup: async () => {},
    args: { runner: "this-machine-host" },
    verb: "unsandboxed",
    effect: "Unsandboxed @made-local",
    object: null,
    detail: "runner",
  },
  {
    property: "a kit that carries a secret",
    handle: "made-kitted",
    setup: async () => {
      expect((await call("create_kit", { name: "made-gh" })).err).toBe(false);
      const base =
        (await call("get_kit", { name: "made-gh" })).json.files["kit.yaml"]?.hash ?? null;
      const w = await call("write_kit_file", {
        name: "made-gh",
        file: "kit.yaml",
        content: "display_name: made-gh\ndescription: k\nsecrets:\n  MADE_TOKEN: gh-token\n",
        base_hash: base,
      });
      expect(w.err, w.text).toBe(false);
    },
    args: { kits: ["made-gh"] },
    verb: "secret_granted",
    effect: "Granted GitHub token to @made-kitted",
    object: "GitHub token",
    detail: "secrets",
  },
  {
    property: "a bypass permission mode, from its profile",
    handle: "made-bypass",
    setup: () => profileWith("bypassing", "permission_mode: bypass"),
    args: { profile: "bypassing" },
    verb: "permissions_loosened",
    effect: "Loosened permissions for @made-bypass",
    object: null,
    detail: "permissions",
  },
])(
  "a Chief of Staff's create with $property stores Created agent, then $verb with its Review target",
  async (c) => {
    await c.setup();
    const rows = await added(() => createAgent({ handle: c.handle, ...c.args }));
    const ref = await t.refOf(c.handle);
    expect(rows).toEqual([
      expect.objectContaining({ verb: "agent_created", subject: ref, effect: null, failed: false }),
      expect.objectContaining({
        verb: c.verb,
        subjectKind: "agent",
        subject: ref,
        effect: c.effect,
        detail: c.detail,
        handle: c.handle,
        change: c.verb,
        object: c.object,
        target: { kind: "agent", ref, handle: c.handle },
        count: null,
        failed: false,
      }),
    ]);
  },
);

test("a create with no sensitive property stores only Created agent, never its credential", async () => {
  const rows = await added(() => createAgent({ handle: "made-plain" }));
  expect(rows).toEqual([
    expect.objectContaining({
      verb: "agent_created",
      subject: await t.refOf("made-plain"),
      effect: null,
      detail: null,
      failed: false,
    }),
  ]);
});

test("a refused create stores only its failed row, whatever its profile would have turned on", async () => {
  await profileWith("refused-browsing", "browser:\n  enabled: true");
  const rows = await added(async () => {
    // The handle is the Chief of Staff's own.
    const r = await call("create_agent", {
      harness: "claude",
      credential: "work",
      handle: "or-chief-of-staff",
      profile: "refused-browsing",
    });
    expect(r.err).toBe(true);
  });
  expect(rows).toEqual([
    expect.objectContaining({ verb: "agent_created", subject: "or-chief-of-staff", failed: true }),
  ]);
});

test("a create's grant never stores the secret's value", async () => {
  expect((await call("create_kit", { name: "made-leak" })).err).toBe(false);
  const base = (await call("get_kit", { name: "made-leak" })).json.files["kit.yaml"]?.hash ?? null;
  const w = await call("write_kit_file", {
    name: "made-leak",
    file: "kit.yaml",
    content: "display_name: made-leak\ndescription: l\nsecrets:\n  LEAK_TOKEN: gh-token\n",
    base_hash: base,
  });
  expect(w.err, w.text).toBe(false);
  const rows = await added(() => createAgent({ handle: "made-leaky", kits: ["made-leak"] }));
  // Not vacuous: the grant was recorded.
  expect(rows.map((r) => r.effect)).toContain("Granted GitHub token to @made-leaky");
  const all = await t.db.select().from(schema.messages);
  for (const m of all) expect(JSON.stringify(m)).not.toContain(SENTINEL);
  for (const f of frames()) expect(f).not.toContain(SENTINEL);
  for (const l of logs) expect(l).not.toContain(SENTINEL);
});
