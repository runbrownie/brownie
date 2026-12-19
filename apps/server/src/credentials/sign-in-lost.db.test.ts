import { randomUUID } from "node:crypto";
import { schema } from "@brownie/db";
import { desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { AccountCarrier } from "../drive/account-carriers.ts";
import { accountFile } from "../drive/layout.ts";
import { createFakeDrive } from "../drive/testing/fake-drive.ts";
import { containerRefreshRunner } from "../harnesses/codex/sign-in/refresh-run.ts";
import { FakePushSender } from "../push/sender.ts";
import { FakeDockerClient } from "../runtime/docker/testing/fake-docker.ts";
import { makeTestApp, signUp } from "../test/helpers.ts";
import { KeyedMutex } from "../workspace/lock.ts";
import { CHATGPT_SIGN_IN_LOST, ChatgptRefresh } from "./chatgpt-refresh.ts";
import { SignInLost } from "./sign-in-lost.ts";

/**
 * Runners spec §10.3: a lost ChatGPT sign-in is one Inbox item per account, updated in place, with a push that names
 * no account; signing in again clears it. Over the real app (its Inbox, push and credentials) and real Postgres.
 */
type Harness = Awaited<ReturnType<typeof makeTestApp>>;
let h: Harness;
let sender: FakePushSender;
let or: { id: string; cookie: string };
let n = 0;

beforeAll(async () => {
  sender = new FakePushSender();
  h = await makeTestApp({ pushSender: sender });
  const me = await signUp(h.app, { handle: "or" });
  or = { id: me.user.id, cookie: me.cookie };
});
afterAll(() => h.close());

const NOW = new Date("2026-12-19T12:00:00Z");

/** An account file as Codex writes it. */
const authFile = (account: string, expires = NOW) =>
  Buffer.from(
    JSON.stringify({
      OPENAI_API_KEY: null,
      tokens: {
        id_token: "id",
        access_token: `h.${Buffer.from(JSON.stringify({ exp: Math.floor(expires.getTime() / 1000) })).toString("base64url")}.s`,
        refresh_token: "rt-1",
        account_id: account,
      },
      last_refresh: NOW.toISOString(),
    }),
  );

/** A ChatGPT sign-in credential and `agents` Codex agents on it. */
async function signInWith(agents: number) {
  const accountKey = `acct-${randomUUID().slice(0, 8)}`;
  const name = `chatgpt-${accountKey}`;
  const id = randomUUID();
  await h.db.insert(schema.credentials).values({
    id,
    name,
    harness: "codex",
    kind: "chatgpt",
    valueEnc: null,
    accountKey,
  });
  const addAgent = () =>
    h.seedAgent({ handle: `codex${++n}`, harness: "codex", yaml: { credential: name } });
  for (let i = 0; i < agents; i++) await addAgent();
  return { accountKey, name, id, addAgent };
}

/** Or's Inbox items about the credential. */
const itemsAbout = async (name: string) =>
  (await h.app.inbox.inboxPage(or.id, undefined, 200, { all: true })).items.filter(
    (i) => i.link.kind === "credential" && i.link.name === name,
  );

test("three agents losing one sign-in make one Inbox item that counts three", async () => {
  const s = await signInWith(3);

  for (let i = 0; i < 3; i++) await h.app.signInLost.raise(s.accountKey);

  const items = await itemsAbout(s.name);
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({
    kind: "credential",
    notice: "chatgpt_sign_in_lost",
    read: false,
    preview: "3 agents can't run Codex until you sign in again.",
    link: { kind: "credential", name: s.name },
    credential: { name: s.name, current: true },
  });
  // The credential is marked lost the way the server's refresh marks it, so its sweep leaves it alone.
  const [row] = await h.db.select().from(schema.credentials).where(eq(schema.credentials.id, s.id));
  expect(row?.rejectedAt).not.toBeNull();
  expect(row?.lastError).toBe(CHATGPT_SIGN_IN_LOST);
});

test("a second loss on the same account updates the item instead of adding one", async () => {
  const s = await signInWith(1);
  await h.app.signInLost.raise(s.accountKey);
  const [first] = await itemsAbout(s.name);
  expect(first?.preview).toBe("1 agent can't run Codex until you sign in again.");

  await s.addAgent();
  await h.app.signInLost.raise(s.accountKey);

  const items = await itemsAbout(s.name);
  expect(items.map((i) => i.id)).toEqual([first?.id]);
  expect(items[0]?.preview).toBe("2 agents can't run Codex until you sign in again.");
});

test("the push names no account", async () => {
  const s = await signInWith(2);
  const [session] = await h.db
    .select({ id: schema.sessions.id })
    .from(schema.sessions)
    .where(eq(schema.sessions.userId, or.id))
    .orderBy(desc(schema.sessions.createdAt))
    .limit(1);
  if (!session) throw new Error("no session");
  await h.app.push.baseline(or.id);
  await h.db.insert(schema.pushSubscriptions).values({
    id: `sub-${s.accountKey}`,
    userId: or.id,
    sessionId: session.id,
    endpoint: `https://push.example.test/${s.accountKey}`,
    p256dh: "p256dh-key",
    auth: "auth-key",
  });
  sender.sent.length = 0;

  await h.app.signInLost.raise(s.accountKey);
  await h.app.push.idle();

  expect(sender.sent).toHaveLength(1);
  const payload = sender.sent[0]?.payload;
  expect(payload).toMatchObject({
    title: "ChatGPT sign-in expired",
    url: `/settings/credentials?${new URLSearchParams({ credential: s.name })}`,
  });
  const shown = `${payload?.title} ${payload?.body}`;
  expect(shown).not.toContain(s.name);
  expect(shown).not.toContain(s.accountKey);
  await h.db
    .delete(schema.pushSubscriptions)
    .where(eq(schema.pushSubscriptions.id, `sub-${s.accountKey}`));
});

test("signing in again clears the item", async () => {
  const s = await signInWith(2);
  await h.app.signInLost.raise(s.accountKey);
  expect(await itemsAbout(s.name)).toHaveLength(1);

  await h.app.credentials.fromChatgptSignIn({
    userId: or.id,
    accountId: s.accountKey,
    bytes: authFile(s.accountKey),
  });

  expect(await itemsAbout(s.name)).toEqual([]);
  const [row] = await h.db.select().from(schema.credentials).where(eq(schema.credentials.id, s.id));
  expect(row?.rejectedAt).toBeNull();
  // A later loss raises a new item.
  await h.app.signInLost.raise(s.accountKey);
  expect(await itemsAbout(s.name)).toHaveLength(1);
});

test("a sign-in the server's refresh marked dead raises the same item", async () => {
  const s = await signInWith(2);
  const drive = createFakeDrive();
  await drive.write(accountFile(s.accountKey), authFile(s.accountKey));
  // Fake Codex in the throwaway: the sign-in can't be refreshed any more.
  const docker = new FakeDockerClient();
  docker.helperRun = async (_opts, stdin) => {
    const answer = {
      id: 2,
      result: { authMethod: "chatgpt", authToken: null, requiresOpenaiAuth: true },
    };
    const copy = (stdin ?? "").split("\n")[0] ?? "{}";
    return { code: 0, stdout: `${JSON.stringify(answer)}\n--brownie-auth-json--\n${copy}\n` };
  };
  const carriers: AccountCarrier[] = [{ accountKey: s.accountKey, credential: s.name, agents: [] }];
  const quiet = () => {};
  const refresh = new ChatgptRefresh({
    db: h.db,
    drive,
    carriers: async () => carriers,
    runner: () =>
      containerRefreshRunner({
        docker,
        image: "brownie-base:test",
        serverId: async () => "server-1",
        bin: "/usr/local/bin/codex",
      }),
    lock: new KeyedMutex(),
    now: () => NOW,
    log: { info: quiet, warn: quiet, error: quiet },
    onLost: (accountKey) => h.app.signInLost.raise(accountKey),
  });

  await refresh.run();

  const items = await itemsAbout(s.name);
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({
    notice: "chatgpt_sign_in_lost",
    preview: "2 agents can't run Codex until you sign in again.",
  });
  // An agent of the account losing it as well updates that item.
  await h.app.signInLost.raise(s.accountKey);
  expect((await itemsAbout(s.name)).map((i) => i.id)).toEqual(items.map((i) => i.id));
});

/**
 * Check 4 (runners spec §10.3): an agent's report that Codex couldn't refresh is weighed against the account file. The
 * server's refresh runs fake Codex in a throwaway: `refresh` hands out new tokens, `lost` finds the sign-in dead.
 */
function accountWorld(s: { accountKey: string; name: string }) {
  const drive = createFakeDrive();
  const codex = { mode: "refresh" as "refresh" | "lost", runs: 0 };
  const docker = new FakeDockerClient();
  docker.helperRun = async (_opts, stdin) => {
    codex.runs += 1;
    const copy = JSON.parse((stdin ?? "").split("\n")[0] ?? "{}");
    const next =
      codex.mode === "lost"
        ? copy
        : { ...copy, tokens: { ...copy.tokens, refresh_token: `rt-${codex.runs + 1}` } };
    const answer = {
      id: 2,
      result: {
        authMethod: "chatgpt",
        authToken: codex.mode === "lost" ? null : "at-new",
        requiresOpenaiAuth: true,
      },
    };
    return {
      code: 0,
      stdout: `${JSON.stringify(answer)}\n--brownie-auth-json--\n${JSON.stringify(next)}\n`,
    };
  };
  const logs: string[] = [];
  const log = { info: (_o: object, msg: string) => void logs.push(msg) };
  const carriers: AccountCarrier[] = [
    {
      accountKey: s.accountKey,
      credential: s.name,
      agents: [1, 2].map((i) => ({ id: randomUUID(), ref: `r${i}`, handle: `h${i}` })),
    },
  ];
  const refresh = new ChatgptRefresh({
    db: h.db,
    drive,
    carriers: async () => carriers,
    runner: () =>
      containerRefreshRunner({
        docker,
        image: "brownie-base:test",
        serverId: async () => "server-1",
        bin: "/usr/local/bin/codex",
      }),
    lock: new KeyedMutex(),
    now: () => NOW,
    log: { ...log, warn: log.info, error: log.info },
    onLost: (accountKey) => lost.raise(accountKey),
  });
  const lost = new SignInLost({
    db: h.db,
    drive,
    inbox: h.app.inbox,
    carriers: async () => carriers,
    now: () => NOW,
    refresh: () => refresh,
    log,
  });
  const etag = async () => (await drive.stat(accountFile(s.accountKey)))?.etag;
  return { drive, codex, logs, refresh, lost, etag };
}

const credentialOf = async (id: string) =>
  (await h.db.select().from(schema.credentials).where(eq(schema.credentials.id, id)))[0];

test("an old process reporting a reused token after a successful refresh leaves the sign-in good", async () => {
  const s = await signInWith(2);
  const w = accountWorld(s);
  await w.drive.write(accountFile(s.accountKey), authFile(s.accountKey));
  const startedOn = await w.etag();
  // The server refreshed the account since that process started.
  expect(await w.refresh.refresh(s.accountKey)).toBe("written");
  expect(w.codex.runs).toBe(1);

  expect(await w.lost.confirm(s.accountKey, startedOn)).toBe("stale");

  expect(w.logs).toContain("chatgpt.stale_failure");
  // Nothing more is spent, nothing is marked, and nobody is told.
  expect(w.codex.runs).toBe(1);
  expect(await itemsAbout(s.name)).toEqual([]);
  expect((await credentialOf(s.id))?.rejectedAt).toBeNull();
});

test("a reused token on an unchanged file runs one server refresh, which succeeds, and marks nothing", async () => {
  const s = await signInWith(2);
  const w = accountWorld(s);
  // Not due: only the report makes the server refresh it.
  await w.drive.write(
    accountFile(s.accountKey),
    authFile(s.accountKey, new Date(NOW.getTime() + 24 * 60 * 60_000)),
  );

  expect(await w.lost.confirm(s.accountKey, await w.etag())).toBe("good");

  expect(w.codex.runs).toBe(1);
  expect(await itemsAbout(s.name)).toEqual([]);
  expect((await credentialOf(s.id))?.rejectedAt).toBeNull();
});

test("a reused token on an unchanged file whose server refresh fails for good is lost, with one item", async () => {
  const s = await signInWith(2);
  const w = accountWorld(s);
  await w.drive.write(accountFile(s.accountKey), authFile(s.accountKey));
  w.codex.mode = "lost";

  expect(await w.lost.confirm(s.accountKey, await w.etag())).toBe("lost");
  // A second agent of the account reporting the same: the account is marked already, the item stays one.
  await w.lost.raise(s.accountKey);

  expect(w.codex.runs).toBe(1);
  const items = await itemsAbout(s.name);
  expect(items).toHaveLength(1);
  expect(items[0]?.preview).toBe("2 agents can't run Codex until you sign in again.");
  const row = await credentialOf(s.id);
  expect(row?.rejectedAt).not.toBeNull();
  expect(row?.lastError).toBe(CHATGPT_SIGN_IN_LOST);
});

test.each([
  ["doesn't parse", Buffer.from("{not json")],
  ["has no refresh token", Buffer.from(JSON.stringify({ tokens: { account_id: "acct-x" } }))],
  ["is missing", undefined],
])("the sweep finds an account file that %s lost, with one item", async (_why, body) => {
  const s = await signInWith(2);
  const w = accountWorld(s);
  if (body) await w.drive.write(accountFile(s.accountKey), body);

  await w.refresh.run();

  expect(w.logs).toContain("chatgpt.account_file_unusable");
  expect(w.codex.runs).toBe(0);
  expect(await itemsAbout(s.name)).toHaveLength(1);
  expect((await credentialOf(s.id))?.lastError).toBe(CHATGPT_SIGN_IN_LOST);
});
