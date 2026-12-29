import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { makeTestApp } from "./test/helpers.ts";

let t: Awaited<ReturnType<typeof makeTestApp>>;
let dir: string;
beforeAll(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), "bwn-web-"));
  writeFileSync(path.join(dir, "index.html"), "<!doctype html><div id=app></div>");
  writeFileSync(path.join(dir, "app.js"), "console.log(1)");
  writeFileSync(path.join(dir, "sw.js"), "self.skipWaiting()");
  writeFileSync(path.join(dir, "offline.html"), "<!doctype html><p>offline</p>");
  t = await makeTestApp({ webRoot: dir });
});
afterAll(async () => {
  await t.close();
});

test("serves files, falls back to index.html for app routes, keeps /api 404 as JSON", async () => {
  expect((await t.app.inject({ url: "/app.js" })).body).toBe("console.log(1)");
  const deep = await t.app.inject({ url: "/agents" });
  expect(deep.statusCode).toBe(200);
  expect(deep.headers["content-type"]).toMatch(/text\/html/);
  const api = await t.app.inject({ url: "/api/missing" });
  expect(api.statusCode).toBe(404);
  expect(api.json()).toEqual({ error: { code: "not_found", message: "Not found" } });
});

test("paths that merely start with /api (e.g. /apiary) get the SPA; /api itself is a JSON 404", async () => {
  const apiary = await t.app.inject({ url: "/apiary" });
  expect(apiary.statusCode).toBe(200);
  expect(apiary.headers["content-type"]).toMatch(/text\/html/);
  const bare = await t.app.inject({ url: "/api" });
  expect(bare.statusCode).toBe(404);
  expect(bare.json()).toEqual({ error: { code: "not_found", message: "Not found" } });
});

test("HEAD on an app route is served like GET, without a body", async () => {
  const res = await t.app.inject({ method: "HEAD", url: "/agents" });
  expect(res.statusCode).toBe(200);
  expect(res.headers["content-type"]).toMatch(/text\/html/);
  expect(res.body).toBe("");
  const api = await t.app.inject({ method: "HEAD", url: "/api/missing" });
  expect(api.statusCode).toBe(404);
});

test("the service worker and the offline page are served with no-cache, so a deploy is picked up at once", async () => {
  const sw = await t.app.inject({ url: "/sw.js" });
  expect(sw.statusCode).toBe(200);
  expect(sw.headers["cache-control"]).toBe("no-cache");
  expect(sw.headers["content-type"]).toMatch(/^text\/javascript/);
  const offline = await t.app.inject({ url: "/offline.html" });
  expect(offline.headers["cache-control"]).toBe("no-cache");
});

const APPS_ON = "frame-ancestors 'self' https://web.runbrownie.com";

test("index.html may be framed only by the server and allowed apps", async () => {
  const root = await t.app.inject({ url: "/" });
  expect(root.statusCode).toBe(200);
  expect(root.headers["content-security-policy"]).toBe(APPS_ON);
  const index = await t.app.inject({ url: "/index.html" });
  expect(index.headers["content-security-policy"]).toBe(APPS_ON);
  const offline = await t.app.inject({ url: "/offline.html" });
  expect(offline.headers["content-security-policy"]).toBe(APPS_ON);
});

test("the SPA fallback carries the same policy", async () => {
  const res = await t.app.inject({ url: "/inbox" });
  expect(res.statusCode).toBe(200);
  expect(res.headers["content-type"]).toMatch(/text\/html/);
  expect(res.headers["content-security-policy"]).toBe(APPS_ON);
  const head = await t.app.inject({ method: "HEAD", url: "/agents" });
  expect(head.headers["content-security-policy"]).toBe(APPS_ON);
});

test("with client origins off, only the server may frame it", async () => {
  const off = await makeTestApp({ webRoot: dir, env: { BROWNIE_CLIENT_ORIGINS: "none" } });
  try {
    for (const url of ["/", "/inbox", "/offline.html"]) {
      const res = await off.app.inject({ url });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-security-policy"]).toBe("frame-ancestors 'self'");
    }
  } finally {
    await off.close();
  }
});

test("several client origins are all listed, in order", async () => {
  const two = await makeTestApp({
    webRoot: dir,
    env: { BROWNIE_CLIENT_ORIGINS: "https://a.example,https://b.example" },
  });
  try {
    const res = await two.app.inject({ url: "/inbox" });
    expect(res.headers["content-security-policy"]).toBe(
      "frame-ancestors 'self' https://a.example https://b.example",
    );
  } finally {
    await two.close();
  }
});

test("the auth error page may be framed only by the server and allowed apps", async () => {
  const res = await t.app.inject({ url: "/api/auth/error?error=access_denied" });
  expect(res.headers["content-type"]).toMatch(/text\/html/);
  expect(res.headers["content-security-policy"]).toBe(APPS_ON);
});
