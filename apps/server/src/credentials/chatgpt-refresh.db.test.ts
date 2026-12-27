import { randomUUID } from "node:crypto";
import { schema } from "@brownie/db";
import { CHATGPT_SIGN_IN_LOST } from "@brownie/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import type { Effective } from "../agents/config-resolver.ts";
import { FakeDriver } from "../agents/testing/fake-driver.ts";
import { insertAgent } from "../agents/testing/rows.ts";
import type { AccountCarrier } from "../drive/account-carriers.ts";
import { type DriveClient, DriveError } from "../drive/client.ts";
import { accountFile, accountFolder, codexHomeFolder } from "../drive/layout.ts";
import { DrivePrepare, type PrepareInput } from "../drive/prepare.ts";
import { createFakeDrive } from "../drive/testing/fake-drive.ts";
import { createClaudeAdapter } from "../harnesses/claude/index.ts";
import { createCodexAdapter } from "../harnesses/codex/adapter.ts";
import { chatgptModels } from "../harnesses/codex/models.ts";
import {
  containerCodexCaller,
  containerRefreshRunner,
  type RefreshRunner,
} from "../harnesses/codex/sign-in/refresh-run.ts";
import { createHarnessRegistry } from "../harnesses/registry.ts";
import { FakeDockerClient } from "../runtime/docker/testing/fake-docker.ts";
import { createTestDb } from "../test/helpers.ts";
import { testRef } from "../test/principals.ts";
import { KeyedMutex } from "../workspace/lock.ts";
import { ChatgptRefresh } from "./chatgpt-refresh.ts";

let t: Awaited<ReturnType<typeof createTestDb>>;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t.close());

const NOW = new Date("2026-12-19T12:00:00Z");
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

/** A JWT-shaped access token expiring at `exp` (unsigned: the server only schedules by it). */
const accessToken = (exp: Date, tag = "a") =>
  `h.${Buffer.from(JSON.stringify({ exp: Math.floor(exp.getTime() / 1000), tag })).toString("base64url")}.s`;

/** An account file as Codex writes it. */
const authFile = (account: string, o: { expires: Date; lastRefresh: Date; rt?: string }) =>
  Buffer.from(
    JSON.stringify({
      OPENAI_API_KEY: null,
      tokens: {
        id_token: "id",
        access_token: accessToken(o.expires),
        refresh_token: o.rt ?? "rt-1",
        account_id: account,
      },
      last_refresh: o.lastRefresh.toISOString(),
    }),
  );

let drive: ReturnType<typeof createFakeDrive>;
let docker: FakeDockerClient;
let logs: { level: string; o: Record<string, unknown>; msg: string }[];
/** What the fake Codex in the throwaway does: `refresh` hands out new tokens, `lost` can't refresh any more. */
let codex: {
  mode: "refresh" | "lost";
  runs: number;
  live: number;
  maxLive: number;
  /** How long one run takes (a real one takes seconds). */
  delayMs: number;
  /** How long it hangs after writing the copy, before it answers. */
  hangMs?: number;
  during?: () => Promise<void>;
};
const writes: { path: string; ifMatch?: string }[] = [];
/** What was read or changed, by path, on the drive itself, and the folders its limited clients were made for. */
const direct: string[] = [];
const folders: (readonly string[])[] = [];
/** A path whose `stat` fails, as a drive error that isn't a refusal. */
let broken: string | undefined;

