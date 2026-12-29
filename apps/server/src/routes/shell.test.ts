import { SHELL_CONTRACT_MIN, SHELL_CONTRACT_VERSION, shellDiscoverySchema } from "@brownie/shared";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Actor } from "../tasks/permission.ts";
import { makeTestApp, signUp } from "../test/helpers.ts";
import { testPng } from "../test/png.ts";
import { testRef } from "../test/principals.ts";
import { BROWNIE_VERSION } from "../version.ts";

const APP = "https://web.runbrownie.com";

let t: Awaited<ReturnType<typeof makeTestApp>>;
beforeAll(async () => {
  t = await makeTestApp();
});
afterAll(async () => {
  await t.close();
});

const discover = (headers: Record<string, string> = {}) =>
  t.app.inject({ method: "GET", url: "/api/shell", headers });

const varies = (v: unknown) =>
  String(v ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase());

test("HEAD discovery answers any origin with * too", async () => {
  const res = await t.app.inject({
    method: "HEAD",
    url: "/api/shell",
    headers: { origin: "https://evil.example" },
  });
  expect(res.headers["access-control-allow-origin"]).toBe("*");
  expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
});

test("discovery is public and answers any origin", async () => {
  const res = await discover({ origin: "https://evil.example" });
  expect(res.statusCode).toBe(200);
  expect(res.headers["access-control-allow-origin"]).toBe("*");
  expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
  expect(varies(res.headers.vary)).toContain("origin");
  expect(res.headers["cache-control"]).toBe("no-store");
  const body = shellDiscoverySchema.parse(res.json());
  expect(body.allowed).toBe(false);
  expect(body.contract).toEqual({ version: 1, min: 1 });
  expect(body.contract).toEqual({ version: SHELL_CONTRACT_VERSION, min: SHELL_CONTRACT_MIN });
  expect(body.server.version).toBe(BROWNIE_VERSION);
  expect(body.origin).toBe(t.config.publicOrigin);
  expect(body.team).toEqual({ name: "Brownie", iconUrl: null, maskableIconUrl: null });
  expect(body.apps.origins).toEqual([APP]);
  const { token } = await signUp(t.app);
  const key = await t.app.inject({
    method: "GET",
    url: "/api/push/key",
    headers: { authorization: `Bearer ${token}` },
  });
  expect(key.statusCode).toBe(200);
  expect(body.push.key).toBe(key.json().publicKey);
});

test("discovery says allowed for an allowed app", async () => {
  const res = await discover({ origin: APP });
  expect(res.statusCode).toBe(200);
  expect(res.headers["access-control-allow-origin"]).toBe("*");
  expect(res.json().allowed).toBe(true);
});

test("discovery without an Origin says not allowed", async () => {
  const res = await discover();
  expect(res.statusCode).toBe(200);
  expect(res.json().allowed).toBe(false);
});

test("an origin that only looks like the allowed app is not allowed", async () => {
  for (const origin of [`${APP}.evil.example`, `${APP}/`, "http://web.runbrownie.com", "null"]) {
    expect((await discover({ origin })).json().allowed).toBe(false);
  }
});

test("with client origins off, discovery lists none and allows none", async () => {
  const off = await makeTestApp({ env: { BROWNIE_CLIENT_ORIGINS: "none" } });
  try {
    const res = await off.app.inject({ url: "/api/shell", headers: { origin: APP } });
    expect(res.statusCode).toBe(200);
    expect(res.json().allowed).toBe(false);
    expect(res.json().apps).toEqual({ origins: [] });
  } finally {
    await off.close();
  }
});

test("unread needs a session", async () => {
  const res = await t.app.inject({ url: "/api/shell/unread", headers: { origin: APP } });
  expect(res.statusCode).toBe(401);
});

test("unread is the same number as the inbox's", async () => {
  const or = await signUp(t.app, { handle: "or" });
  const sam = await signUp(t.app, { handle: "sam" });
  const orActor: Actor = { kind: "human", id: or.user.id, ref: testRef(or.user.id), handle: "or" };
  const samActor: Actor = {
    kind: "human",
    id: sam.user.id,
    ref: testRef(sam.user.id),
    handle: "sam",
  };
  const { task } = await t.app.tasks.create(orActor, { title: "t" });
  await t.app.tasks.comment(samActor, task.key, `<@${orActor.ref}> have a look`);
  const auth = { authorization: `Bearer ${or.token}` };
  const inbox = await t.app.inject({ url: "/api/inbox/unread-count", headers: auth });
  expect(inbox.json().count).toBe(1);
  const res = await t.app.inject({ url: "/api/shell/unread", headers: { ...auth, origin: APP } });
  expect(res.statusCode).toBe(200);
  expect(res.json()).toEqual({ count: inbox.json().count });
  expect(res.json()).not.toHaveProperty("byAgent");
});

test("discovery carries the saved team name, and Brownie when empty", async () => {
  const or = await signUp(t.app, { handle: "namer" });
  const actor: Actor = { kind: "human", id: or.user.id, ref: testRef(or.user.id), handle: "namer" };
  const nameOf = async () => shellDiscoverySchema.parse((await discover()).json()).team.name;
  try {
    await t.app.teamSettings.update({ name: " mindmount " }, or.user.id, actor);
    expect(await nameOf()).toBe("mindmount");
    await t.app.teamSettings.update({ name: "   " }, or.user.id, actor);
    expect(await nameOf()).toBe("Brownie");
    await t.app.teamSettings.update({ name: "" }, or.user.id, actor);
    expect(await nameOf()).toBe("Brownie");
  } finally {
    await t.app.teamSettings.update({ name: "" }, or.user.id, actor);
  }
});

test("discovery points at the icon's hash URLs", async () => {
  const { cookie } = await signUp(t.app, { handle: "iconer" });
  const res = await t.app.inject({
    method: "PUT",
    url: "/api/team/icon",
    headers: { cookie },
    payload: {
      icon: testPng(256, 256).toString("base64"),
      maskable: testPng(512, 512).toString("base64"),
    },
  });
  expect(res.statusCode, res.body).toBe(200);
  const { iconHash } = res.json();
  try {
    const team = shellDiscoverySchema.parse((await discover()).json()).team;
    expect(team.iconUrl).toBe(`${t.config.publicOrigin}/api/team/icon/${iconHash}.png`);
    expect(team.maskableIconUrl).toBe(`${t.config.publicOrigin}/api/team/maskable/${iconHash}.png`);
    const served = await t.app.inject({ url: new URL(team.iconUrl ?? "").pathname });
    expect(served.statusCode).toBe(200);
  } finally {
    await t.app.inject({ method: "DELETE", url: "/api/team/icon", headers: { cookie } });
  }
  expect(shellDiscoverySchema.parse((await discover()).json()).team).toMatchObject({
    iconUrl: null,
    maskableIconUrl: null,
  });
});
