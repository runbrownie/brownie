import { describe, expect, test, vi } from "vitest";
import { EXISTS_TIMEOUT_MS } from "./click.ts";
import { ENV_TIMEOUT_MS, installWorker } from "./index.ts";
import type { WorkerEnv } from "./types.ts";

type Listener = (event: unknown) => void;

const ORIGIN = "https://f.example";

type FakeNotification = { tag: string; data: unknown; close: () => void };

/** A notification already on screen, as getNotifications returns it. */
function shown(tag: string, data: Record<string, unknown> = {}): FakeNotification {
  return { tag, data, close: vi.fn() };
}

type FakeClient = { url: string; focus: () => Promise<unknown>; postMessage: (m: unknown) => void };

function fakeClient(url: string): FakeClient {
  return { url, focus: vi.fn(async () => {}), postMessage: vi.fn() };
}

/** Installs the worker into a fake worker scope, with a server's own environment unless `env` overrides it. */
function loadWorker(
  opts: {
    existingCaches?: string[];
    network?: () => Promise<Response>;
    windows?: FakeClient[];
    notifications?: FakeNotification[];
    subscription?: { endpoint: string } | null;
    env?: Partial<WorkerEnv>;
    /** The origin's caches, shared with another worker (another registration of the same origin). */
    stores?: Map<string, Map<string, Response>>;
  } = {},
) {
  const listeners = new Map<string, Listener>();
  const stores = opts.stores ?? new Map<string, Map<string, Response>>();
  for (const name of opts.existingCaches ?? []) stores.set(name, new Map());
  const cachedResponse = (url: string) =>
    new Response(
      url.endsWith(".html") && url !== "/index.html" ? "offline page" : `cached ${url}`,
      {
        status: 200,
      },
    );
  const network = opts.network ?? (() => Promise.reject(new TypeError("Failed to fetch")));

  const caches = {
    open: async (name: string) => {
      const store = stores.get(name) ?? new Map<string, Response>();
      stores.set(name, store);
      return {
        add: async (url: string) => void store.set(url, cachedResponse(url)),
        addAll: async (urls: string[]) => {
          for (const url of urls) store.set(url, cachedResponse(url));
        },
        match: async (url: string) => store.get(url)?.clone(),
      };
    },
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
  };
  const claim = vi.fn(async () => {});
  const skipWaiting = vi.fn(async () => {});
  const showNotification = vi.fn(async (_title: string, _options?: unknown) => {});
  const openWindow = vi.fn(async (_url: string) => null);
  const matchAll = vi.fn(async () => opts.windows ?? []);
  const scope = {
    addEventListener: (type: string, fn: Listener) => listeners.set(type, fn),
    caches,
    clients: { claim, matchAll, openWindow },
    skipWaiting,
    location: { origin: ORIGIN },
    registration: {
      showNotification,
      getNotifications: vi.fn(async () => opts.notifications ?? []),
      pushManager: { getSubscription: vi.fn(async () => opts.subscription ?? null) },
    },
    fetch: vi.fn(network),
  };
  const api = vi.fn((_path: string, _init?: RequestInit) => network());
  const env: WorkerEnv = {
    base: "",
    api,
    offline: { kind: "page", cache: "bwn-offline-v1", url: "/offline.html" },
    title: async (p) => p.title,
    push: true,
    ...opts.env,
  };
  installWorker(scope as unknown as ServiceWorkerGlobalScope, env);

  /** Dispatches a lifecycle event and resolves what the worker passed to waitUntil. */
  async function lifecycle(type: "install" | "activate") {
    let pending: Promise<unknown> = Promise.resolve();
    listeners.get(type)?.({ waitUntil: (p: Promise<unknown>) => (pending = p) });
    await pending;
  }

  /** Dispatches a fetch event; resolves the response given to respondWith, or null if not intercepted. */
  async function navigate(mode: string, url = `${ORIGIN}/x`) {
    const respondWith = vi.fn();
    listeners.get("fetch")?.({ request: { mode, url }, respondWith });
    if (respondWith.mock.calls.length === 0) return { intercepted: false, response: null };
    return { intercepted: true, response: (await respondWith.mock.calls[0]?.[0]) as Response };
  }

  /** Dispatches a push carrying `data` (a string, or undefined for no payload) and resolves its waitUntil. */
  async function push(data: string | undefined, text?: () => string) {
    let pending: Promise<unknown> = Promise.resolve();
    listeners.get("push")?.({
      data: data === undefined && !text ? null : { json: () => JSON.parse(data ?? ""), text },
      waitUntil: (p: Promise<unknown>) => (pending = p),
    });
    await pending;
  }

  /** Dispatches a message from a page and resolves its waitUntil. */
  async function message(data: unknown) {
    let pending: Promise<unknown> = Promise.resolve();
    listeners.get("message")?.({ data, waitUntil: (p: Promise<unknown>) => (pending = p) });
    await pending;
  }

  /** Dispatches a notification click and resolves its waitUntil. */
  async function click(data: unknown, tag = "") {
    let pending: Promise<unknown> = Promise.resolve();
    const close = vi.fn();
    listeners.get("notificationclick")?.({
      notification: { tag, data, close },
      waitUntil: (p: Promise<unknown>) => (pending = p),
    });
    await pending;
    return { close };
  }

  /** Dispatches a notification's close by the user (a swipe) and resolves its waitUntil. */
  async function closeByUser(tag: string, data: unknown) {
    let pending: Promise<unknown> = Promise.resolve();
    listeners.get("notificationclose")?.({
      notification: { tag, data },
      waitUntil: (p: Promise<unknown>) => (pending = p),
    });
    await pending;
  }

  return {
    lifecycle,
    navigate,
    push,
    message,
    click,
    closeByUser,
    stores,
    skipWaiting,
    claim,
    showNotification,
    openWindow,
    fetch: scope.fetch,
    api,
  };
}

