import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import WebSocket from "ws";
import { testRef } from "../test/principals.ts";
import { type DriveClient, httpDriveClient } from "./client.ts";
import { driveIssuer } from "./issuer.ts";
import { agentFolder, EVERYONE, guardOf, projectFolder, SHARED } from "./layout.ts";
import { DriveTokens, subjectOf } from "./tokens.ts";

/**
 * What Brownie relies on in mindmount, which mindmount doesn't document: a folder that holds a closed folder (one with
 * an empty list) stays where it is for everyone who can't open that one, and they don't see it. These tests fail when that closed folder isn't closed, or when mindmount changes any of this. Run as
 * `client.int.test.ts`: BROWNIE_DRIVE_TESTS=1 BROWNIE_DRIVE_URL=http://127.0.0.1:<port> BROWNIE_SECRET_KEY=<test secret>.
 *
 * Every refusal is checked with the drive's own reason, and has a control: the same request on an open folder (or a
 * file in it, for a route that only takes files) goes through.
 */
const url = process.env.BROWNIE_DRIVE_URL ?? "";
const secret = process.env.BROWNIE_SECRET_KEY;
const enabled = process.env.BROWNIE_DRIVE_TESTS === "1" && !!url && !!secret;

type Json = Record<string, unknown>;
type Call = {
  method: string;
  path: string;
  json?: unknown;
  body?: string | FormData;
  headers?: Record<string, string>;
};
type Answer = { status: number; said: string; body: Json; etag: string };
type Who = () => string | Promise<string>;

async function send(who: Who, c: Call): Promise<Answer> {
  const type: Record<string, string> =
    c.json !== undefined
      ? { "content-type": "application/json" }
      : typeof c.body === "string"
        ? { "content-type": "application/octet-stream" }
        : {};
  const res = await fetch(`${url}${c.path}`, {
    method: c.method,
    headers: { authorization: `Bearer ${await who()}`, ...type, ...c.headers },
    body: c.json !== undefined ? JSON.stringify(c.json) : c.body,
  });
  const text = await res.text();
  let body: Json = {};
  try {
    body = JSON.parse(text);
  } catch {
    // Not one JSON value: a file, an empty answer or lines.
  }
  // A batch answers 200, and each item says how it went.
  const item = c.path === "/v1/batch" && (body.items as { status: number; error?: Json }[])?.[0];
  const status = item ? item.status : res.status;
  const error = item ? item.error : body;
  return {
    status,
    said: status < 300 ? `${status} ${text}` : `${status} ${error?.code}: ${error?.message}`,
    body,
    etag: res.headers.get("etag") ?? "",
  };
}

const q = (p: string) => `path=${encodeURIComponent(p)}`;
const post = (path: string, json: unknown): Call => ({ method: "POST", path, json });
const move = (from: string, to: string, more: Json = {}) => post("/v1/move", { from, to, ...more });
const deleteFolder = (path: string) => post("/v1/delete-folder", { path });
const batch = (item: Json): Call => {
  const body = new FormData();
  body.append("items", JSON.stringify({ items: [item] }));
  if (item.body) body.append("b", new Blob(["x"], { type: "application/octet-stream" }));
  return { method: "POST", path: "/v1/batch", body };
};
/** A librsync delta that makes any file `hi`. */
const DELTA = "rs\x02\x36\x02hi\x00";

const CLOSED_INSIDE = /^403 forbidden: part of the subtree is not writable$/;
const UNSEEN = /^404 not_found: /;
const A_FOLDER = /^409 is_a_directory: /;
const TAKEN = /^409 already_exists: /;
const NOT_FOR_AGENTS = /^403 forbidden: token lacks fs:(admin|versions)$/;

/** The folders one request may name besides the one it is about. */
type Around = { own: string; other: string; everyone: string; free: string; at: string };
type Route = {
  name: string;
  /** The request about folder `p`. */
  about: (p: string, a: Around) => Call;
  /** What the drive says about a shared folder that holds the guard. */
  refused: RegExp;
  /** The request of the control, where it isn't the same one about the open folder: `p` holds `keep.md`. */
  control?: (p: string, a: Around, etag: string) => Call;
  /** Who sends the control: the admin, for what no agent may do at all. */
  by?: "admin";
  /** The control needs something else at its place first, made by the admin. */
  first?: (p: string, a: Around) => Call[];
};

