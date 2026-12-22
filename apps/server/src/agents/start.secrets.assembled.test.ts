import { randomUUID } from "node:crypto";
import { schema } from "@brownie/db";
import { createFakeClaude } from "@brownie/harness/testing";
import { afterAll, beforeAll, expect, test } from "vitest";
import { makeTestApp } from "../test/helpers.ts";
import { SECRET_ENTRY_INVALID } from "./errors.ts";
import { agentDoc, docAt, setAgentDoc } from "./testing/config-agents.ts";

/**
 * Spec §6 through the real start path (REST message → runtime → prepareStart → error event, lastError, notices): a
 * hand-edited `secrets:` entry never puts its key or a non-plain env name in any error, event, row or log line.
 */
const fake = createFakeClaude({ scenario: "reply" });
const lines: string[] = [];
let t: Awaited<ReturnType<typeof makeTestApp>>;
let cookie: string;

beforeAll(async () => {
  t = await makeTestApp({
    env: { BROWNIE_CLAUDE_BIN: fake.bin },
    logStream: { write: (s) => void lines.push(s) },
    logLevel: "debug",
  });
  cookie = (await t.signUpUser({ handle: "or" })).cookie;
  const id = randomUUID();
  await t.db.insert(schema.secrets).values({
    id,
    key: "some-key",
    displayName: "Some secret",
    valueEnc: Buffer.from([1, 2, 3]), // can't be opened: the decrypt failure
  });
});
afterAll(() => t.close());

const until = async (pred: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 250; i++) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("timeout");
};

const get = async (url: string) => {
  const res = await t.app.inject({ method: "GET", url, headers: { cookie } });
  expect(res.statusCode).toBe(200);
  return res.body;
};

/**
 * Every row of every table but `secrets` (which holds keys by design) and `config_documents` (the agent's config as
 * written, which is where the pasted text was put), as text.
 */
async function allRows(): Promise<string> {
  const tables = await t.sql<{ table_name: string }[]>`
    select table_name from information_schema.tables
    where table_schema = 'public' and table_type = 'BASE TABLE'
      and table_name not in ('secrets', 'config_documents')`;
  const out: string[] = [];
  for (const { table_name } of tables) {
    const rows = await t.sql.unsafe(`select t::text as row from "${table_name}" t`);
    for (const r of rows) out.push(String(r.row));
  }
  return out.join("\n");
}

/** Seeds an agent, hand-writes its agent.yaml's `secrets:` block, messages it and waits for the failed start. */
async function failedStart(handle: string, secretsYaml: string) {
  const agent = await t.seedAgent({ handle });
  const file = docAt(t.db, agent.ref, "agent.yaml");
  const own = JSON.parse(await agentDoc(file)) as { credential: string };
  await setAgentDoc(
    file,
    `harness: claude\nrunner: this-machine-host\ncredential: ${own.credential}\n${secretsYaml}`,
  );
  const res = await t.app.inject({
    method: "POST",
    url: "/api/messages",
    headers: { cookie },
    payload: { to: [agent.ref], body: "hello", urgent: false },
  });
  expect(res.statusCode).toBe(202);
  const agentUrl = `/api/agents/${agent.ref}`;
  await until(async () => JSON.parse(await get(agentUrl)).agent.status === "errored");
  // A restart loop would show as more error events or a process start: give it time to happen.
  await new Promise((r) => setTimeout(r, 500));
  const events = await get(`${agentUrl}/events`);
  const errors = (JSON.parse(events).events as { event: { type: string; message?: string } }[])
    .map((e) => e.event)
    .filter((e) => e.type === "error");
  return {
    agent,
    lastError: JSON.parse(await get(agentUrl)).agent.lastError as string,
    errors,
    everything: [
      await get(agentUrl),
      events,
      await get("/api/agents"),
      await get("/api/inbox"),
      await allRows(),
      lines.join(""),
    ].join("\n"),
  };
}

const sessionStarts = () =>
  fake.log().filter((e) => e.kind === "start" && !e.argv.includes("--version"));

test.each([
  [
    "a token-shaped key that names no secret",
    "gh-missing",
    "secrets:\n  GH_TOKEN: ghptok3nlike0value\n",
    "Secret for GH_TOKEN isn't set. Add it in Settings → Secrets.",
    ["ghptok3nlike0value"],
  ],
  [
    "a pasted token (with _) in the key position",
    "gh-pasted",
    "secrets:\n  GH_TOKEN: ghp_tok3nlike0value\n",
    "INVALID_CONFIG",
    ["ghp_tok3nlike0value"],
  ],
  [
    "a pasted token as the env name",
    "env-pasted",
    "secrets:\n  ghp_Tok3nLike: some-key\n",
    SECRET_ENTRY_INVALID,
    ["ghp_Tok3nLike", "some-key"],
  ],
  [
    "a pasted token as the env name of a missing key",
    "env-pasted-missing",
    "secrets:\n  ghp_Tok3nLike: no-such-key\n",
    SECRET_ENTRY_INVALID,
    ["ghp_Tok3nLike", "no-such-key"],
  ],
  [
    "an undecryptable secret",
    "gh-undecryptable",
    "secrets:\n  GH_TOKEN: some-key\n",
    "Can't decrypt the secret for GH_TOKEN. Was BROWNIE_SECRET_KEY changed?",
    ["some-key"],
  ],
  ["the old list shape", "old-shape", "secrets: [GH_TOKEN]\n", "INVALID_CONFIG", []],
])(
  "%s: the start fails once with the copy; nothing leaks",
  async (_n, handle, yaml, copy, secrets) => {
    const before = sessionStarts().length;
    const r = await failedStart(handle, yaml);
    const message =
      copy === "INVALID_CONFIG"
        ? `The configuration of @${handle} is invalid. Fix it in Configure.`
        : copy;
    expect(r.lastError).toBe(message);
    expect(r.errors.map((e) => e.message)).toEqual([message]);
    expect(sessionStarts().length).toBe(before); // no process, no restart loop
    // The scan covers what it should: the copy is in it (events, rows, lastError) and so are the log lines.
    expect(r.everything).toContain(message);
    expect(lines.join("")).toContain(`/api/agents/${r.agent.ref}`);
    for (const s of secrets) expect(r.everything).not.toContain(s);
  },
);