beforeEach(() => {
  drive = createFakeDrive();
  writes.length = 0;
  direct.length = 0;
  folders.length = 0;
  broken = undefined;
  logs = [];
  codex = { mode: "refresh", runs: 0, live: 0, maxLive: 0, delayMs: 0 };
  docker = new FakeDockerClient();
  // Fake Codex at the throwaway: stdin's first line is the copy, its stdout what the refresh script prints.
  docker.helperRun = async (_opts, stdin) => {
    codex.runs += 1;
    codex.live += 1;
    codex.maxLive = Math.max(codex.maxLive, codex.live);
    try {
      if (codex.delayMs) await new Promise((r) => setTimeout(r, codex.delayMs));
      await codex.during?.();
      const copy = JSON.parse((stdin ?? "").split("\n")[0] ?? "{}");
      if (codex.mode === "lost") {
        const answer = {
          id: 2,
          result: { authMethod: "chatgpt", authToken: null, requiresOpenaiAuth: true },
        };
        return {
          code: 0,
          stdout: `${JSON.stringify(answer)}\n`,
          files: { "/run/throwaway/auth.json": `${JSON.stringify(copy)}\n` },
        };
      }
      const next = {
        ...copy,
        tokens: {
          ...copy.tokens,
          access_token: accessToken(new Date(NOW.getTime() + 60 * MIN), `n${codex.runs}`),
          refresh_token: `rt-${codex.runs + 1}`,
        },
        last_refresh: NOW.toISOString(),
      };
      const answer = {
        id: 2,
        result: { authMethod: "chatgpt", authToken: "at-new", requiresOpenaiAuth: true },
      };
      return {
        code: 0,
        stdout: `${JSON.stringify(answer)}\n`,
        files: { "/run/throwaway/auth.json": `${JSON.stringify(next)}\n` },
        ...(codex.hangMs ? { delayMs: codex.hangMs } : {}),
      };
    } finally {
      codex.live -= 1;
    }
  };
});

/** The drive, its limited clients' writes recorded with their `If-Match`, and what is done on the drive itself. */
const recorded = (): DriveClient => ({
  ...drive,
  stat: async (p) => {
    if (p === broken) throw new DriveError(502, "drive_error", "The drive answered 502.");
    return drive.stat(p);
  },
  read: async (p) => {
    direct.push(p);
    return drive.read(p);
  },
  write: async (p, body, o) => {
    direct.push(p);
    return drive.write(p, body, o);
  },
  link: async (p, target) => {
    direct.push(p);
    return drive.link(p, target);
  },
  unlink: async (p) => {
    direct.push(p);
    return drive.unlink(p);
  },
  remove: async (p) => {
    direct.push(p);
    return drive.remove(p);
  },
  within: (f) => {
    folders.push(f);
    const limited = drive.within(f);
    return {
      ...limited,
      write: async (p, body, o) => {
        writes.push({ path: p, ...(o?.ifMatch ? { ifMatch: o.ifMatch } : {}) });
        return limited.write(p, body, o);
      },
    };
  },
});

const log = (level: string) => (o: object, msg: string) =>
  void logs.push({ level, o: o as Record<string, unknown>, msg });

function refresher(
  carriers: AccountCarrier[] = [],
  o: { timeoutMs?: number; runner?: () => RefreshRunner } = {},
) {
  return new ChatgptRefresh({
    db: t.db,
    drive: recorded(),
    carriers: async () => carriers,
    runner:
      o.runner ??
      (() =>
        containerRefreshRunner({
          docker,
          image: "brownie-base:test",
          serverId: async () => "server-1",
          bin: "/usr/local/bin/codex",
          ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}),
        })),
    lock: new KeyedMutex(),
    now: () => NOW,
    log: { info: log("info"), warn: log("warn"), error: log("error") },
  });
}

const account = () => `acct-${randomUUID().slice(0, 8)}`;
const tokensOf = async (a: string) =>
  JSON.parse((await drive.read(accountFile(a)))?.body.toString("utf8") ?? "{}").tokens;

test("an account is refreshed by the server an hour before its access token expires", async () => {
  const due = account();
  const notYet = account();
  const recent = new Date(NOW.getTime() - DAY);
  await drive.write(
    accountFile(due),
    authFile(due, { expires: new Date(NOW.getTime() + 59 * MIN), lastRefresh: recent }),
  );
  await drive.write(
    accountFile(notYet),
    authFile(notYet, { expires: new Date(NOW.getTime() + 61 * MIN), lastRefresh: recent }),
  );

  expect(await refresher().refresh(notYet)).toBe("fresh");
  expect(codex.runs).toBe(0);
  expect(await refresher().refresh(due)).toBe("written");
  expect(codex.runs).toBe(1);
  expect((await tokensOf(due)).refresh_token).toBe("rt-2");
  expect((await tokensOf(notYet)).refresh_token).toBe("rt-1");
});