describe("service worker", () => {
  test("install precaches the offline page and nothing else", async () => {
    const worker = loadWorker();
    await worker.lifecycle("install");
    expect([...worker.stores.keys()]).toEqual(["bwn-offline-v1"]);
    expect([...(worker.stores.get("bwn-offline-v1")?.keys() ?? [])]).toEqual(["/offline.html"]);
    expect(worker.skipWaiting).toHaveBeenCalled();
  });

  test("activate deletes every other cache and claims open windows", async () => {
    const worker = loadWorker({ existingCaches: ["bwn-offline-v1", "old-cache", "workbox-x"] });
    await worker.lifecycle("activate");
    expect([...worker.stores.keys()]).toEqual(["bwn-offline-v1"]);
    expect(worker.claim).toHaveBeenCalled();
  });

  test("a navigation that fails on the network gets the offline page", async () => {
    const worker = loadWorker();
    await worker.lifecycle("install");
    const { response } = await worker.navigate("navigate");
    expect(await response?.text()).toBe("offline page");
  });

  test("a navigation with the offline page missing from the cache still gets a response", async () => {
    const worker = loadWorker();
    expect((await worker.navigate("navigate")).response).toBeInstanceOf(Response);
  });

  test("a proxy failure with the offline page missing passes the proxy's answer through", async () => {
    const worker = loadWorker({
      network: async () => new Response("bad gateway", { status: 502 }),
    });
    const { response } = await worker.navigate("navigate");
    expect(response?.status).toBe(502);
  });

  test.each([502, 503, 504])(
    "a navigation answered %i by a proxy gets the offline page",
    async (status) => {
      const worker = loadWorker({ network: async () => new Response("bad gateway", { status }) });
      await worker.lifecycle("install");
      const { response } = await worker.navigate("navigate");
      expect(await response?.text()).toBe("offline page");
    },
  );

  test.each([200, 404])("a navigation answered %i is passed through untouched", async (status) => {
    const worker = loadWorker({ network: async () => new Response("from server", { status }) });
    await worker.lifecycle("install");
    const { response } = await worker.navigate("navigate");
    expect(response?.status).toBe(status);
    expect(await response?.text()).toBe("from server");
  });

  test.each(["cors", "no-cors", "same-origin"])(
    "non-navigation requests (%s) are never intercepted",
    async (mode) => {
      const worker = loadWorker();
      await worker.lifecycle("install");
      expect((await worker.navigate(mode)).intercepted).toBe(false);
    },
  );

  describe("an app's offline launch", () => {
    const offline = {
      kind: "app" as const,
      cache: "bwn-shell-b1",
      assets: ["/assets/app-1.js", "/assets/app-1.css"],
      index: "/index.html",
    };

    test("install caches the app's assets and index, and activate drops other caches", async () => {
      const worker = loadWorker({ existingCaches: ["bwn-shell-b0"], env: { offline } });
      await worker.lifecycle("install");
      await worker.lifecycle("activate");
      expect([...worker.stores.keys()]).toEqual(["bwn-shell-b1"]);
      expect([...(worker.stores.get("bwn-shell-b1")?.keys() ?? [])].sort()).toEqual(
        ["/assets/app-1.css", "/assets/app-1.js", "/index.html"].sort(),
      );
      expect(worker.skipWaiting).toHaveBeenCalled();
    });

    test("an offline navigation gets the cached app", async () => {
      const worker = loadWorker({ env: { offline } });
      await worker.lifecycle("install");
      const { response } = await worker.navigate("navigate", `${ORIGIN}/w/a.example/inbox`);
      expect(await response?.text()).toBe("cached /index.html");
    });

    test("an online navigation is the network's answer", async () => {
      const worker = loadWorker({
        env: { offline },
        network: async () => new Response("fresh", { status: 200 }),
      });
      await worker.lifecycle("install");
      const { response } = await worker.navigate("navigate");
      expect(await response?.text()).toBe("fresh");
    });

    test("a cached asset is served from the cache, without the network", async () => {
      const worker = loadWorker({ env: { offline } });
      await worker.lifecycle("install");
      const { response } = await worker.navigate("no-cors", `${ORIGIN}/assets/app-1.js`);
      expect(await response?.text()).toBe("cached /assets/app-1.js");
      expect(worker.fetch).not.toHaveBeenCalled();
    });

    test("a workspace worker of an older build still serves the app offline after a newer build's worker dropped its cache", async () => {
      const stores = new Map<string, Map<string, Response>>();
      const family = "bwn-shell-";
      const old = loadWorker({
        stores,
        env: { offline: { ...offline, assets: ["/assets/app-1.js", "/theme-boot.js"], family } },
      });
      await old.lifecycle("install");
      await old.lifecycle("activate");
      // The deploy: the app's worker at / updates first, and its activate drops every other cache.
      const next = loadWorker({
        stores,
        env: {
          offline: {
            ...offline,
            cache: "bwn-shell-b2",
            assets: ["/assets/app-2.js", "/theme-boot.js"],
            family,
          },
        },
      });
      await next.lifecycle("install");
      await next.lifecycle("activate");
      expect([...stores.keys()]).toEqual(["bwn-shell-b2"]);

      // Offline, the old workspace worker serves the newer build's page and its files.
      const page = await old.navigate("navigate", `${ORIGIN}/w/a.example/inbox`);
      expect(await page.response?.text()).toBe("cached /index.html");
      for (const file of ["/assets/app-2.js", "/theme-boot.js"]) {
        const { intercepted, response } = await old.navigate("no-cors", `${ORIGIN}${file}`);
        expect(intercepted).toBe(true);
        expect(await response?.text()).toBe(`cached ${file}`);
      }
      // Still nothing outside the build's files.
      expect((await old.navigate("cors", `${ORIGIN}/api/inbox`)).intercepted).toBe(false);
    });

    test("a worker never serves from another app's caches", async () => {
      const stores = new Map<string, Map<string, Response>>();
      stores.set("other-app", new Map([["/index.html", new Response("other")]]));
      const worker = loadWorker({ stores, env: { offline: { ...offline, family: "bwn-shell-" } } });
      const { response } = await worker.navigate("navigate");
      expect(response?.type).toBe("error");
    });

    test.each([`${ORIGIN}/api/inbox`, "https://other.example/assets/app-1.js"])(
      "a request for %s is never intercepted",
      async (url) => {
        const worker = loadWorker({ env: { offline } });
        await worker.lifecycle("install");
        expect((await worker.navigate("cors", url)).intercepted).toBe(false);
      },
    );
  });

  describe("push", () => {
    const payload = {
      title: "CTO",
      body: "3 new messages",
      tag: "chat:cto:m1",
      key: "chat:cto",
      newestId: "m3",
      url: "/agents/cto/chat?message=m1",
      itemIds: ["i1", "i2"],
    };

    test("a push shows the payload's title, body and tag with the brand icon and badge, and no renotify", async () => {
      const worker = loadWorker();
      await worker.push(JSON.stringify(payload));
      expect(worker.showNotification).toHaveBeenCalledTimes(1);
      const [title, options] = worker.showNotification.mock.calls[0] ?? [];
      expect(title).toBe("CTO");
      expect(options).toEqual({
        body: "3 new messages",
        tag: "chat:cto:m1",
        icon: "/icons/icon-192.png",
        badge: "/icons/badge-96.png",
        data: {
          url: payload.url,
          key: payload.key,
          newestId: "m3",
          itemIds: payload.itemIds,
        },
      });
      for (const absent of ["renotify", "requireInteraction", "actions", "image"])
        expect(Object.keys(options as object)).not.toContain(absent);
    });

    test.each([
      ["isn't JSON", "not json"],
      ["is missing", undefined],
      ["is JSON null", "null"],
    ])("a push whose data %s still shows Brownie / New activity", async (_, data) => {
      const worker = loadWorker();
      await worker.push(data);
      expect(worker.showNotification).toHaveBeenCalledTimes(1);
      const [title, options] = worker.showNotification.mock.calls[0] ?? [];
      expect(title).toBe("Brownie");
      expect(options).toMatchObject({ body: "New activity" });
    });

    test("a payload missing fields still shows a notification", async () => {
      const worker = loadWorker();
      await worker.push(JSON.stringify({ title: "CTO" }));
      const [title, options] = worker.showNotification.mock.calls[0] ?? [];
      expect(title).toBe("CTO");
      expect(options).toMatchObject({ body: "New activity", data: { url: "/", itemIds: [] } });
    });

    test.each([
      ["//evil.example/x"],
      ["/\\evil.example"],
      ["/\t/evil.example"],
      ["https://evil.example/"],
    ])("a payload url of %s falls back to the app root", async (url) => {
      const worker = loadWorker();
      await worker.push(JSON.stringify({ ...payload, url }));
      const [, options] = worker.showNotification.mock.calls[0] ?? [];
      expect(options).toMatchObject({ data: { url: "/" } });
    });

    test("a push closes the same burst's notifications with an older tag, and nothing else", async () => {
      const older = shown("chat:cto:m0", { key: "chat:cto" });
      const same = shown("chat:cto:m1", { key: "chat:cto" });
      const other = shown("chat:bob:m9", { key: "chat:bob" });
      const test = shown("test", { key: "test" });
      const worker = loadWorker({ notifications: [older, same, other, test] });
      await worker.push(JSON.stringify(payload));
      expect(worker.showNotification).toHaveBeenCalledTimes(1);
      expect(older.close).toHaveBeenCalled();
      for (const kept of [same, other, test]) expect(kept.close).not.toHaveBeenCalled();
    });

    test("a push shows the environment's icon when it gives one, keeping the brand badge", async () => {
      const icon = "https://f.example/api/team/icon/abc.png";
      const worker = loadWorker({ env: { icon: async () => icon } });
      await worker.push(JSON.stringify(payload));
      expect(worker.showNotification.mock.calls[0]?.[1]).toMatchObject({
        icon,
        badge: "/icons/badge-96.png",
      });
    });

    test.each([
      ["gives none", async () => null],
      ["fails", () => Promise.reject(new Error("store closed"))],
    ])("a push shows the brand icon when the environment's icon %s", async (_n, icon) => {
      const worker = loadWorker({ env: { icon } });
      await worker.push(JSON.stringify(payload));
      expect(worker.showNotification.mock.calls[0]?.[1]).toMatchObject({
        icon: "/icons/icon-192.png",
      });
    });

    test("an environment icon that never settles still shows the notification, with the brand icon", async () => {
      vi.useFakeTimers();
      try {
        const worker = loadWorker({ env: { icon: () => new Promise<string>(() => {}) } });
        const pushed = worker.push(JSON.stringify(payload));
        await vi.advanceTimersByTimeAsync(ENV_TIMEOUT_MS);
        await pushed;
        expect(worker.showNotification.mock.calls[0]?.[1]).toMatchObject({
          icon: "/icons/icon-192.png",
        });
      } finally {
        vi.useRealTimers();
      }
    });

    test("a failing showNotification is retried with the plain fallback", async () => {
      const worker = loadWorker();
      worker.showNotification.mockRejectedValueOnce(new Error("bad options"));
      await worker.push(JSON.stringify(payload));
      expect(worker.showNotification).toHaveBeenCalledTimes(2);
      expect(worker.showNotification.mock.calls[1]?.[0]).toBe("Brownie");
    });

    test("the title comes from the environment, given the payload's title and team", async () => {
      const title = vi.fn(async (p: { title: string; team: string }) => `${p.team} · ${p.title}`);
      const worker = loadWorker({ env: { title } });
      await worker.push(JSON.stringify({ ...payload, team: "mindmount" }));
      expect(title).toHaveBeenCalledWith({ title: "CTO", team: "mindmount" });
      expect(worker.showNotification.mock.calls[0]?.[0]).toBe("mindmount · CTO");
    });

    test.each([
      ["throws", () => Promise.reject(new Error("store closed"))],
      [
        "throws synchronously",
        () => {
          throw new Error("no store");
        },
      ],
    ])("an environment title that %s still shows the payload's title", async (_, title) => {
      const worker = loadWorker({ env: { title } });
      await worker.push(JSON.stringify(payload));
      expect(worker.showNotification).toHaveBeenCalledTimes(1);
      expect(worker.showNotification.mock.calls[0]?.[0]).toBe("CTO");
    });

    test("an environment title that never settles still shows the payload's title, after a short wait", async () => {
      vi.useFakeTimers();
      try {
        const worker = loadWorker({ env: { title: () => new Promise<string>(() => {}) } });
        const pushed = worker.push(JSON.stringify(payload));
        await vi.advanceTimersByTimeAsync(ENV_TIMEOUT_MS - 1);
        expect(worker.showNotification).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await pushed;
        expect(worker.showNotification).toHaveBeenCalledTimes(1);
        expect(worker.showNotification.mock.calls[0]?.[0]).toBe("CTO");
      } finally {
        vi.useRealTimers();
      }
    });

    test.each([
      [2.7, 2],
      [0, 0],
      [5_000_000, 1_000_000],
    ])("an unread count of %s is handed on as %s", async (sent, handed) => {
      const unread = vi.fn(async (_n: number) => {});
      const worker = loadWorker({ env: { unread } });
      await worker.push(JSON.stringify({ ...payload, unread: sent }));
      expect(unread).toHaveBeenCalledWith(handed);
    });

    test.each([[-1], ["3"], [null], [Number.NaN]])(
      "an unread count of %s is ignored",
      async (sent) => {
        const unread = vi.fn(async (_n: number) => {});
        const worker = loadWorker({ env: { unread } });
        await worker.push(`{"title":"CTO","unread":${JSON.stringify(sent)}}`);
        expect(unread).not.toHaveBeenCalled();
        expect(worker.showNotification).toHaveBeenCalledTimes(1);
      },
    );

    test("a push hands its unread count to the environment", async () => {
      const unread = vi.fn(async (_n: number) => {});
      const worker = loadWorker({ env: { unread } });
      await worker.push(JSON.stringify({ ...payload, unread: 4 }));
      expect(unread).toHaveBeenCalledWith(4);
      expect(worker.showNotification).toHaveBeenCalledTimes(1);
    });

    test("a dismiss hands its unread count to the environment too", async () => {
      const unread = vi.fn(async (_n: number) => {});
      const worker = loadWorker({ env: { unread } });
      await worker.push(JSON.stringify({ type: "dismiss", tags: [], unread: 0 }));
      expect(unread).toHaveBeenCalledWith(0);
    });

    test("a push without a count leaves the environment's unread alone", async () => {
      const unread = vi.fn(async (_n: number) => {});
      const worker = loadWorker({ env: { unread } });
      await worker.push(JSON.stringify(payload));
      expect(unread).not.toHaveBeenCalled();
    });

    test("a failing unread update still shows the notification", async () => {
      const worker = loadWorker({
        env: { unread: () => Promise.reject(new Error("quota")) },
      });
      await worker.push(JSON.stringify({ ...payload, unread: 1 }));
      expect(worker.showNotification).toHaveBeenCalledTimes(1);
      expect(worker.showNotification.mock.calls[0]?.[0]).toBe("CTO");
    });

    test("an unread update that never settles does not hold back the notification", async () => {
      const worker = loadWorker({ env: { unread: () => new Promise<void>(() => {}) } });
      void worker.push(JSON.stringify({ ...payload, unread: 1 }));
      await vi.waitFor(() => expect(worker.showNotification).toHaveBeenCalledTimes(1));
    });

    test("a registration without push shows nothing for a push and reports nothing", async () => {
      const worker = loadWorker({
        env: { push: false },
        subscription: { endpoint: "https://fcm.googleapis.com/x" },
      });
      await worker.lifecycle("activate");
      await worker.push(JSON.stringify(payload));
      expect(worker.showNotification).not.toHaveBeenCalled();
      expect(worker.api).not.toHaveBeenCalled();
    });
  });

  describe("dismiss", () => {
    const reported = (api: ReturnType<typeof loadWorker>["api"]) =>
      api.mock.calls.filter(([url]) => url === "/api/push/dismissable");

    test("activating, or the app asking, reports that this worker handles a dismiss, for its subscription", async () => {
      const worker = loadWorker({
        subscription: { endpoint: "https://fcm.googleapis.com/x" },
        network: async () => new Response(null, { status: 204 }),
      });
      await worker.lifecycle("activate");
      await worker.message({ type: "report-dismissable" });
      await worker.message({ type: "something else" });
      const calls = reported(worker.api);
      expect(calls).toHaveLength(2);
      expect(calls[0]?.[1]).toEqual({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ endpoint: "https://fcm.googleapis.com/x" }),
      });
    });

    test("with no subscription nothing is reported, and a failed report does not fail activation", async () => {
      const none = loadWorker();
      await none.lifecycle("activate");
      expect(reported(none.api)).toEqual([]);
      const failing = loadWorker({ subscription: { endpoint: "https://fcm.googleapis.com/x" } });
      await failing.lifecycle("activate"); // the network rejects
      expect(failing.claim).toHaveBeenCalled();
    });

    const dismiss = (tags: unknown) => JSON.stringify({ type: "dismiss", tags });

    test("a dismiss closes the notifications it names, still showing that newest id, and shows nothing", async () => {
      const named = shown("chat:cto:m1", { key: "chat:cto", newestId: "m3" });
      const newer = shown("task:T-1:i1", { key: "task:T-1", newestId: "i7" }); // grew since: kept
      const legacy = shown("error:ada:i2", { key: "error:ada" }); // shown before newestId existed
      const other = shown("chat:bob:m9", { key: "chat:bob", newestId: "m9" });
      const worker = loadWorker({ notifications: [named, newer, legacy, other] });
      await worker.push(
        dismiss([
          ["chat:cto:m1", "m3"],
          ["task:T-1:i1", "i5"],
          ["error:ada:i2", "i2"],
        ]),
      );
      expect(named.close).toHaveBeenCalled();
      expect(legacy.close).toHaveBeenCalled();
      expect(newer.close).not.toHaveBeenCalled();
      expect(other.close).not.toHaveBeenCalled();
      expect(worker.showNotification).not.toHaveBeenCalled();
    });

    test("a dismiss that matches nothing, or is malformed, shows nothing", async () => {
      const worker = loadWorker({ notifications: [shown("chat:bob:m9", { key: "chat:bob" })] });
      await worker.push(dismiss([["chat:cto:m1", "m3"]]));
      await worker.push(dismiss("nope"));
      await worker.push(dismiss([[1, 2], "x", null]));
      expect(worker.showNotification).not.toHaveBeenCalled();
    });
  });

  describe("a notification closed on this device", () => {
    const endpoint = "https://fcm.googleapis.com/x";
    const data = { url: "/tasks/T-1", key: "task:T-1", newestId: "i3", itemIds: ["i3"] };
    const ok = async () => new Response(null, { status: 204 });
    const reports = (api: ReturnType<typeof loadWorker>["api"]) =>
      api.mock.calls.filter(([url]) => url === "/api/push/closed").map(([, init]) => init);
    const report = (tags: [string, string][]) => ({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ endpoint, tags }),
    });

    test("a click reports it closed for this browser's subscription, so the server sends no dismiss for it", async () => {
      const worker = loadWorker({ network: ok, windows: [], subscription: { endpoint } });
      await worker.click(data, "task:T-1:i1");
      expect(reports(worker.api)).toEqual([report([["task:T-1:i1", "i3"]])]);
      expect(worker.openWindow).toHaveBeenCalledWith("/tasks/T-1");
    });

    test("a swipe reports it closed too", async () => {
      const worker = loadWorker({ network: ok, subscription: { endpoint } });
      await worker.closeByUser("task:T-1:i1", data);
      expect(reports(worker.api)).toEqual([report([["task:T-1:i1", "i3"]])]);
    });

    test.each([
      ["the test notification", "test", { ...data, key: "test", newestId: "test" }],
      ["the fallback (no burst key)", "", { url: "/", key: "", newestId: "", itemIds: [] }],
      ["one without data", "task:T-1:i1", null],
    ])("closing %s reports nothing", async (_n, tag, d) => {
      const worker = loadWorker({ network: ok, windows: [], subscription: { endpoint } });
      await worker.closeByUser(tag, d);
      await worker.click(d, tag);
      expect(reports(worker.api)).toEqual([]);
    });

    test("with no subscription nothing is reported; a failing report still opens the click's page", async () => {
      const none = loadWorker({ network: ok, windows: [] });
      await none.closeByUser("task:T-1:i1", data);
      expect(reports(none.api)).toEqual([]);
      const failing = loadWorker({ windows: [], subscription: { endpoint } }); // the network rejects
      await failing.click(data, "task:T-1:i1");
      expect(failing.openWindow).toHaveBeenCalledWith("/tasks/T-1");
    });

    test("a click in a workspace that is gone reports nothing", async () => {
      const worker = loadWorker({
        network: ok,
        windows: [],
        subscription: { endpoint },
        env: { base: "/w/a.example", exists: async () => false },
      });
      await worker.click(data, "task:T-1:i1");
      expect(worker.api).not.toHaveBeenCalled();
    });

    test("a registration without push listens for no close", async () => {
      const worker = loadWorker({ network: ok, subscription: { endpoint }, env: { push: false } });
      await worker.closeByUser("task:T-1:i1", data);
      expect(worker.api).not.toHaveBeenCalled();
    });
  });

  describe("notification click", () => {
    const data = { url: "/agents/cto/chat?message=m1", key: "chat:cto", itemIds: ["i1", "i2"] };
    const ok = async () => new Response("{}");

    test("clicking closes the notification, marks its items read, focuses an existing window and routes it", async () => {
      const win = fakeClient(`${ORIGIN}/inbox`);
      const worker = loadWorker({
        network: ok,
        windows: [fakeClient("https://other.example/"), win],
      });
      const { close } = await worker.click(data);
      expect(close).toHaveBeenCalled();
      expect(worker.api).toHaveBeenCalledTimes(2);
      for (const id of data.itemIds)
        expect(worker.api).toHaveBeenCalledWith(`/api/inbox/${id}/read`, { method: "POST" });
      expect(win.focus).toHaveBeenCalled();
      expect(win.postMessage).toHaveBeenCalledWith({ type: "open", url: data.url });
      expect(worker.openWindow).not.toHaveBeenCalled();
    });

    test("clicking with no window open opens one at the url", async () => {
      const worker = loadWorker({ network: ok, windows: [] });
      await worker.click(data);
      expect(worker.openWindow).toHaveBeenCalledWith(data.url);
    });

    test("a failed read request does not stop the window from opening", async () => {
      const worker = loadWorker({ windows: [] });
      await worker.click(data);
      expect(worker.openWindow).toHaveBeenCalledWith(data.url);
    });

    test.each([["//evil.example/x"], ["/\\evil.example"], ["/\t/evil.example"]])(
      "a click carrying %s opens the app root instead",
      async (url) => {
        const win = fakeClient(`${ORIGIN}/inbox`);
        const worker = loadWorker({ network: ok, windows: [win] });
        await worker.click({ ...data, url });
        expect(win.postMessage).toHaveBeenCalledWith({ type: "open", url: "/" });
        const none = loadWorker({ network: ok, windows: [] });
        await none.click({ ...data, url });
        expect(none.openWindow).toHaveBeenCalledWith("/");
      },
    );

    test("a click without data opens the app root", async () => {
      const worker = loadWorker({ network: ok, windows: [] });
      await worker.click(undefined);
      expect(worker.openWindow).toHaveBeenCalledWith("/");
      expect(worker.api).not.toHaveBeenCalled();
    });

    test("the API goes through the environment", async () => {
      const worker = loadWorker({ network: ok, windows: [] });
      await worker.click({ ...data, itemIds: ["x"] });
      expect(worker.api).toHaveBeenCalledWith("/api/inbox/x/read", { method: "POST" });
      expect(worker.fetch).not.toHaveBeenCalled();
    });

    test("an id is escaped into the read path", async () => {
      const worker = loadWorker({ network: ok, windows: [] });
      await worker.click({ ...data, itemIds: ["a/../b"] });
      expect(worker.api).toHaveBeenCalledWith("/api/inbox/a%2F..%2Fb/read", { method: "POST" });
    });

    test("a refused read (an expired token) does not stop the click", async () => {
      const worker = loadWorker({ network: async () => new Response(null, { status: 401 }) });
      await worker.click(data);
      expect(worker.openWindow).toHaveBeenCalledWith(data.url);
    });

    describe("when the workspace is gone (removed while offline)", () => {
      const base = "/w/a.example";
      const gone = async () => false;

      test("a push still shows a notification", async () => {
        const worker = loadWorker({ env: { base, exists: gone } });
        await worker.push(JSON.stringify({ title: "CTO", url: "/tasks/T-1" }));
        expect(worker.showNotification).toHaveBeenCalledTimes(1);
      });

      test("a click opens the app's root and marks nothing read", async () => {
        const worker = loadWorker({ network: ok, windows: [], env: { base, exists: gone } });
        await worker.click({ ...data, url: "/tasks/T-1" });
        expect(worker.openWindow).toHaveBeenCalledWith("/");
        expect(worker.api).not.toHaveBeenCalled();
      });

      test("an open window is routed to the environment's fallback", async () => {
        const win = fakeClient(`${ORIGIN}/w/b.example/inbox`);
        const worker = loadWorker({
          network: ok,
          windows: [win],
          env: { base, exists: gone, fallbackUrl: async () => "/w/b.example/" },
        });
        await worker.click({ ...data, url: "/tasks/T-1" });
        expect(win.postMessage).toHaveBeenCalledWith({ type: "open", url: "/w/b.example/" });
        expect(worker.api).not.toHaveBeenCalled();
      });

      test("a check that fails counts as gone", async () => {
        const worker = loadWorker({
          network: ok,
          windows: [],
          env: { base, exists: () => Promise.reject(new Error("store closed")) },
        });
        await worker.click({ ...data, url: "/tasks/T-1" });
        expect(worker.openWindow).toHaveBeenCalledWith("/");
        expect(worker.api).not.toHaveBeenCalled();
      });

      test("a check that never settles opens the workspace's own page after a short wait, and marks nothing read", async () => {
        vi.useFakeTimers();
        try {
          const worker = loadWorker({
            network: ok,
            windows: [],
            env: { base, exists: () => new Promise<boolean>(() => {}) },
          });
          const clicked = worker.click({ ...data, url: "/tasks/T-1" });
          await vi.advanceTimersByTimeAsync(EXISTS_TIMEOUT_MS - 1);
          expect(worker.openWindow).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
          await clicked;
          expect(worker.openWindow).toHaveBeenCalledWith("/w/a.example/tasks/T-1");
          expect(worker.api).not.toHaveBeenCalled();
        } finally {
          vi.useRealTimers();
        }
      });

      test("a workspace that is still there opens its page and marks read", async () => {
        const worker = loadWorker({
          network: ok,
          windows: [],
          env: { base, exists: async () => true },
        });
        await worker.click({ ...data, url: "/tasks/T-1" });
        expect(worker.openWindow).toHaveBeenCalledWith("/w/a.example/tasks/T-1");
        expect(worker.api).toHaveBeenCalledTimes(2);
      });
    });

    describe("under a base path", () => {
      const base = "/w/a.example";

      test("a click URL is prefixed with the base", async () => {
        const worker = loadWorker({ network: ok, windows: [], env: { base } });
        await worker.click({ ...data, url: "/tasks/T-1" });
        expect(worker.openWindow).toHaveBeenCalledWith("/w/a.example/tasks/T-1");
      });

      test("an existing window is routed to the prefixed URL", async () => {
        const win = fakeClient(`${ORIGIN}/w/b.example/inbox`);
        const worker = loadWorker({ network: ok, windows: [win], env: { base } });
        await worker.click({ ...data, url: "/tasks/T-1" });
        expect(win.postMessage).toHaveBeenCalledWith({
          type: "open",
          url: "/w/a.example/tasks/T-1",
        });
      });

      test.each([["//evil.example/x"], ["/\\evil.example"], ["/\t/evil.example"], [undefined]])(
        "a refused click URL (%s) opens the base's root, never another origin",
        async (url) => {
          const worker = loadWorker({ network: ok, windows: [], env: { base } });
          await worker.click({ ...data, url });
          expect(worker.openWindow).toHaveBeenCalledWith("/w/a.example/");
        },
      );

      test.each([
        ["/../b.example/settings"],
        ["/%2e%2e/b.example/x"],
        ["/%2E%2e/b.example/x"],
        ["/x/.."],
        ["/./b"],
        ["/x/%2e/y"],
        ["/x%2f..%2fb.example"],
        ["/x%5c..%5cb.example"],
        ["/x\\..\\b.example"],
      ])(
        "a click URL with a dot segment or an encoded slash (%s) opens the base's root",
        async (url) => {
          const worker = loadWorker({ network: ok, windows: [], env: { base } });
          await worker.click({ ...data, url });
          expect(worker.openWindow).toHaveBeenCalledWith("/w/a.example/");
        },
      );

      test.each([["/files/a..b"], ["/s?q=../x"], ["/s#../x"], ["/s?p=%2F"]])(
        "a path with dots inside a segment, or after its query, is kept (%s)",
        async (url) => {
          const worker = loadWorker({ network: ok, windows: [], env: { base } });
          await worker.click({ ...data, url });
          expect(worker.openWindow).toHaveBeenCalledWith(`/w/a.example${url}`);
        },
      );

      test("a refused click URL goes to the environment's fallback, as given", async () => {
        const worker = loadWorker({
          network: ok,
          windows: [],
          env: { base, fallbackUrl: async () => "/" },
        });
        await worker.click({ ...data, url: "//evil.example/x" });
        expect(worker.openWindow).toHaveBeenCalledWith("/");
      });

      test.each([
        ["throws", async () => Promise.reject(new Error("store closed"))],
        ["is another origin", async () => "//evil.example/"],
      ])("a fallback that %s opens the app root", async (_, fallbackUrl) => {
        const worker = loadWorker({ network: ok, windows: [], env: { base, fallbackUrl } });
        await worker.click({ ...data, url: "//evil.example/x" });
        expect(worker.openWindow).toHaveBeenCalledWith("/");
      });
    });
  });
});
