import { installWorker } from "@brownie/shared/push-worker";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { openStore, type Workspace } from "../lib/store.ts";
import { shellWorkerEnv } from "./env.ts";
import { fakeScope } from "./fake-scope.ts";

const SHELL = "https://web.runbrownie.com";
const ASSETS = ["/assets/index-1.js", "/assets/index-1.css", "/theme-boot.js"];

function workspace(host: string, patch: Partial<Workspace> = {}): Workspace {
  return {
    host,
    origin: `https://${host}`,
    name: host,
    iconUrl: null,
    order: 0,
    muted: false,
    token: `token-${host}`,
    pushSubscriptionId: null,
    contract: { version: 1, min: 1 },
    lastPath: "/",
    lastSeen: "2026-12-16T00:00:00.000Z",
    ...patch,
  };
}

beforeEach(async () => {
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase("brownie-shell");
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
});

async function stored(...list: Workspace[]) {
  const store = await openStore();
  for (const w of list) await store.put(w);
  store.close();
}

const envFor = (scope: string, deps: Partial<Parameters<typeof shellWorkerEnv>[0]> = {}) =>
  shellWorkerEnv({ scope, build: "b1", assets: ASSETS, ...deps });

describe("the shell's worker environment", () => {
  test("a workspace worker reads its host from its scope", () => {
    const env = envFor(`${SHELL}/w/a.example/`);
    expect(env.base).toBe("/w/a.example");
    expect(env.push).toBe(true);
    expect(env.offline).toEqual({
      kind: "app",
      cache: "bwn-shell-b1",
      assets: ASSETS,
      index: "/",
      family: "bwn-shell-",
    });
  });

  test("the app registration never handles push, and has no API", async () => {
    const env = envFor(`${SHELL}/`);
    expect(env.push).toBe(false);
    expect(env.offline).toMatchObject({ kind: "app", cache: "bwn-shell-b1" });
    const fetch = vi.fn();
    await expect(envFor(`${SHELL}/`, { fetch }).api("/api/x")).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  test("a push:false worker registers no push listener", () => {
    const worker = fakeScope();
    installWorker(worker.self, envFor(`${SHELL}/`));
    expect(worker.listens("fetch")).toBe(true);
    expect(worker.listens("push")).toBe(false);
    expect(worker.listens("notificationclick")).toBe(false);
  });

  test("an offline navigation gets the cached app", async () => {
    const worker = fakeScope();
    installWorker(worker.self, envFor(`${SHELL}/`));
    await worker.install();
    const response = await worker.navigate(`${SHELL}/w/a.example/inbox`);
    expect(await response?.text()).toBe("cached /");
  });

  describe("the API, with the workspace's bearer", () => {
    const ok = () =>
      vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response("{}"));

    test("goes to the workspace's stored origin only, with the bearer and nothing else of this browser's", async () => {
      await stored(workspace("a.example"), workspace("b.example"));
      const fetch = ok();
      const env = envFor(`${SHELL}/w/a.example/`, { fetch });
      await env.api("/api/inbox/i1/read", { method: "POST" });
      expect(fetch).toHaveBeenCalledTimes(1);
      const [url, init] = fetch.mock.calls[0] ?? [];
      expect(url).toBe("https://a.example/api/inbox/i1/read");
      expect(init).toMatchObject({
        method: "POST",
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
        cache: "no-store",
      });
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer token-a.example");
    });

    test("keeps the caller's headers", async () => {
      await stored(workspace("a.example"));
      const fetch = ok();
      await envFor(`${SHELL}/w/a.example/`, { fetch }).api("/api/push/dismissable", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      const headers = new Headers(fetch.mock.calls[0]?.[1]?.headers);
      expect(headers.get("content-type")).toBe("application/json");
      expect(headers.get("authorization")).toBe("Bearer token-a.example");
    });

    test("reads the token on every call, never a cached one", async () => {
      await stored(workspace("a.example", { token: "first" }));
      const fetch = ok();
      const env = envFor(`${SHELL}/w/a.example/`, { fetch });
      await env.api("/api/x");
      await stored(workspace("a.example", { token: "second" }));
      await env.api("/api/x");
      const tokens = fetch.mock.calls.map(([, init]) =>
        new Headers(init?.headers).get("authorization"),
      );
      expect(tokens).toEqual(["Bearer first", "Bearer second"]);
    });

    test.each([
      ["signed out (no token)", [workspace("a.example", { token: null })], "/api/x"],
      ["removed", [], "/api/x"],
      ["asked for another origin", [workspace("a.example")], "//evil.example/api/x"],
      ["asked for a full URL", [workspace("a.example")], "https://evil.example/api/x"],
      [
        "stored with an origin that isn't its host's",
        [workspace("a.example", { origin: "https://evil.example" })],
        "/api/x",
      ],
      [
        "stored with an origin that isn't bare",
        [workspace("a.example", { origin: "https://a.example/x" })],
        "/api/x",
      ],
    ])("is never sent when the workspace is %s", async (_, list, path) => {
      await stored(...list);
      const fetch = ok();
      await expect(envFor(`${SHELL}/w/a.example/`, { fetch }).api(path)).rejects.toThrow();
      expect(fetch).not.toHaveBeenCalled();
    });
  });

  test("a push updates that workspace's unread and the badge excludes muted ones", async () => {
    await stored(workspace("a.example", { muted: true }), workspace("b.example"));
    const store = await openStore();
    await store.setUnread("a.example", 5);
    store.close();
    const badge = { setAppBadge: vi.fn(async (_n?: number) => {}), clearAppBadge: vi.fn() };
    const worker = fakeScope();
    installWorker(worker.self, envFor(`${SHELL}/w/b.example/`, { badge }));
    await worker.push({ title: "CTO", body: "hi", url: "/inbox", unread: 3 });
    expect(badge.setAppBadge).toHaveBeenLastCalledWith(3);
    const after = await openStore();
    expect(await after.unreadAll()).toEqual({ "a.example": 5, "b.example": 3 });
    after.close();
    expect(worker.scope.registration.showNotification).toHaveBeenCalledTimes(1);
  });

  describe("the notification icon", () => {
    const ICON = "https://a.example/api/team/icon/abc123.png";
    const iconOf = async (list: Workspace[]) => {
      await stored(...list);
      const worker = fakeScope();
      installWorker(worker.self, envFor(`${SHELL}/w/a.example/`));
      await worker.push({ title: "CTO", body: "hi", url: "/inbox" });
      const call = worker.scope.registration.showNotification.mock.calls[0];
      return call?.[1] as NotificationOptions | undefined;
    };

    test("is the workspace's team icon, with the Brownie badge", async () => {
      const options = await iconOf([
        workspace("a.example", { iconUrl: ICON }),
        workspace("b.example", { iconUrl: "https://b.example/api/team/icon/b.png" }),
      ]);
      expect(options).toMatchObject({ icon: ICON, badge: "/icons/badge-96.png" });
    });

    test.each([
      ["has no team icon", [workspace("a.example")]],
      ["is no longer stored", []],
      [
        "has an icon on another origin",
        [workspace("a.example", { iconUrl: "https://evil.example/x.png" })],
      ],
      ["has an icon that isn't a URL", [workspace("a.example", { iconUrl: "not a url" })]],
    ])("is the Brownie icon when the workspace %s", async (_n, list) => {
      expect(await iconOf(list)).toMatchObject({ icon: "/icons/icon-192.png" });
    });
  });

  test("a push for a workspace no longer stored keeps no count for it", async () => {
    await stored(workspace("b.example"));
    const badge = { setAppBadge: vi.fn(async (_n?: number) => {}), clearAppBadge: vi.fn() };
    const worker = fakeScope();
    installWorker(worker.self, envFor(`${SHELL}/w/a.example/`, { badge }));
    await worker.push({ title: "CTO", body: "hi", url: "/inbox", unread: 3 });
    const after = await openStore();
    expect(await after.unreadAll()).toEqual({});
    after.close();
    expect(worker.scope.registration.showNotification).toHaveBeenCalledTimes(1);
  });
});