test("an account is refreshed by the server seven days after its last refresh", async () => {
  const due = account();
  const notYet = account();
  const later = new Date(NOW.getTime() + 5 * DAY);
  await drive.write(
    accountFile(due),
    authFile(due, { expires: later, lastRefresh: new Date(NOW.getTime() - 7 * DAY - MIN) }),
  );
  await drive.write(
    accountFile(notYet),
    authFile(notYet, { expires: later, lastRefresh: new Date(NOW.getTime() - 6 * DAY) }),
  );

  expect(await refresher().refresh(notYet)).toBe("fresh");
  expect(await refresher().refresh(due)).toBe("written");
  expect(codex.runs).toBe(1);
  expect((await tokensOf(due)).refresh_token).toBe("rt-2");
});

test("the refreshed file is written in place with If-Match, so the agents' links stay", async () => {
  const a = account();
  await drive.write(accountFile(a), authFile(a, { expires: NOW, lastRefresh: NOW }));
  const before = await drive.stat(accountFile(a));
  for (const ref of ["ag1", "ag2"])
    await drive.link(`${codexHomeFolder(ref)}/auth.json`, accountFile(a));

  expect(await refresher().refresh(a)).toBe("written");
  expect(writes).toEqual([{ path: accountFile(a), ifMatch: before?.etag }]);
  // Read and written with a token for the account's folder.
  expect(folders).toEqual([[accountFolder(a)], [accountFolder(a)]]);
  expect(direct).toEqual([]);
  for (const ref of ["ag1", "ag2"])
    expect(await drive.stat(`${codexHomeFolder(ref)}/auth.json`)).toMatchObject({
      kind: "link",
      linkTarget: accountFile(a),
    });
  expect((await tokensOf(a)).refresh_token).toBe("rt-2");
  // Nothing about the tokens is logged.
  expect(JSON.stringify(logs)).not.toMatch(/rt-\d|at-new/);
});

test("a throwaway that times out still hands back a refreshed auth.json", async () => {
  const a = account();
  await drive.write(accountFile(a), authFile(a, { expires: NOW, lastRefresh: NOW }));
  const before = await drive.stat(accountFile(a));
  // Codex refreshed the copy at once, then hung past the throwaway's limit with no answer.
  codex.hangMs = 60_000;
  expect(await refresher([], { timeoutMs: 100 }).refresh(a)).toBe("written");
  expect(codex.runs).toBe(1);
  expect((await tokensOf(a)).refresh_token).toBe("rt-2");
  expect(writes).toEqual([{ path: accountFile(a), ifMatch: before?.etag }]);
  expect(logs).toContainEqual(
    expect.objectContaining({ msg: "chatgpt.refresh_retry", o: { account: a, reason: "timeout" } }),
  );
  // The copy was read out of the running container, then the container was removed.
  expect(docker.ops().slice(-2)).toEqual(["execRun", "remove"]);
  expect(docker.containers.size).toBe(0);
});

test("two refreshes of one account run one at a time", async () => {
  const a = account();
  await drive.write(accountFile(a), authFile(a, { expires: NOW, lastRefresh: NOW }));
  // Two servers (or a sweep and a model list): each its own refresher, sharing only Postgres and the drive. Each
  // Codex run takes a moment, so without the lock they would overlap.
  codex.delayMs = 50;
  const outcomes = await Promise.all([refresher().refresh(a), refresher().refresh(a)]);
  expect(codex.maxLive).toBe(1);
  // The second read the file the first wrote, under the lock, and found it fresh: one refresh token spent.
  expect(codex.runs).toBe(1);
  expect(outcomes.sort()).toEqual(["fresh", "written"]);
});

test("a write-back that lost the race keeps the newer file", async () => {
  const a = account();
  await drive.write(accountFile(a), authFile(a, { expires: NOW, lastRefresh: NOW }));
  const newer = authFile(a, {
    expires: new Date(NOW.getTime() + 60 * MIN),
    lastRefresh: NOW,
    rt: "rt-agent",
  });
  // An agent's own refresh lands while the server's Codex runs.
  codex.during = async () => {
    await drive.write(accountFile(a), newer);
  };
  expect(await refresher().refresh(a)).toBe("raced");
  expect((await drive.read(accountFile(a)))?.body).toEqual(newer);
  expect(codex.runs).toBe(1);
});

