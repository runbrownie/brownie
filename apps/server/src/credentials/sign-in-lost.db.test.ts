import { randomUUID } from "node:crypto";
import { schema } from "@brownie/db";
import {
  CHATGPT_SIGN_IN_LOST,
  GOOGLE_SIGN_IN_LOST,
  signInLostBody,
  signInLostKind,
  signInLostNotice,
  signInLostPush,
  signInLostTitle,
} from "@brownie/shared";
import { desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { AccountCarrier } from "../drive/account-carriers.ts";
import {
  accountFile,
  accountFolder,
  agyAccountFolder,
  agyAccountTokenFile,
} from "../drive/layout.ts";
import { DrivePrepare, type PrepareInput } from "../drive/prepare.ts";
import { createFakeDrive } from "../drive/testing/fake-drive.ts";
import { createAgyAdapter } from "../harnesses/antigravity/adapter.ts";
import { containerRefreshRunner } from "../harnesses/codex/sign-in/refresh-run.ts";
import { createHarnessRegistry } from "../harnesses/registry.ts";
import { FakePushSender } from "../push/sender.ts";
import { FakeDockerClient } from "../runtime/docker/testing/fake-docker.ts";
import { makeTestApp, signUp } from "../test/helpers.ts";
import { AccountLostError } from "../workspace/errors.ts";
import { KeyedMutex } from "../workspace/lock.ts";
import { ChatgptRefresh } from "./chatgpt-refresh.ts";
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
/** The app's drive: where a sign-in saves the account file. */
const appDrive = createFakeDrive();

beforeAll(async () => {
  sender = new FakePushSender();
  h = await makeTestApp({ pushSender: sender, drive: appDrive });
  const me = await signUp(h.app, { handle: "or" });
  or = { id: me.user.id, cookie: me.cookie };
});
afterAll(() => h.close());

const NOW = new Date("2026-12-19T12:00:00Z");
/** What a start that found no account file reports. */
const missing = { etag: undefined };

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

const credentialOf = async (id: string) =>
  (await h.db.select().from(schema.credentials).where(eq(schema.credentials.id, id)))[0];

/** Or's Inbox items about the credential. */
const itemsAbout = async (name: string) =>
  (await h.app.inbox.inboxPage(or.id, undefined, 200, { all: true })).items.filter(
    (i) => i.link.kind === "credential" && i.link.name === name,
  );

test("three agents losing one sign-in make one Inbox item that counts three", async () => {
  const s = await signInWith(3);

  for (let i = 0; i < 3; i++) await h.app.signInLost.raise("chatgpt", s.accountKey, missing);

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
  await h.app.signInLost.raise("chatgpt", s.accountKey, missing);
  const [first] = await itemsAbout(s.name);
  expect(first?.preview).toBe("1 agent can't run Codex until you sign in again.");

  await s.addAgent();
  await h.app.signInLost.raise("chatgpt", s.accountKey, missing);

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

  await h.app.signInLost.raise("chatgpt", s.accountKey, missing);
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
  await h.app.signInLost.raise("chatgpt", s.accountKey, missing);
  expect(await itemsAbout(s.name)).toHaveLength(1);

  await h.app.credentials.fromChatgptSignIn({
    userId: or.id,
    accountId: s.accountKey,
    bytes: authFile(s.accountKey),
  });

  expect(await itemsAbout(s.name)).toEqual([]);
  const [row] = await h.db.select().from(schema.credentials).where(eq(schema.credentials.id, s.id));
  expect(row?.rejectedAt).toBeNull();
  // A raise for the old loss, arriving after the sign-in: nothing is re-marked, no item.
  await h.app.signInLost.raise("chatgpt", s.accountKey);
  expect(await itemsAbout(s.name)).toEqual([]);
  expect((await credentialOf(s.id))?.rejectedAt).toBeNull();
  // A later loss (a start that found the file unusable) raises a new item.
  await h.app.signInLost.raise("chatgpt", s.accountKey, {
    etag: (await appDrive.stat(accountFile(s.accountKey)))?.etag,
  });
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
    return {
      code: 0,
      stdout: `${JSON.stringify(answer)}\n`,
      files: { "/run/throwaway/auth.json": `${copy}\n` },
    };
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
    onLost: (accountKey) => h.app.signInLost.raise("chatgpt", accountKey),
  });

  await refresh.run();

  const items = await itemsAbout(s.name);
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({
    notice: "chatgpt_sign_in_lost",
    preview: "2 agents can't run Codex until you sign in again.",
  });
  // An agent of the account losing it as well updates that item.
  await h.app.signInLost.raise("chatgpt", s.accountKey);
  expect((await itemsAbout(s.name)).map((i) => i.id)).toEqual(items.map((i) => i.id));
});