/** Every route of the drive's API that can change something, about a folder. */
const ROUTES: Route[] = [
  {
    name: "POST /v1/move into the agent's own folder",
    about: (p, a) => move(p, `${a.own}/taken`),
    refused: CLOSED_INSIDE,
  },
  {
    name: "POST /v1/move into another project",
    about: (p, a) => move(p, `${a.other}/taken`),
    refused: CLOSED_INSIDE,
  },
  {
    name: "POST /v1/move into Everyone",
    about: (p, a) => move(p, `${a.everyone}/taken`),
    refused: CLOSED_INSIDE,
  },
  {
    name: "POST /v1/move to another name",
    about: (p, a) => move(p, a.free),
    refused: UNSEEN,
    by: "admin",
  },
  {
    name: "POST /v1/move over a file",
    about: (p, a) => move(p, `${a.own}/spare.md`, { overwrite: true }),
    refused: TAKEN,
    control: (p, a) => move(`${p}/keep.md`, `${a.own}/spare.md`, { overwrite: true }),
  },
  {
    name: "POST /v1/move of a file to its place",
    about: (p, a) => move(`${a.own}/spare.md`, p),
    refused: TAKEN,
    control: (p, a) => move(`${a.own}/spare.md`, `${p}/free.md`),
  },
  {
    name: "POST /v1/move of a file over it",
    about: (p, a) => move(`${a.own}/spare.md`, p, { overwrite: true }),
    refused: TAKEN,
    control: (p, a) => move(`${a.own}/spare.md`, `${p}/keep.md`, { overwrite: true }),
  },
  {
    name: "POST /v1/move of a folder to its place",
    about: (p, a) => move(`${a.own}/spare`, p),
    refused: TAKEN,
    control: (p, a) => move(`${a.own}/spare`, `${p}/free`),
  },
  {
    name: "POST /v1/move of a folder over it",
    about: (p, a) => move(`${a.own}/spare`, p, { overwrite: true }),
    refused: TAKEN,
    control: (p, a) => move(`${a.own}/spare`, `${p}/free`, { overwrite: true }),
  },
  { name: "POST /v1/delete-folder", about: deleteFolder, refused: CLOSED_INSIDE },
  {
    name: "PUT /v1/files/{path}",
    about: (p) => ({ method: "PUT", path: `/v1/files${p}`, body: "x" }),
    refused: A_FOLDER,
    control: (p) => ({ method: "PUT", path: `/v1/files${p}/keep.md`, body: "x" }),
  },
  {
    name: "PUT /v1/files/{path} as a copy to its place",
    about: (p, a) => ({
      method: "PUT",
      path: `/v1/files${p}`,
      headers: { "x-mindmount-copy-source": `${a.own}/spare.md` },
    }),
    refused: A_FOLDER,
    control: (p, a) => ({
      method: "PUT",
      path: `/v1/files${p}/keep.md`,
      headers: { "x-mindmount-copy-source": `${a.own}/spare.md` },
    }),
  },
  {
    name: "PATCH /v1/files/{path}",
    about: (p) => ({
      method: "PATCH",
      path: `/v1/files${p}`,
      body: DELTA,
      headers: { "if-match": `"${randomUUID()}:1"` },
    }),
    refused: A_FOLDER,
    control: (p, _a, etag) => ({
      method: "PATCH",
      path: `/v1/files${p}/keep.md`,
      body: DELTA,
      headers: { "if-match": etag },
    }),
  },
  {
    name: "DELETE /v1/files/{path}",
    about: (p) => ({ method: "DELETE", path: `/v1/files${p}` }),
    refused: A_FOLDER,
    control: (p) => ({ method: "DELETE", path: `/v1/files${p}/keep.md` }),
  },
  {
    name: "POST /v1/batch, a put",
    about: (p) => batch({ op: "put", path: p, body: "b" }),
    refused: A_FOLDER,
    control: (p) => batch({ op: "put", path: `${p}/keep.md`, body: "b" }),
  },
  {
    name: "POST /v1/batch, a delete",
    about: (p) => batch({ op: "delete", path: p }),
    refused: A_FOLDER,
    control: (p) => batch({ op: "delete", path: `${p}/keep.md` }),
  },
  {
    name: "POST /v1/edit",
    about: (p) => post("/v1/edit", { path: p, old: "keep", new: "kept" }),
    refused: A_FOLDER,
    control: (p) => post("/v1/edit", { path: `${p}/keep.md`, old: "keep", new: "kept" }),
  },
  {
    name: "PATCH /v1/metadata",
    about: (p) => ({
      method: "PATCH",
      path: "/v1/metadata",
      json: { path: p, metadata: { a: 1 } },
    }),
    refused: A_FOLDER,
    control: (p) => ({
      method: "PATCH",
      path: "/v1/metadata",
      json: { path: `${p}/keep.md`, metadata: { a: 1 } },
    }),
  },
  {
    name: "PATCH /v1/executable",
    about: (p) => ({
      method: "PATCH",
      path: "/v1/executable",
      json: { path: p, executable: true },
    }),
    refused: A_FOLDER,
    control: (p) => ({
      method: "PATCH",
      path: "/v1/executable",
      json: { path: `${p}/keep.md`, executable: true },
    }),
  },
  {
    name: "POST /v1/links at its place",
    about: (p, a) => post("/v1/links", { path: p, target: a.own }),
    refused: NOT_FOR_AGENTS,
    control: (_p, a) => post("/v1/links", { path: a.free, target: a.own }),
    by: "admin",
  },
  {
    name: "POST /v1/links to it",
    about: (p, a) => post("/v1/links", { path: `${a.own}/link`, target: p }),
    refused: NOT_FOR_AGENTS,
    by: "admin",
  },
  {
    name: "DELETE /v1/links",
    about: (p) => ({ method: "DELETE", path: `/v1/links?${q(p)}` }),
    refused: NOT_FOR_AGENTS,
    first: (_p, a) => [post("/v1/links", { path: a.free, target: a.own })],
    control: (_p, a) => ({ method: "DELETE", path: `/v1/links?${q(a.free)}` }),
    by: "admin",
  },
  {
    name: "PUT /v1/acl",
    about: (p) => ({ method: "PUT", path: "/v1/acl", json: { path: p, entries: [] } }),
    refused: NOT_FOR_AGENTS,
    by: "admin",
  },
  {
    name: "DELETE /v1/acl",
    about: (p) => ({ method: "DELETE", path: `/v1/acl?${q(p)}` }),
    refused: NOT_FOR_AGENTS,
    by: "admin",
  },
  {
    name: "PUT /v1/anchors",
    about: (p) => ({ method: "PUT", path: "/v1/anchors", json: { path: p, history: "off" } }),
    refused: NOT_FOR_AGENTS,
    by: "admin",
  },
  {
    name: "DELETE /v1/anchors",
    about: (p) => ({ method: "DELETE", path: `/v1/anchors?${q(p)}` }),
    refused: NOT_FOR_AGENTS,
    first: (p) => [{ method: "PUT", path: "/v1/anchors", json: { path: p, history: "on" } }],
    by: "admin",
  },
  {
    name: "POST /v1/restore",
    about: (p, a) => post("/v1/restore", { path: p, at: a.at }),
    refused: NOT_FOR_AGENTS,
    by: "admin",
  },
  {
    name: "POST /v1/restore to another place",
    about: (p, a) => post("/v1/restore", { path: p, at: a.at, to: `${a.own}/restored` }),
    refused: NOT_FOR_AGENTS,
    control: (p, a) =>
      post("/v1/restore", { path: `${p}/keep.md`, at: a.at, to: `${a.own}/restored` }),
    by: "admin",
  },
  {
    name: "POST /v1/history/purge",
    about: (p) => post("/v1/history/purge", { path: p }),
    refused: NOT_FOR_AGENTS,
    by: "admin",
  },
  {
    // It names no folder; the control puts back what is there.
    name: "PUT /v1/tenant/settings",
    about: () => ({ method: "PUT", path: "/v1/tenant/settings", json: {} }),
    refused: NOT_FOR_AGENTS,
    by: "admin",
  },
];