test("a missing auth.json link is re-created at start and by the sweep, and logged", async () => {
  const a = account();
  await drive.write(
    accountFile(a),
    authFile(a, { expires: new Date(NOW.getTime() + DAY), lastRefresh: NOW }),
  );
  const prepare = new DrivePrepare({
    drive,
    aclDrive: drive,
    library: { resolveSkill: async () => ({ ok: false, reason: "not_added" }) },
    harnesses: createHarnessRegistry([
      createClaudeAdapter({
        bins: { host: "c", docker: "c" },
        driver: new FakeDriver(),
        verifyDriver: new FakeDriver(),
      }),
      createCodexAdapter({ bins: { host: "codex", docker: "codex" } }),
    ]),
    generatedAcl: async () => [],
    rewriteAcl: () => {},
    onUnansweredAcl: () => {},
    hasSharedFolder: async () => false,
    listReachedShared: async () => false,
    log: { info: log("info"), warn: log("warn") },
  });
  const link = `${codexHomeFolder("dev")}/auth.json`;
  const start = () => prepare.prepare(codexStart("dev", a));

  // The first start links it: nothing was lost, nothing is logged.
  await start();
  expect(await drive.stat(link)).toMatchObject({ kind: "link", linkTarget: accountFile(a) });
  expect(logs.filter((l) => l.msg === "chatgpt.link_restored")).toEqual([]);

  // An agent's own refresh renamed a file over the account file: the drive deleted the link.
  await drive.unlink(link);
  await start();
  expect(await drive.stat(link)).toMatchObject({ kind: "link", linkTarget: accountFile(a) });
  expect(logs.filter((l) => l.msg === "chatgpt.link_restored").map((l) => l.o)).toEqual([
    { agent: "dev", account: a },
  ]);

  // Between starts, the sweep puts it back for a running agent.
  await drive.unlink(link);
  logs.length = 0;
  await refresher([
    {
      accountKey: a,
      credential: "ChatGPT",
      agents: [{ id: randomUUID(), ref: "dev", handle: "dev" }],
    },
  ]).run();
  expect(await drive.stat(link)).toMatchObject({ kind: "link", linkTarget: accountFile(a) });
  expect(logs.filter((l) => l.msg === "chatgpt.link_restored").map((l) => l.o)).toEqual([
    { agent: "dev", account: a },
  ]);
  // A fresh account isn't run through Codex.
  expect(codex.runs).toBe(0);
});

test("the sweep puts a link back with the token for that agent's folder", async () => {
  const a = account();
  await drive.write(
    accountFile(a),
    authFile(a, { expires: new Date(NOW.getTime() + DAY), lastRefresh: NOW }),
  );
  const agents = ["ag1", "ag2", "ag3"].map((ref) => ({ id: randomUUID(), ref, handle: ref }));
  for (const { ref } of agents)
    await drive.write(`${codexHomeFolder(ref)}/config.toml`, Buffer.from(""));
  // Anything else in the link's place goes.
  await drive.write(`${codexHomeFolder("ag1")}/auth.json`, Buffer.from("own"));
  // One agent's folder that is refused leaves the others' links to be put back.
  await drive.write("/elsewhere/x/config.toml", Buffer.from(""));
  await drive.link(codexHomeFolder("ag2"), "/elsewhere/x");

  await refresher([{ accountKey: a, credential: "ChatGPT", agents }]).run();

  for (const ref of ["ag1", "ag3"])
    expect(await drive.stat(`${codexHomeFolder(ref)}/auth.json`)).toMatchObject({
      kind: "link",
      linkTarget: accountFile(a),
    });
  expect(await drive.stat(`${codexHomeFolder("ag2")}/auth.json`)).toBeUndefined();
  expect(folders).toEqual([[accountFolder(a)], ["/agents/ag1"], ["/agents/ag2"], ["/agents/ag3"]]);
  expect(direct).toEqual([]);
  expect(logs.filter((l) => l.msg === "chatgpt.link_refused").map((l) => l.o)).toEqual([
    { agent: "ag2", account: a },
  ]);
});