/**
 * Check 4 (runners spec §10.3): an agent's report that Codex couldn't refresh is weighed against the account file. The
 * server's refresh runs fake Codex in a throwaway: `refresh` hands out new tokens, `lost` finds the sign-in dead.
 */
function accountWorld(
  s: { accountKey: string; name: string },
  o: { beforeRaise?: () => Promise<void> } = {},
) {
  const drive = createFakeDrive();
  const codex = { mode: "refresh" as "refresh" | "lost" | "refresh_then_error", runs: 0 };
  const docker = new FakeDockerClient();
  docker.helperRun = async (_opts, stdin) => {
    codex.runs += 1;
    const copy = JSON.parse((stdin ?? "").split("\n")[0] ?? "{}");
    const next =
      codex.mode === "lost"
        ? copy
        : { ...copy, tokens: { ...copy.tokens, refresh_token: `rt-${codex.runs + 1}` } };
    const answer =
      codex.mode === "refresh_then_error"
        ? { id: 2, error: { code: -32603, message: "boom" } }
        : {
            id: 2,
            result: {
              authMethod: "chatgpt",
              authToken: codex.mode === "lost" ? null : "at-new",
              requiresOpenaiAuth: true,
            },
          };
    return {
      code: 0,
      stdout: `${JSON.stringify(answer)}\n`,
      files: { "/run/throwaway/auth.json": `${JSON.stringify(next)}\n` },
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
    onLost: async (accountKey) => {
      await o.beforeRaise?.();
      await lost.raise("chatgpt", accountKey);
    },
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

test("a reused token on an account file the drive refuses marks nothing and tells nobody", async () => {
  const s = await signInWith(2);
  const w = accountWorld(s);
  await w.drive.write(accountFile(s.accountKey), authFile(s.accountKey));
  w.codex.mode = "lost";
  await w.drive.write("/elsewhere/x/f", Buffer.from("x"));
  await w.drive.link(accountFolder(s.accountKey), "/elsewhere/x");
  const before = await credentialOf(s.id);

  expect(await w.lost.confirm(s.accountKey, await w.etag())).toBe("good");

  expect(w.logs).toContain("chatgpt.account_refused");
  expect(w.codex.runs).toBe(0);
  expect(await itemsAbout(s.name)).toEqual([]);
  expect(await credentialOf(s.id)).toEqual(before);
});

test("a reused token on an unchanged file whose server refresh fails for good is lost, with one item", async () => {
  const s = await signInWith(2);
  const w = accountWorld(s);
  await w.drive.write(accountFile(s.accountKey), authFile(s.accountKey));
  w.codex.mode = "lost";

  expect(await w.lost.confirm(s.accountKey, await w.etag())).toBe("lost");
  // A second agent of the account reporting the same: the account is marked already, the item stays one.
  await w.lost.raise("chatgpt", s.accountKey);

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

test("a refresh marks the sign-in lost, the human signs in again, then the lost notice runs: nothing is re-marked, no item", async () => {
  const s = await signInWith(2);
  const w = accountWorld(s, {
    beforeRaise: async () => {
      await h.app.credentials.fromChatgptSignIn({
        userId: or.id,
        accountId: s.accountKey,
        bytes: authFile(s.accountKey),
      });
    },
  });
  await w.drive.write(accountFile(s.accountKey), authFile(s.accountKey));
  w.codex.mode = "lost";

  expect(await w.refresh.refresh(s.accountKey, { force: true })).toBe("lost");

  expect(await itemsAbout(s.name)).toEqual([]);
  expect((await credentialOf(s.id))?.rejectedAt).toBeNull();
});

test("a start's unusable file is not marked lost once a fresh file replaced it", async () => {
  const s = await signInWith(2);
  const w = accountWorld(s);
  await w.drive.write(accountFile(s.accountKey), Buffer.from("{not json"));
  const seen = await w.etag();
  // A fresh sign-in wrote the file after the start read it.
  await w.drive.write(accountFile(s.accountKey), authFile(s.accountKey));

  await w.lost.raise("chatgpt", s.accountKey, { etag: seen });

  expect(w.logs).toContain("chatgpt.refresh_raced");
  expect(await itemsAbout(s.name)).toEqual([]);
  expect((await credentialOf(s.id))?.rejectedAt).toBeNull();
});

test("agents reporting one refresh failure at once cause one server refresh", async () => {
  const s = await signInWith(2);
  const w = accountWorld(s);
  await w.drive.write(accountFile(s.accountKey), authFile(s.accountKey));
  const startedOn = await w.etag();

  const verdicts = await Promise.all([
    w.lost.confirm(s.accountKey, startedOn),
    w.lost.confirm(s.accountKey, startedOn),
    w.lost.confirm(s.accountKey, startedOn),
  ]);

  expect(w.codex.runs).toBe(1);
  expect([...verdicts].sort()).toEqual(["good", "stale", "stale"]);
  expect((await credentialOf(s.id))?.rejectedAt).toBeNull();
});

test("agents reporting at once on a sign-in found lost cause one server refresh and one item", async () => {
  const s = await signInWith(2);
  const w = accountWorld(s);
  await w.drive.write(accountFile(s.accountKey), authFile(s.accountKey));
  w.codex.mode = "lost";
  const startedOn = await w.etag();

  const verdicts = await Promise.all([
    w.lost.confirm(s.accountKey, startedOn),
    w.lost.confirm(s.accountKey, startedOn),
  ]);

  expect(w.codex.runs).toBe(1);
  expect(verdicts).toEqual(["lost", "lost"]);
  expect(await itemsAbout(s.name)).toHaveLength(1);
});

test("a copy Codex refreshed before its call failed is still written back", async () => {
  const s = await signInWith(1);
  const w = accountWorld(s);
  await w.drive.write(accountFile(s.accountKey), authFile(s.accountKey));
  w.codex.mode = "refresh_then_error";

  expect(await w.refresh.refresh(s.accountKey, { force: true })).toBe("written");

  const now = await w.drive.read(accountFile(s.accountKey));
  expect(JSON.parse(now?.body.toString("utf8") ?? "{}").tokens.refresh_token).toBe("rt-2");
  expect(w.logs).toContain("chatgpt.refresh_retry");
});

test("a model list whose call failed still writes back the copy Codex refreshed", async () => {
  const s = await signInWith(1);
  const w = accountWorld(s);
  await w.drive.write(accountFile(s.accountKey), authFile(s.accountKey));
  const refreshed = Buffer.from(
    JSON.stringify({
      tokens: { access_token: "at-2", refresh_token: "rt-9", account_id: s.accountKey },
    }),
  );

  const value = await w.refresh.runOnCopy(s.accountKey, async () => ({
    value: [],
    copy: refreshed,
  }));

  expect(value).toEqual([]);
  const now = await w.drive.read(accountFile(s.accountKey));
  expect(JSON.parse(now?.body.toString("utf8") ?? "{}").tokens.refresh_token).toBe("rt-9");
  expect(w.logs).toContain("chatgpt.written_back");
});

/**
 * A Google sign-in credential (spec §8) and `agents` Antigravity agents on it, with its token file on the drive. Or
 * added it unless `createdBy` says otherwise (null: its adder is gone).
 */
async function googleWith(agents: number, createdBy: string | null = or.id) {
  const accountKey = randomUUID().replaceAll("-", "").slice(0, 16);
  const name = `google-${accountKey}`;
  const id = randomUUID();
  await h.db.insert(schema.credentials).values({
    id,
    name,
    harness: "antigravity",
    kind: "google",
    valueEnc: null,
    accountKey,
    createdBy,
  });
  await appDrive.write(agyAccountTokenFile(accountKey), Buffer.from("FAKE-agy-token"));
  const addAgent = () =>
    h.seedAgent({
      handle: `agy${++n}`,
      harness: "antigravity",
      credentialKind: "api_key",
      yaml: { credential: name },
    });
  for (let i = 0; i < agents; i++) await addAgent();
  const etag = async () => (await appDrive.stat(agyAccountTokenFile(accountKey)))?.etag;
  return { accountKey, name, id, addAgent, etag };
}

test("raise(google) marks only google rows of that key", async () => {
  const g = await googleWith(1);
  // A ChatGPT sign-in that happens to carry the same account key.
  const other = randomUUID();
  await h.db.insert(schema.credentials).values({
    id: other,
    name: `chatgpt-same-${g.accountKey}`,
    harness: "codex",
    kind: "chatgpt",
    valueEnc: null,
    accountKey: g.accountKey,
  });

  await h.app.signInLost.raise("google", g.accountKey, { etag: await g.etag() });

  const row = await credentialOf(g.id);
  expect(row?.rejectedAt).not.toBeNull();
  expect(row?.lastError).toBe(GOOGLE_SIGN_IN_LOST);
  const untouched = await credentialOf(other);
  expect(untouched?.rejectedAt).toBeNull();
  expect(untouched?.lastError).toBeNull();
  expect(await h.app.signInLost.stateOf("google", g.accountKey)).toEqual({ marked: true });
  expect(await h.app.signInLost.stateOf("chatgpt", g.accountKey)).toEqual({ marked: false });
  // A start that read an older token file than the one there now marks nothing.
  const g2 = await googleWith(1);
  await h.app.signInLost.raise("google", g2.accountKey, { etag: '"older"' });
  expect((await credentialOf(g2.id))?.rejectedAt).toBeNull();
  expect(await itemsAbout(g2.name)).toEqual([]);
});

test("the google notice uses the CPO copy and id google_sign_in_lost", async () => {
  const g = await googleWith(1);
  const [session] = await h.db
    .select({ id: schema.sessions.id })
    .from(schema.sessions)
    .where(eq(schema.sessions.userId, or.id))
    .orderBy(desc(schema.sessions.createdAt))
    .limit(1);
  if (!session) throw new Error("no session");
  await h.app.push.baseline(or.id);
  await h.db.insert(schema.pushSubscriptions).values({
    id: `sub-${g.accountKey}`,
    userId: or.id,
    sessionId: session.id,
    endpoint: `https://push.example.test/${g.accountKey}`,
    p256dh: "p256dh-key",
    auth: "auth-key",
  });
  sender.sent.length = 0;

  await h.app.signInLost.raise("google", g.accountKey, { etag: await g.etag() });
  await h.app.push.idle();

  const [first] = await itemsAbout(g.name);
  expect(first).toMatchObject({
    kind: "credential",
    notice: "google_sign_in_lost",
    preview: "1 agent can't run Antigravity until you sign in again.",
    link: { kind: "credential", name: g.name },
    credential: { name: g.name, current: true },
  });
  expect(sender.sent).toHaveLength(1);
  expect(sender.sent[0]?.payload).toMatchObject({
    title: "Google sign-in expired",
    url: `/settings/credentials?${new URLSearchParams({ credential: g.name })}`,
  });
  const shown = `${sender.sent[0]?.payload?.title} ${sender.sent[0]?.payload?.body}`;
  expect(shown).not.toContain(g.name);
  expect(shown).not.toContain(g.accountKey);
  // A second agent losing it updates the one item.
  await g.addAgent();
  await h.app.signInLost.raise("google", g.accountKey);
  const items = await itemsAbout(g.name);
  expect(items.map((i) => i.id)).toEqual([first?.id]);
  expect(items[0]?.preview).toBe("2 agents can't run Antigravity until you sign in again.");
  expect(signInLostTitle("google", "work")).toBe("Google sign-in for work expired");
  expect(signInLostBody("google", 3)).toBe(
    "3 agents can't run Antigravity until you sign in again.",
  );
  expect(signInLostPush("google")).toBe("Google sign-in expired");
  expect(signInLostKind("google_sign_in_lost")).toBe("google");
  await h.db
    .delete(schema.pushSubscriptions)
    .where(eq(schema.pushSubscriptions.id, `sub-${g.accountKey}`));
});

test("a start refused in a google account's folder marks nothing and tells nobody", async () => {
  const start = (accountKey: string) =>
    new DrivePrepare({
      drive: appDrive,
      aclDrive: appDrive,
      library: { resolveSkill: async () => ({ ok: false, reason: "not_added" }) },
      harnesses: createHarnessRegistry([
        createAgyAdapter({ bins: { host: "agy", docker: "agy" } }),
      ]),
      generatedAcl: async () => [],
      rewriteAcl: () => {},
      onUnansweredAcl: () => {},
      hasSharedFolder: async () => false,
      listReachedShared: async () => false,
      onSignInLost: (kind, key, etag) => h.app.signInLost.raise(kind, key, { etag }),
    }).prepare({
      ownerId: "o1",
      ownerRef: "o1",
      ref: "o1",
      owner: true,
      handle: "dev",
      cwd: "/home/agent",
      driveRoot: "/home/agent/brownie",
      effective: {
        doc: { settings: {}, mcp: {} },
        config: { harness: "antigravity", skills: [] },
        capabilities: { skills: [], mcpServers: [], env: [] },
      },
      credential: { kind: "google", accountKey },
    } as unknown as PrepareInput);
  const g = await googleWith(1);
  const before = await credentialOf(g.id);
  await appDrive.removeFolder(agyAccountFolder(g.accountKey));
  await appDrive.write("/elsewhere/x/f", Buffer.from("x"));
  await appDrive.link(agyAccountFolder(g.accountKey), "/elsewhere/x");

  await expect(start(g.accountKey)).rejects.toMatchObject({ code: "outside_folder" });

  expect(await credentialOf(g.id)).toEqual(before);
  expect(await itemsAbout(g.name)).toEqual([]);

  // A file that is missing from the account's own folder is a lost sign-in.
  await appDrive.unlink(agyAccountFolder(g.accountKey));
  await expect(start(g.accountKey)).rejects.toBeInstanceOf(AccountLostError);
  expect((await credentialOf(g.id))?.lastError).toBe(GOOGLE_SIGN_IN_LOST);
  expect(await itemsAbout(g.name)).toHaveLength(1);
});

/** `userId`'s Inbox items about the credential. */
const itemsOf = async (userId: string, name: string) =>
  (await h.app.inbox.inboxPage(userId, undefined, 200, { all: true })).items.filter(
    (i) => i.link.kind === "credential" && i.link.name === name,
  );

// T-23 spec §16 M3 (CPO 7): only the person who added a Google sign-in can sign in again, so only they are told.
test("a lost google sign-in's item goes only to the person who added it, its count kept", async () => {
  const sam = await signUp(h.app, { handle: "sam-lost" });
  const g = await googleWith(2);
  await h.app.signInLost.raise("google", g.accountKey, { etag: await g.etag() });
  const [mine] = await itemsOf(or.id, g.name);
  expect(mine?.preview).toBe("2 agents can't run Antigravity until you sign in again.");
  expect(await itemsOf(sam.user.id, g.name)).toEqual([]);
  // Updating the count still reaches only the adder.
  await g.addAgent();
  await h.app.signInLost.raise("google", g.accountKey);
  expect((await itemsOf(or.id, g.name)).map((i) => i.preview)).toEqual([
    "3 agents can't run Antigravity until you sign in again.",
  ]);
  expect(await itemsOf(sam.user.id, g.name)).toEqual([]);
  // A ChatGPT sign-in's item still goes to everyone.
  const s = await signInWith(1);
  await h.app.signInLost.raise("chatgpt", s.accountKey, missing);
  expect(await itemsOf(sam.user.id, s.name)).toHaveLength(1);
  expect(await itemsOf(or.id, s.name)).toHaveLength(1);
});

test("a lost google sign-in whose adder is gone tells nobody (it still marks it lost)", async () => {
  const g = await googleWith(1, null);
  await h.app.signInLost.raise("google", g.accountKey, { etag: await g.etag() });
  expect((await credentialOf(g.id))?.lastError).toBe(GOOGLE_SIGN_IN_LOST);
  const [item] = await h.db
    .select({ id: schema.messages.id })
    .from(schema.messages)
    .where(eq(schema.messages.subjectCredentialId, g.id));
  expect(item).toBeUndefined();
});

test("chatgpt's notice id and copy are unchanged", () => {
  expect(signInLostNotice("chatgpt")).toBe("chatgpt_sign_in_lost");
  expect(signInLostKind("chatgpt_sign_in_lost")).toBe("chatgpt");
  expect(signInLostKind("reminder")).toBeUndefined();
  expect(signInLostTitle("chatgpt", "team")).toBe("ChatGPT sign-in for team expired");
  expect(signInLostBody("chatgpt", 1)).toBe("1 agent can't run Codex until you sign in again.");
  expect(signInLostBody("chatgpt", 2)).toBe("2 agents can't run Codex until you sign in again.");
  expect(signInLostPush("chatgpt")).toBe("ChatGPT sign-in expired");
});
