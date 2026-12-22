import { schema } from "@brownie/db";
import type { MintLinksResponse } from "@brownie/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, test } from "vitest";
import { signLink, verifyLink } from "../auth/signed-link.ts";
import { avatarFile } from "../drive/layout.ts";
import { makeTestApp, TEST_ORIGIN } from "../test/helpers.ts";

// Spec §4.6: POST /api/links signs same-origin /api paths, in batches, for the caller's own session.
const SVG = "<svg xmlns='http://www.w3.org/2000/svg'/>";
let t: Awaited<ReturnType<typeof makeTestApp>>;
let owner: Awaited<ReturnType<Awaited<ReturnType<typeof makeTestApp>>["signUpUser"]>>;
let sessionId: string;
let avatarPath: string;
let agentRef: string;

beforeAll(async () => {
  t = await makeTestApp();
  owner = await t.signUpUser();
  const [row] = await t.db
    .select({ id: schema.sessions.id })
    .from(schema.sessions)
    .where(eq(schema.sessions.userId, owner.user.id));
  if (!row) throw new Error("no session row");
  sessionId = row.id;
  const agent = await t.seedAgent({ handle: "linked", reportsTo: owner.user.id });
  agentRef = agent.ref;
  await t.drive.write(avatarFile(agentRef), Buffer.from(SVG));
  avatarPath = `/api/agents/${agentRef}/avatar.svg`;
});
afterAll(async () => {
  await t.close();
});

const mint = (payload: unknown, headers: Record<string, string> = { cookie: owner.cookie }) =>
  t.app.inject({
    method: "POST",
    url: "/api/links",
    headers: { origin: TEST_ORIGIN, ...headers },
    payload: payload as Record<string, unknown>,
  });

test("a batch of links is minted for the caller's session and each works once fetched", async () => {
  const before = Date.now();
  const res = await mint({ urls: [avatarPath, "/api/me?probe=1"] });
  expect(res.statusCode).toBe(200);
  const body = res.json() as MintLinksResponse;
  expect(body.links).toHaveLength(2);
  const [avatar, me] = body.links as [string, string];
  expect(avatar.startsWith(`${avatarPath}?`)).toBe(true);
  for (const link of body.links)
    expect(verifyLink(t.config.secretKey, "GET", link, false, Date.now())).toEqual({
      userId: owner.user.id,
      sessionId,
    });
  const expiresAt = Date.parse(body.expiresAt);
  expect(expiresAt).toBeGreaterThanOrEqual(Math.floor(before / 1000) * 1000 + 60_000);
  expect(expiresAt).toBeLessThanOrEqual(Date.now() + 60_000);

  // No cookie and no bearer: the link alone is the session.
  const img = await t.app.inject({ method: "GET", url: avatar });
  expect(img.statusCode).toBe(200);
  expect(img.body).toBe(SVG);
  const who = await t.app.inject({ method: "GET", url: me });
  expect(who.statusCode).toBe(200);
  expect(who.json()).toMatchObject({ id: owner.user.id });
});

test.each([
  "https://evil.example/api/me",
  "//evil.example/api/me",
  "/\\evil.example/api/me",
  "/index.html",
  "/api/../index.html",
  "/api/%2e%2e/index.html",
  "/api\\..\\index.html",
  "api/me",
  "/api/me#frag",
  "/api/me?sig=x",
])("a link for %s is refused", async (url) => {
  const res = await mint({ urls: [avatarPath, url] });
  expect(res.statusCode).toBe(400);
  expect(res.json()).toMatchObject({ error: { code: "invalid_link" } });
});

test("more than 100 urls is refused", async () => {
  const res = await mint({ urls: Array.from({ length: 101 }, (_, i) => `/api/me?n=${i}`) });
  expect(res.statusCode).toBe(400);
  expect(res.json()).not.toHaveProperty("links");
  // The cap itself is a full batch.
  const full = await mint({ urls: Array.from({ length: 100 }, (_, i) => `/api/me?n=${i}`) });
  expect(full.statusCode).toBe(200);
  expect((full.json() as MintLinksResponse).links).toHaveLength(100);
});

test("minting needs a session: none, or a signed link in its place, is refused with 401", async () => {
  const none = await mint({ urls: [avatarPath] }, {});
  expect(none.statusCode).toBe(401);
  // A link never authorizes a POST, so a link can't mint fresh links to outlive itself.
  const link = signLink(t.config.secretKey, {
    userId: owner.user.id,
    sessionId,
    path: "/api/links",
    upgrade: false,
    now: Date.now(),
  });
  const viaLink = await t.app.inject({
    method: "POST",
    url: link,
    headers: { origin: TEST_ORIGIN },
    payload: { urls: [avatarPath] },
  });
  expect(viaLink.statusCode).toBe(401);
});

test("the WebSocket paths are minted as upgrade links, which no GET accepts", async () => {
  const viewport = `/api/agents/${agentRef}/viewport?maxFps=5`;
  const res = await mint({ urls: ["/api/ws", viewport] });
  expect(res.statusCode).toBe(200);
  const now = Date.now();
  for (const link of (res.json() as MintLinksResponse).links) {
    expect(verifyLink(t.config.secretKey, "GET", link, true, now)).toEqual({
      userId: owner.user.id,
      sessionId,
    });
    expect(verifyLink(t.config.secretKey, "GET", link, false, now)).toBeNull();
  }
});

test("a ttlS over 300 is clamped to 300", async () => {
  const res = await mint({ urls: [avatarPath], ttlS: 3600 });
  expect(res.statusCode).toBe(200);
  const body = res.json() as MintLinksResponse;
  const exp = Number(new URL(body.links[0] ?? "", "http://x").searchParams.get("exp"));
  expect(exp * 1000).toBe(Date.parse(body.expiresAt));
  expect(exp - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(300);
  expect(exp - Math.floor(Date.now() / 1000)).toBeGreaterThan(290);
});