/** An agent row with one session, and the Codex homes of both. */
async function agentWithSession() {
  const [id, sessionId] = [randomUUID(), randomUUID()];
  await insertAgent(t.sql, { id, handle: `ag-${id.slice(0, 8)}` });
  await insertAgent(t.sql, {
    id: sessionId,
    handle: `se-${sessionId.slice(0, 8)}`,
    reportsTo: id,
    kind: "session",
  });
  const ref = testRef(id);
  return {
    carrier: { id, ref, handle: `ag-${id.slice(0, 8)}` },
    homes: [codexHomeFolder(ref), codexHomeFolder(ref, testRef(sessionId))],
  };
}

/** Gives each home its `config.toml` and an `auth.json` link to a file that isn't the account's. */
async function linkElsewhere(homes: string[]) {
  await drive.write("/elsewhere/x/auth.json", Buffer.from("elsewhere"));
  for (const home of homes) {
    await drive.write(`${home}/config.toml`, Buffer.from(""));
    await drive.link(`${home}/auth.json`, "/elsewhere/x/auth.json");
  }
}

const linkOf = async (home: string) => (await drive.stat(`${home}/auth.json`))?.linkTarget;

const freshFile = (a: string) =>
  drive.write(
    accountFile(a),
    authFile(a, { expires: new Date(NOW.getTime() + DAY), lastRefresh: NOW }),
  );

test.each(["is there", "is missing"])(
  "a link that doesn't lead to the account's own file is removed from a main and a session's Codex home, when that file %s",
  async (file) => {
    const a = account();
    if (file === "is there") await freshFile(a);
    const { carrier, homes } = await agentWithSession();
    await linkElsewhere(homes);

    await refresher([{ accountKey: a, credential: "ChatGPT", agents: [carrier] }]).run();

    for (const home of homes)
      expect(await linkOf(home)).toBe(file === "is there" ? accountFile(a) : undefined);
    expect((await drive.read("/elsewhere/x/auth.json"))?.body.toString()).toBe("elsewhere");
  },
);

test("a link to the account's own file is kept", async () => {
  const a = account();
  await freshFile(a);
  // No `config.toml`, so nothing would put it back if it were removed.
  await drive.link(`${codexHomeFolder("ag1")}/auth.json`, accountFile(a));

  await refresher([
    {
      accountKey: a,
      credential: "ChatGPT",
      agents: [{ id: randomUUID(), ref: "ag1", handle: "ag1" }],
    },
  ]).run();

  expect(await linkOf(codexHomeFolder("ag1"))).toBe(accountFile(a));
});

test("a refused account file still has a link that leads elsewhere removed", async () => {
  const s = await signedIn();
  await leadElsewhere(s.a);
  const home = codexHomeFolder("ag1");
  await linkElsewhere([home]);

  await refresher([
    { accountKey: s.a, credential: "A", agents: [{ id: randomUUID(), ref: "ag1", handle: "ag1" }] },
  ]).run();

  expect(await linkOf(home)).toBeUndefined();
  // No new link was tried: the drive would have refused it.
  expect(logs.filter((l) => l.msg === "chatgpt.link_refused")).toEqual([]);
});

test("a refresh that fails doesn't skip the account's links", async () => {
  const s = await signedIn();
  const home = codexHomeFolder("ag1");
  await linkElsewhere([home]);

  await refresher(
    [
      {
        accountKey: s.a,
        credential: "A",
        agents: [{ id: randomUUID(), ref: "ag1", handle: "ag1" }],
      },
    ],
    {
      runner: () => {
        throw new Error("no runner");
      },
    },
  ).run();

  expect(await linkOf(home)).toBe(accountFile(s.a));
});

test("one agent's link that fails doesn't stop the others'", async () => {
  const a = account();
  await freshFile(a);
  const agents = ["ag1", "ag2"].map((ref) => ({ id: randomUUID(), ref, handle: ref }));
  await linkElsewhere(agents.map((g) => codexHomeFolder(g.ref)));
  broken = `${codexHomeFolder("ag1")}/auth.json`;

  await refresher([{ accountKey: a, credential: "ChatGPT", agents }]).run();

  expect(await linkOf(codexHomeFolder("ag2"))).toBe(accountFile(a));
});