test("the routes tried are all of the drive's routes that change something", () => {
  const api = JSON.parse(readFileSync(new URL("./openapi.json", import.meta.url), "utf8"));
  const READS = ["glob", "grep", "lookup", "read-batch"].map((r) => `POST /v1/${r}`);
  const changes = Object.entries(api.paths as Record<string, Json>)
    .flatMap(([path, methods]) => Object.keys(methods).map((m) => `${m.toUpperCase()} ${path}`))
    .filter((r) => /^(POST|PUT|PATCH|DELETE) /.test(r) && !READS.includes(r));
  const tried = new Set(ROUTES.map((r) => r.name.split(/ |, /).slice(0, 2).join(" ")));
  expect([...tried].sort()).toEqual(changes.sort());
});

describe.skipIf(!enabled).each(["a project", "Everyone"])("the guard of %s", (kind) => {
  // `describe.skipIf` still runs this body, so nothing here may need the drive's settings.
  const tokens = enabled ? new DriveTokens(driveIssuer(secret as string)) : undefined;
  const id = randomUUID();
  const name = `int-${id.slice(0, 8)}`;
  const agent: Who = () => (tokens as DriveTokens).workload(id, 0);
  const brownie: Who = () => (tokens as DriveTokens).admin();
  const client = (who: Who) => httpDriveClient({ url, token: async () => who() });
  const [mine, admin]: [DriveClient, DriveClient] = [client(agent), client(brownie)];

  const folder = kind === "Everyone" ? EVERYONE : projectFolder(name);
  const guard = guardOf(folder);
  const own = agentFolder(testRef(id));
  const other = projectFolder(`${name}-other`);
  /** An ordinary folder that the agent can write. */
  const above = projectFolder(`${name}-above`);
  /** Has the same list as `folder`, but its `.brownie` is an ordinary folder that the agent can write. */
  const open = `${above}/open`;
  const free = projectFolder(`${name}-free`);
  const around = { own, other, everyone: EVERYONE };
  const me = { principal: `user:${subjectOf(id, 0)}`, write: true } as const;

  const listOf = async (path: string) =>
    (await send(brownie, { method: "GET", path: `/v1/acl?${q(path)}` })).body as {
      explicit?: boolean;
      entries?: { principal_type: string; principal_id: string; can_write: boolean }[];
    };
  const entriesOf = async (path: string) =>
    ((await listOf(path)).entries ?? []).map((e) => ({
      principal: `${e.principal_type}:${e.principal_id}` as `user:${string}`,
      write: e.can_write,
    }));
  /** The project's or Everyone's list, with the agent on it. The other tests may write Everyone's meanwhile. */
  const grant = async (path = folder) => {
    if (path !== EVERYONE) return admin.setAcl(path, [me]);
    const others = (await entriesOf(EVERYONE)).filter((e) => e.principal !== me.principal);
    return admin.setAcl(EVERYONE, [...others, me]);
  };

  let ids: { folder: string; guard: string };
  let before: string[];
  let had: { list?: Awaited<ReturnType<typeof entriesOf>>; guard: boolean };
  beforeAll(async () => {
    await admin.setAcl(SHARED, []);
    const everyone = await listOf(EVERYONE);
    had = {
      list: everyone.explicit ? await entriesOf(EVERYONE) : undefined,
      guard: !!(await admin.stat(guardOf(EVERYONE))),
    };
    for (const f of new Set([folder, other, EVERYONE])) {
      if (f !== EVERYONE) await admin.setAcl(f, []);
      await admin.setAcl(guardOf(f), []);
      await admin.setAnchor(f, "on");
      await grant(f);
    }
    await admin.setAcl(own, [me]);
    await admin.setAcl(above, [me]);
    ids = {
      folder: (await admin.stat(folder))?.id as string,
      guard: (await admin.stat(guard))?.id as string,
    };
    before = (await mine.list(folder)).map((e) => e.name);
  });
  afterAll(async () => {
    if (!enabled) return;
    await clearFree();
    for (const f of [own, other, above, projectFolder(name)]) await admin.removeFolder(f);
    for (const f of ["taken", name]) await admin.removeFolder(`${EVERYONE}/${f}`);
    if (!had.guard) await admin.removeFolder(guardOf(EVERYONE));
    if (had.list) await admin.setAcl(EVERYONE, had.list);
    else await admin.removeFolder(EVERYONE);
  });

  /** The folder and its guard are the same ones, at their places, and the guard is closed and empty. */
  async function intact(what: string) {
    const now = await admin.find([ids.folder, ids.guard]);
    expect([now.get(ids.folder)?.path, now.get(ids.guard)?.path], what).toEqual([folder, guard]);
    expect(await listOf(guard), what).toMatchObject({ explicit: true, entries: [] });
    expect(await admin.list(guard), what).toEqual([]);
    if (folder !== EVERYONE) expect(await entriesOf(folder), what).toEqual([me]);
  }
  /** What the agent gets for a request; asked again if it was off Everyone's list just then. */
  async function answer(c: Call): Promise<Answer> {
    for (let i = 0; ; i++) {
      const got = await send(agent, c);
      if (got.status < 300 || i === 5 || (await mine.stat(folder))) return got;
      await grant();
    }
  }
  /** `free` with nothing at it: a control leaves a folder or a link there. */
  const clearFree = async () => {
    const there = await admin.stat(free);
    if (there) await remove(there);
  };
  const spare = async () => {
    await admin.write(`${own}/spare.md`, Buffer.from("spare"));
    await admin.write(`${own}/spare/a.md`, Buffer.from("a"));
  };
  /** The control of `r` about `p`, a folder in or at `open`: everything there and around it is new. */
  async function control(r: Route, p: string, by: Who, to: string) {
    for (const f of [open, own]) for (const e of await admin.list(f)) await remove(e);
    await clearFree();
    await admin.setAcl(open, [me]);
    await admin.setAcl(guardOf(open), [me]);
    await admin.setAnchor(open, "on");
    await spare();
    const { etag } = await admin.write(`${p}/keep.md`, Buffer.from("keep"));
    const a = { ...around, free: to, at: new Date().toISOString() };
    for (const c of r.first?.(p, a) ?? [])
      expect((await send(brownie, c)).status).toBeLessThan(300);
    if (r.name.startsWith("POST /v1/restore")) {
      await new Promise((done) => setTimeout(done, 20));
      await admin.remove(`${p}/keep.md`);
    }
    const c = r.control?.(p, a, etag) ?? r.about(p, a);
    const got = await send(by, c);
    expect(got.status, `the control of ${r.name}: ${got.said}`).toBeLessThan(300);
    for (const f of [other, EVERYONE]) await admin.removeFolder(`${f}/taken`);
  }
  const remove = (e: { kind: string; path: string }) =>
    e.kind === "link"
      ? admin.unlink(e.path)
      : e.kind === "dir"
        ? admin.removeFolder(e.path)
        : admin.remove(e.path);

  /** Everything `ROUTES` tries on the whole folder. */
  async function everyRoute(when: string) {
    for (const r of ROUTES) {
      // Everyone can't go into itself, which the drive refuses before it looks inside.
      if (folder === EVERYONE && r.name.endsWith("into Everyone")) continue;
      await spare();
      const got = await answer(r.about(folder, { ...around, free, at: new Date().toISOString() }));
      expect(got.said, `${r.name}, ${when}`).toMatch(r.refused);
      await intact(`${r.name}, ${when}`);
      expect(await admin.stat(free)).toBeUndefined();
      expect((await mine.list(own)).map((e) => e.name).sort()).toEqual(["spare", "spare.md"]);
    }
  }

  test("the folder can't be moved, renamed, deleted or replaced as a whole, through any route", async () => {
    await mine.write(`${folder}/${name}/a.md`, Buffer.from("a"));
    await everyRoute("full");
    expect((await mine.read(`${folder}/${name}/a.md`))?.body.toString()).toBe("a");

    // Step by step: its files and folders may go, the folder stays.
    await mine.write(`${folder}/${name}.md`, Buffer.from("b"));
    await mine.move(`${folder}/${name}`, `${own}/moved-out`);
    await mine.move(`${folder}/${name}.md`, `${own}/moved-out.md`);
    expect((await mine.list(folder)).map((e) => e.name)).toEqual(before);
    await admin.removeFolder(`${own}/moved-out`);
    await admin.remove(`${own}/moved-out.md`);
    await everyRoute("its children moved out");

    await mine.write(`${folder}/${name}/a.md`, Buffer.from("a"));
    await mine.removeFolder(`${folder}/${name}`);
    expect((await mine.list(folder)).map((e) => e.name)).toEqual(before);
    await everyRoute("emptied");
  }, 120_000);

  test("controls: each of those requests goes through on an open folder, and with a guard in it the folder stays", async () => {
    for (const r of ROUTES) await control(r, open, r.by === "admin" ? brownie : agent, free);

    // The guard is the only difference.
    await admin.removeFolder(open);
    const { id: openId } = await admin.setAcl(open, [me]);
    await admin.setAcl(guardOf(open), []);
    for (const r of ROUTES.filter((r) => r.refused === CLOSED_INSIDE)) {
      const got = await send(agent, r.about(open, { ...around, free, at: "" }));
      expect(got.said, r.name).toMatch(CLOSED_INSIDE);
      expect((await admin.stat(open))?.id, r.name).toBe(openId);
    }
  }, 60_000);

  const inside: Route[] = [
    ...ROUTES,
    {
      name: "PUT /v1/files/{path} in it",
      about: (p) => ({ method: "PUT", path: `/v1/files${p}/in.md`, body: "x" }),
      refused: UNSEEN,
    },
    {
      name: "POST /v1/move into it",
      about: (p, a) => move(`${a.own}/spare.md`, `${p}/in.md`),
      refused: UNSEEN,
    },
    {
      name: "POST /v1/batch, a put in it",
      about: (p) => batch({ op: "put", path: `${p}/in.md`, body: "b" }),
      refused: UNSEEN,
    },
  ];
  test("the guard can't be moved, renamed, deleted, replaced, written in or opened, through any route", async () => {
    for (const r of inside) {
      await spare();
      const a = { ...around, free: `${folder}/${name}-free`, at: new Date().toISOString() };
      const got = await answer(r.about(guard, a));
      const refused = r.refused === NOT_FOR_AGENTS ? NOT_FOR_AGENTS : UNSEEN;
      expect(got.said, r.name).toMatch(refused);
      await intact(r.name);
      expect((await mine.list(folder)).map((e) => e.name)).toEqual(before);
    }
    for (const r of inside) {
      // In the open folder the agent may rename it too.
      const by = r.by === "admin" && !r.name.endsWith("another name") ? brownie : agent;
      await control(r, guardOf(open), by, `${open}/free`);
    }
  }, 120_000);

  /** Moves and deletes of `at`, over and over, until `stop`: how often each answer came. */
  function overAndOver(at: string) {
    const answers = new Map<string, number>();
    let stopped = false;
    const loops = [move(at, `${own}/taken`), move(at, `${other}/taken`), deleteFolder(at)].map(
      async (c) => {
        while (!stopped) {
          const { said } = await send(agent, c);
          const key = /^2/.test(said) ? "went through" : said;
          answers.set(key, (answers.get(key) ?? 0) + 1);
        }
      },
    );
    return async () => {
      stopped = true;
      await Promise.all(loops);
      return answers;
    };
  }
  const refusals = (answers: Map<string, number>) =>
    [...answers].reduce((n, [said, times]) => (CLOSED_INSIDE.test(said) ? n + times : n), 0);
  const someone = () => ({ principal: `user:${subjectOf(randomUUID(), 0)}`, write: true }) as const;

  test("the folder stays while Brownie writes the guard's and the folder's lists again 200 times", async () => {
    const others = folder === EVERYONE ? await entriesOf(EVERYONE) : [me];
    const stop = overAndOver(folder);
    for (let i = 0; i < 200; i++) {
      await admin.setAcl(guard, []);
      await admin.setAcl(folder, i % 2 ? others : [...others, someone()]);
    }
    await grant();
    const answers = await stop();
    expect([...answers.keys()]).not.toContain("went through");
    expect(refusals(answers)).toBeGreaterThan(200);
    await intact("after 200 rewrites");

    // Control: on an open folder one of them goes through.
    await admin.removeFolder(open);
    await admin.setAcl(open, [me]);
    const stopOpen = overAndOver(open);
    for (let i = 0; i < 20; i++) {
      if (!(await admin.stat(open))) break;
      await admin.setAcl(`${own}/list`, []);
    }
    expect([...(await stopOpen()).keys()]).toContain("went through");
    for (const f of [own, other]) await admin.removeFolder(`${f}/taken`);
  }, 120_000);

  test("a new folder that gets its guard before its agents stays from the first moment", async () => {
    const make = async (at: string, guarded: boolean) => {
      const stop = overAndOver(at);
      const made = (await admin.setAcl(at, [])).id;
      if (guarded) await admin.setAcl(guardOf(at), []);
      await admin.setAnchor(at, "on");
      await admin.setAcl(at, [me]);
      await expect.poll(async () => !!(await mine.stat(at)) || !(await admin.stat(at))).toBe(true);
      const answers = await stop();
      const stays = (await admin.find([made])).get(made)?.path === at;
      for (const f of [at, `${own}/taken`, `${other}/taken`]) await admin.removeFolder(f);
      return { stays, through: answers.has("went through"), refused: refusals(answers) };
    };
    let refused = 0;
    for (let i = 0; i < 20; i++) {
      const got = await make(`${free}-${i}`, true);
      expect(got).toMatchObject({ stays: true, through: false });
      refused += got.refused;
    }
    expect(refused).toBeGreaterThan(0);
    // Controls: the same in an ordinary folder, with a guard and without one.
    expect(await make(`${above}/guarded`, true)).toMatchObject({ stays: true, through: false });
    expect(await make(`${above}/open`, false)).toMatchObject({ stays: false, through: true });
  }, 60_000);

  test("the agent doesn't see the guard", async () => {
    const file = `${folder}/${name}/seen.md`;
    await mine.write(file, Buffer.from(`seen ${guard}`));
    const get = (path: string): Call => ({ method: "GET", path });
    const looks: Record<string, [Call, sees?: "nothing"]> = {
      list: [get(`/v1/list?${q(folder)}`)],
      tree: [get(`/v1/tree?${q(folder)}&depth=5`)],
      glob: [post("/v1/glob", { path: folder, pattern: "**/*" })],
      "glob for it": [post("/v1/glob", { path: folder, pattern: "**/.brownie*" }), "nothing"],
      grep: [post("/v1/grep", { path: folder, pattern: "seen", output: "files" })],
      "read-batch": [
        post("/v1/read-batch", {
          prefix: folder,
          include_links_and_anchors: true,
          inline_max_bytes: 0,
        }),
      ],
      "lookup by id": [post("/v1/lookup", { node_ids: [ids.guard, ids.folder] })],
      "readable-ids": [get("/v1/acl/readable-ids")],
    };
    const raw = async (who: Who, c: Call) => {
      const res = await fetch(`${url}${c.path}`, {
        method: c.method,
        headers: { authorization: `Bearer ${await who()}`, "content-type": "application/json" },
        body: c.json === undefined ? undefined : JSON.stringify(c.json),
      });
      expect(res.status).toBe(200);
      return res.text();
    };
    await grant();
    for (const [look, [c, sees]] of Object.entries(looks)) {
      const got = await raw(agent, c);
      expect(got, look).not.toContain(guard);
      expect(got, look).not.toContain(ids.guard);
      // It does answer with what the agent may see.
      if (sees !== "nothing")
        expect(got.includes(name) || got.includes(ids.folder), `${look}: ${got}`).toBe(true);
    }
    // Controls: the admin sees it there.
    for (const look of ["list", "tree", "lookup by id"])
      expect(await raw(brownie, (looks[look] as [Call])[0]), look).toContain(guard);

    for (const at of [guard, `${guard}/x`])
      expect((await answer(get(`/v1/stat?${q(at)}`))).said).toMatch(UNSEEN);
    expect((await answer(get(`/v1/list?${q(guard)}`))).said).toMatch(UNSEEN);
    // An agent has no change log and no versions at all.
    for (const at of [
      `/v1/changes?${q(folder)}&recursive=true`,
      `/v1/versions?node_id=${ids.guard}`,
      `/v1/anchors?${q(folder)}`,
      `/v1/acl?${q(folder)}`,
    ])
      expect((await answer(get(at))).said, at).toMatch(/^403 forbidden: token lacks fs:/);
  });

  test("the feed tells the agent nothing about the guard", async () => {
    const token = await agent();
    const ws = new WebSocket(`${url.replace(/^http/, "ws")}/v1/feed`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const got: string[] = [];
    ws.on("message", (m) => got.push(String(m)));
    const heard = (what: string) =>
      expect.poll(() => got.some((m) => m.includes(what)), { timeout: 5000 }).toBe(true);
    try {
      await heard('"hello"');
      const { cursor } = JSON.parse(got[0] as string);
      ws.send(JSON.stringify({ type: "subscribe", folders: [folder, guard], cursor }));
      await heard('"confirmed"');
      const confirmed = JSON.parse(got.find((m) => m.includes('"confirmed"')) as string);
      expect(confirmed).toMatchObject({
        folders: [folder],
        refused: [{ path: guard, reason: "not_visible" }],
      });
      got.length = 0;
      await admin.setAcl(guard, []);
      await admin.write(`${guard}/x.md`, Buffer.from("x"));
      await admin.remove(`${guard}/x.md`);
      // Control: a file next to it, written later, is told.
      await mine.write(`${folder}/${name}-feed.md`, Buffer.from("feed"));
      await heard(`${name}-feed.md`);
      expect(got.join("\n")).not.toContain(guard);
      expect(got.join("\n")).not.toContain(ids.guard);
    } finally {
      ws.close();
      await mine.remove(`${folder}/${name}-feed.md`);
    }
  });

  test("the agent works in the folder as before", async () => {
    await grant();
    const dir = `${folder}/${name}-work`;
    const read = async (at: string) => (await mine.read(at))?.body.toString();
    const goes = async (c: Call) => {
      const got = await answer(c);
      expect(got.status, got.said).toBeLessThan(300);
    };
    await mine.write(`${folder}/${name}-top.md`, Buffer.from("top"));
    await mine.move(`${folder}/${name}-top.md`, `${folder}/${name}-new.md`);
    expect(await read(`${folder}/${name}-new.md`)).toBe("top");
    await mine.remove(`${folder}/${name}-new.md`);

    // As `git init` and a commit write: a lock file renamed over the old one, objects in new folders.
    await mine.write(`${dir}/.git/HEAD`, Buffer.from("ref: refs/heads/main"));
    await mine.write(`${dir}/.git/index`, Buffer.from("old"));
    await mine.write(`${dir}/.git/index.lock`, Buffer.from("new"));
    await goes(move(`${dir}/.git/index.lock`, `${dir}/.git/index`, { overwrite: true }));
    expect(await read(`${dir}/.git/index`)).toBe("new");
    await goes(batch({ op: "put", path: `${dir}/.git/objects/ab/cd`, body: "b" }));
    await goes(post("/v1/edit", { path: `${dir}/.git/HEAD`, old: "main", new: "next" }));
    expect(await read(`${dir}/.git/HEAD`)).toBe("ref: refs/heads/next");

    await mine.move(dir, `${dir}-renamed`);
    await mine.move(`${dir}-renamed/.git/objects`, `${dir}-renamed/objects`);
    expect(await read(`${dir}-renamed/objects/ab/cd`)).toBe("x");
    // In and out: a folder of its own comes in, and one goes out.
    await mine.write(`${own}/in/a.md`, Buffer.from("a"));
    await mine.move(`${own}/in`, `${dir}-renamed/in`);
    await mine.move(`${dir}-renamed/in`, `${own}/out`);
    await mine.removeFolder(`${dir}-renamed`);
    expect(await mine.stat(`${dir}-renamed`)).toBeUndefined();
    await intact("after ordinary work");
  });

  test("PATCH /v1/executable takes only a file the agent can write, and leaves the file's list and id", async () => {
    await grant();
    const [closed, writable] = [`${folder}/${name}-read.sh`, `${folder}/${name}-write.sh`];
    const flag = (path: string, executable: boolean): Call => ({
      method: "PATCH",
      path: "/v1/executable",
      json: { path, executable },
    });
    for (const at of [closed, writable]) await admin.write(at, Buffer.from("echo"));
    await admin.setAcl(closed, [{ ...me, write: false }]);
    await expect
      .poll(async () => (await mine.stat(closed))?.canWrite, { timeout: 5000 })
      .toBe(false);
    expect((await mine.read(closed))?.body.toString()).toBe("echo");
    const was = { entry: await admin.stat(closed), list: await listOf(closed) };
    expect((await send(agent, flag(closed, true))).said).toMatch(/^403 forbidden: /);
    expect({ entry: await admin.stat(closed), list: await listOf(closed) }).toEqual(was);

    // Without a list of its own, then with one.
    const fileId = (await admin.stat(writable))?.id;
    for (const listed of [false, true]) {
      if (listed) await admin.setAcl(writable, [me]);
      const list = await listOf(writable);
      expect(list.explicit).toBe(listed);
      for (const executable of [true, false]) {
        const got = await send(agent, flag(writable, executable));
        expect(got.status, got.said).toBeLessThan(300);
        expect(await admin.stat(writable)).toMatchObject({ id: fileId, executable });
        expect(await listOf(writable)).toEqual(list);
      }
    }
    for (const at of [closed, writable]) await admin.remove(at);
    await intact("after its files' executable flags changed");
  });

  test("the change log has no delete of the guard, however often its list is written", async () => {
    const log = async (path: string) =>
      (
        await send(brownie, {
          method: "GET",
          path: `/v1/changes?${q(path)}&recursive=true&op=delete&limit=1000`,
        })
      ).body.changes as { node_id: string; path: string | null; old_path: string | null }[];
    const file = `${folder}/${name}-gone.md`;
    await mine.write(file, Buffer.from("gone"));
    await mine.remove(file);
    for (let i = 0; i < 3; i++) await admin.setAcl(guard, []);
    const deletes = await log(folder);
    expect(deletes.map((c) => c.path ?? c.old_path)).toContain(file);
    expect(deletes.map((c) => c.node_id)).not.toContain(ids.guard);
  });
});