test("a permanent refresh failure marks the account lost and shows nothing else", async () => {
  const a = account();
  const name = `chat-${a}`;
  await t.db.insert(schema.credentials).values({
    id: randomUUID(),
    name,
    harness: "codex",
    kind: "chatgpt",
    valueEnc: null,
    accountKey: a,
  });
  const file = authFile(a, { expires: NOW, lastRefresh: NOW });
  await drive.write(accountFile(a), file);
  const count = async () =>
    (
      await t.sql`select (select count(*) from inbox_items)::int as inbox, (select count(*) from session_events)::int as events`
    )[0];
  const before = await count();
  codex.mode = "lost";
  const carriers: AccountCarrier[] = [{ accountKey: a, credential: name, agents: [] }];

  await refresher(carriers).run();
  const [row] = await t.db
    .select()
    .from(schema.credentials)
    .where(eq(schema.credentials.name, name));
  expect(row?.rejectedAt).toEqual(NOW);
  expect(row?.lastError).toBe(CHATGPT_SIGN_IN_LOST);
  expect(logs.filter((l) => l.msg === "chatgpt.refresh_failed").map((l) => l.o)).toEqual([
    { account: a },
  ]);
  // The file is left as it was, and nobody is told anything here: no Inbox item, no notice, no timeline row.
  expect((await drive.read(accountFile(a)))?.body).toEqual(file);
  expect(await count()).toEqual(before);
  // A lost sign-in isn't run through Codex again on every sweep.
  await refresher(carriers).run();
  expect(codex.runs).toBe(1);
});

/** An account with its credential row and a file that is due. */
async function signedIn() {
  const a = account();
  const id = randomUUID();
  await t.db.insert(schema.credentials).values({
    id,
    name: `chat-${a}`,
    harness: "codex",
    kind: "chatgpt",
    valueEnc: null,
    accountKey: a,
  });
  const file = authFile(a, { expires: NOW, lastRefresh: NOW });
  await drive.write(accountFile(a), file);
  const row = async () =>
    (await t.db.select().from(schema.credentials).where(eq(schema.credentials.id, id)))[0];
  return { a, file, row, before: await row() };
}
/** Makes the account's folder lead elsewhere. */
const leadElsewhere = async (a: string) => {
  await drive.write("/elsewhere/x/f", Buffer.from("x"));
  await drive.link(accountFolder(a), "/elsewhere/x");
};
const REFUSED = (a: string) => ({
  level: "warn",
  o: { err: expect.any(DriveError), account: a },
  msg: "chatgpt.account_refused",
});

test("a refused account file leaves the sign-in as it was, and the sweep goes on to the others", async () => {
  const [refused, other] = [await signedIn(), await signedIn()];
  const etag = (await drive.stat(accountFile(refused.a)))?.etag;
  await leadElsewhere(refused.a);
  await drive.write(`${codexHomeFolder("ag1")}/config.toml`, Buffer.from(""));
  await drive.write(`${codexHomeFolder("ag1")}/auth.json`, Buffer.from("own"));
  const agents = [{ id: randomUUID(), ref: "ag1", handle: "ag1" }];

  await refresher([
    { accountKey: refused.a, credential: "A", agents },
    { accountKey: other.a, credential: "B", agents: [] },
  ]).run();

  expect(await refused.row()).toEqual(refused.before);
  expect(drive.files().get(accountFile(refused.a))).toEqual(refused.file);
  expect(drive.files().has("/elsewhere/x/auth.json")).toBe(false);
  expect((await drive.read(`${codexHomeFolder("ag1")}/auth.json`))?.body.toString()).toBe("own");
  expect(logs.filter((l) => l.level !== "info")).toEqual([REFUSED(refused.a)]);
  expect((await tokensOf(other.a)).refresh_token).toBe("rt-2");
  expect(codex.runs).toBe(1);

  // Also when an agent's report asks for it, and a model list.
  const o = { force: true, ...(etag ? { startEtag: etag } : {}) };
  expect(await refresher().refresh(refused.a, o)).toBe("refused");
  expect(await listModels(refused.a)).toEqual([]);
  expect(await refused.row()).toEqual(refused.before);
  expect(codex.runs).toBe(1);

  // The next sweep tries again.
  await drive.unlink(accountFolder(refused.a));
  await refresher([{ accountKey: refused.a, credential: "A", agents: [] }]).run();
  expect((await tokensOf(refused.a)).refresh_token).toBe("rt-3");
});

test("a refused account file that has nothing at its path isn't a missing one", async () => {
  const s = await signedIn();
  await drive.remove(accountFile(s.a));
  await leadElsewhere(s.a);
  expect(await refresher().refresh(s.a)).toBe("refused");
  expect(await s.row()).toEqual(s.before);
});

test.each(["answers", "times out"])(
  "a refused write-back leaves the sign-in as it was, when Codex %s",
  async (how) => {
    const s = await signedIn();
    codex.during = () => leadElsewhere(s.a);
    if (how === "times out") codex.hangMs = 60_000;

    expect(await refresher([], { timeoutMs: 100 }).refresh(s.a)).toBe("refused");

    expect(codex.runs).toBe(1);
    expect(await s.row()).toEqual(s.before);
    expect(drive.files().get(accountFile(s.a))).toEqual(s.file);
    expect(drive.files().has("/elsewhere/x/auth.json")).toBe(false);
    expect(logs).toContainEqual(REFUSED(s.a));
    expect(JSON.stringify(logs)).not.toMatch(/rt-\d|at-new/);
  },
);

test("a model list whose write-back is refused still answers, and changes nothing", async () => {
  const s = await signedIn();
  modelListCodex({ refreshes: true, during: () => leadElsewhere(s.a) });
  expect((await listModels(s.a)).map((m) => m.id)).toEqual(["gpt-6-luna"]);
  expect(drive.files().get(accountFile(s.a))).toEqual(s.file);
  expect(drive.files().has("/elsewhere/x/auth.json")).toBe(false);
  expect(await s.row()).toEqual(s.before);
  expect(logs).toContainEqual(REFUSED(s.a));
});

test("a fresh sign-in written while Codex ran is never marked lost", async () => {
  const a = account();
  const name = `chat-${a}`;
  await t.db.insert(schema.credentials).values({
    id: randomUUID(),
    name,
    harness: "codex",
    kind: "chatgpt",
    valueEnc: null,
    accountKey: a,
  });
  await drive.write(accountFile(a), authFile(a, { expires: NOW, lastRefresh: NOW }));
  const fresh = authFile(a, {
    expires: new Date(NOW.getTime() + 60 * MIN),
    lastRefresh: NOW,
    rt: "rt-signed-in-again",
  });
  // The old sign-in is dead, and a person signs in again while Codex runs on the old copy.
  codex.mode = "lost";
  codex.during = async () => {
    await drive.write(accountFile(a), fresh);
  };

  expect(await refresher().refresh(a)).toBe("raced");

  const [row] = await t.db
    .select()
    .from(schema.credentials)
    .where(eq(schema.credentials.name, name));
  expect(row?.rejectedAt).toBeNull();
  expect(row?.lastError).toBeNull();
  expect((await drive.read(accountFile(a)))?.body).toEqual(fresh);
});

/** A Codex start of `ref` on a Docker runner, on the ChatGPT account `accountKey`. */
function codexStart(ref: string, accountKey: string): PrepareInput {
  return {
    ownerId: `id-${ref}`,
    ownerRef: ref,
    ref,
    owner: true,
    cwd: "/home/agent",
    driveRoot: "/home/agent/brownie",
    bwnPath: "/usr/local/bin/bwn",
    home: "/home/agent",
    handle: ref,
    self: { ref, handle: ref },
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
    credential: { kind: "chatgpt", accountKey },
  };
}

/**
 * Fake Codex at the throwaway answering `model/list`: it lists one model and, with `refreshes`, refreshes the copy on
 * the way, as Codex does when the access token is near its end.
 */
const modelListCodex = (o: { refreshes: boolean; during?: () => Promise<void> }) => {
  const seen: string[] = [];
  docker.helperRun = async (_opts, stdin) => {
    codex.runs += 1;
    const lines = (stdin ?? "").split("\n");
    seen.push(JSON.parse(lines[3] ?? "{}").method);
    await o.during?.();
    const copy = JSON.parse(lines[0] ?? "{}");
    const out = o.refreshes
      ? {
          ...copy,
          tokens: {
            ...copy.tokens,
            access_token: accessToken(new Date(NOW.getTime() + 60 * MIN), "listed"),
            refresh_token: "rt-listed",
          },
        }
      : copy;
    const answer = {
      id: 2,
      result: { data: [{ id: "gpt-6-luna", displayName: "GPT-6 Luna", isDefault: true }] },
    };
    return {
      code: 0,
      stdout: `${JSON.stringify(answer)}\n`,
      files: { "/run/throwaway/auth.json": `${JSON.stringify(out)}\n` },
    };
  };
  return seen;
};

const listModels = (a: string) =>
  chatgptModels(
    {
      refresh: refresher(),
      caller: () =>
        containerCodexCaller({
          docker,
          image: "brownie-base:test",
          serverId: async () => "server-1",
          bin: "/usr/local/bin/codex",
        }),
    },
    a,
  );

test("a model list that refreshed the ChatGPT file writes it back with If-Match", async () => {
  const a = account();
  await drive.write(accountFile(a), authFile(a, { expires: NOW, lastRefresh: NOW }));
  const before = await drive.stat(accountFile(a));
  await drive.link(`${codexHomeFolder("ag1")}/auth.json`, accountFile(a));
  const seen = modelListCodex({ refreshes: true });

  expect((await listModels(a)).map((m) => m.id)).toEqual(["gpt-6-luna"]);
  expect(seen).toEqual(["model/list"]);
  expect(writes).toEqual([{ path: accountFile(a), ifMatch: before?.etag }]);
  expect((await tokensOf(a)).refresh_token).toBe("rt-listed");
  // In place: the agent's link stays.
  expect(await drive.stat(`${codexHomeFolder("ag1")}/auth.json`)).toMatchObject({
    kind: "link",
    linkTarget: accountFile(a),
  });
  expect(JSON.stringify(logs)).not.toMatch(/rt-/);
});

test("a model list that changed nothing writes nothing", async () => {
  const a = account();
  await drive.write(accountFile(a), authFile(a, { expires: NOW, lastRefresh: NOW }));
  modelListCodex({ refreshes: false });
  expect((await listModels(a)).map((m) => m.id)).toEqual(["gpt-6-luna"]);
  expect(writes).toEqual([]);
});

test("a write-back that lost the race leaves the newer file", async () => {
  const a = account();
  await drive.write(accountFile(a), authFile(a, { expires: NOW, lastRefresh: NOW }));
  const newer = authFile(a, {
    expires: new Date(NOW.getTime() + 60 * MIN),
    lastRefresh: NOW,
    rt: "rt-sign-in",
  });
  // A fresh sign-in lands while the model list runs.
  modelListCodex({
    refreshes: true,
    during: async () => {
      await drive.write(accountFile(a), newer);
    },
  });
  expect((await listModels(a)).map((m) => m.id)).toEqual(["gpt-6-luna"]);
  expect((await drive.read(accountFile(a)))?.body).toEqual(newer);
  // One write, refused (412): no retry, no overwrite.
  expect(writes.filter((w) => w.ifMatch)).toHaveLength(1);
  expect(logs.filter((l) => l.msg === "chatgpt.refresh_raced").map((l) => l.o)).toEqual([
    { account: a },
  ]);
});

test("a model list and a refresh of one account run one at a time", async () => {
  const a = account();
  await drive.write(accountFile(a), authFile(a, { expires: NOW, lastRefresh: NOW }));
  let live = 0;
  let maxLive = 0;
  const seen = modelListCodex({
    refreshes: false,
    during: async () => {
      live += 1;
      maxLive = Math.max(maxLive, live);
      await new Promise((r) => setTimeout(r, 50));
      live -= 1;
    },
  });
  const refresh = refresher();
  await Promise.all([listModels(a), listModels(a), refresh.refresh(a)]);
  expect(maxLive).toBe(1);
  expect(seen).toContain("model/list");
});
