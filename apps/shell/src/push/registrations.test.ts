import { beforeEach, describe, expect, test, vi } from "vitest";
import { openStore, type Workspace } from "~/lib/store.ts";
import { setBadgeFromStore } from "./badge.ts";
import {
  refreshWorkspaces,
  registerApp,
  registerWorkspace,
  scopeHost,
  unregisterWorkspace,
  WORKER_URL,
} from "./registrations.ts";

const ORIGIN = window.location.origin;

type FakeWorker = {
  state: string;
  listeners: (() => void)[];
  addEventListener: (type: string, fn: () => void) => void;
};

function fakeWorker(state: string): FakeWorker {
  const w: FakeWorker = {
    state,
    listeners: [],
    addEventListener: (type, fn) => {
      if (type === "statechange") w.listeners.push(fn);
    },
  };
  return w;
}

const setState = (w: FakeWorker, state: string) => {
  w.state = state;
  for (const fn of w.listeners) fn();
};

type FakeRegistration = {
  scope: string;
  active: FakeWorker | null;
  installing: FakeWorker | null;
  waiting: FakeWorker | null;
  unregister: ReturnType<typeof vi.fn>;
  pushManager: { subscribe: ReturnType<typeof vi.fn> };
};

/** A ServiceWorkerContainer whose `ready` throws: a page outside a scope must never wait on it. */
function fakeContainer(opts: { activate?: "at-once" | "later" } = {}) {
  const registrations = new Map<string, FakeRegistration>();
  const register = vi.fn(async (_url: string, options: { scope: string }) => {
    const scope = new URL(options.scope, ORIGIN).href;
    const installing = fakeWorker("installing");
    const reg: FakeRegistration = registrations.get(scope) ?? {
      scope,
      active: null,
      installing: null,
      waiting: null,
      unregister: vi.fn(async () => registrations.delete(scope)),
      pushManager: { subscribe: vi.fn() },
    };
    if (opts.activate === "later") reg.installing = installing;
    else reg.active = fakeWorker("activated");
    registrations.set(scope, reg);
    return reg;
  });
  // Like the browser's: the registration whose scope is the longest prefix of the URL.
  const getRegistration = vi.fn(async (url: string) => {
    const href = new URL(url, ORIGIN).href;
    const match = [...registrations.keys()]
      .filter((scope) => href.startsWith(scope))
      .sort((a, b) => b.length - a.length)[0];
    return match ? registrations.get(match) : undefined;
  });
  const container = {
    register,
    getRegistration,
    get ready(): Promise<never> {
      throw new Error("navigator.serviceWorker.ready never resolves outside the scope");
    },
  };
  return { container: container as unknown as ServiceWorkerContainer, registrations, register };
}

describe("a registration's scope", () => {
  test.each([
    ["https://web.runbrownie.com/w/a.example/", "a.example"],
    ["http://localhost:5174/w/localhost:3259/", "localhost:3259"],
    ["https://web.runbrownie.com/", null],
    ["https://web.runbrownie.com/w/", null],
    ["https://web.runbrownie.com/w/a.example/x/", null],
    ["https://web.runbrownie.com/w/a%2Fb/", null],
    ["not a url", null],
  ])("a workspace worker reads its host from its scope: %s → %s", (scope, host) => {
    expect(scopeHost(scope)).toBe(host);
  });
});

describe("a new build's start", () => {
  const ws = (host: string, pushSubscriptionId: string | null = null) =>
    ({ host, pushSubscriptionId }) as Pick<Workspace, "host" | "pushSubscriptionId">;

  test("re-registers each workspace that has a worker or a subscription, so its worker is this build's", async () => {
    const { container, register } = fakeContainer();
    await registerWorkspace("a.example", container); // its worker is an older build's
    register.mockClear();
    await refreshWorkspaces(
      [ws("a.example"), ws("b.example", "sub-b"), ws("c.example")],
      container,
    );
    expect(register.mock.calls).toEqual([
      [WORKER_URL, { scope: "/w/a.example/", updateViaCache: "none" }],
      [WORKER_URL, { scope: "/w/b.example/", updateViaCache: "none" }],
    ]);
  });

  test("never waits for a worker, and a refused registration stops nothing", async () => {
    const { container, register } = fakeContainer({ activate: "later" });
    register.mockRejectedValueOnce(new Error("refused"));
    await expect(
      refreshWorkspaces([ws("a.example", "sub-a"), ws("b.example", "sub-b")], container),
    ).resolves.toBeUndefined();
    expect(register).toHaveBeenCalledTimes(2);
  });
});

describe("registrations", () => {
  test("the app registers the one worker script at / and never subscribes to push", async () => {
    const { container, register, registrations } = fakeContainer();
    await registerApp(container);
    expect(register).toHaveBeenCalledWith(WORKER_URL, { scope: "/", updateViaCache: "none" });
    expect(WORKER_URL).toMatch(/^\/sw\.js\?v=[\w.-]+$/);
    const app = registrations.get(`${ORIGIN}/`);
    expect(app?.pushManager.subscribe).not.toHaveBeenCalled();
  });

  test("under Trusted Types the script URL goes through the shell's policy, which passes only the worker script", async () => {
    const made: { name: string; createScriptURL: (u: string) => string }[] = [];
    vi.stubGlobal("trustedTypes", {
      createPolicy: (name: string, rules: { createScriptURL: (u: string) => string }) => {
        made.push({ name, ...rules });
        return { createScriptURL: (u: string) => ({ trusted: rules.createScriptURL(u) }) };
      },
    });
    try {
      const { container, register } = fakeContainer();
      await registerApp(container);
      await registerWorkspace("a.example", container);
      expect(register.mock.calls.map(([url]) => url)).toEqual([
        { trusted: WORKER_URL },
        { trusted: WORKER_URL },
      ]);
      expect(made.map((p) => p.name)).toEqual(["brownie-sw"]);
      const rule = made[0]?.createScriptURL as (u: string) => string;
      for (const other of ["/sw.js", "/evil.js", `https://evil.example${WORKER_URL}`])
        expect(() => rule(other)).toThrow();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("a workspace registers the same script under /w/<host>/ and resolves once its worker is active", async () => {
    const { container, register, registrations } = fakeContainer({ activate: "later" });
    let resolved = false;
    const pending = registerWorkspace("a.example", container).then((r) => {
      resolved = true;
      return r;
    });
    await vi.waitFor(() => expect(register).toHaveBeenCalled());
    expect(register).toHaveBeenCalledWith(WORKER_URL, {
      scope: "/w/a.example/",
      updateViaCache: "none",
    });
    const reg = registrations.get(`${ORIGIN}/w/a.example/`) as FakeRegistration;
    const worker = reg.installing as FakeWorker;
    setState(worker, "installed");
    await Promise.resolve();
    expect(resolved).toBe(false);
    reg.active = worker;
    setState(worker, "activated");
    expect(await pending).toBe(reg);
  });

  test("a workspace whose worker is already active resolves at once", async () => {
    const { container } = fakeContainer();
    const reg = await registerWorkspace("a.example", container);
    expect(reg.active).not.toBeNull();
  });

  test("a worker that turns redundant fails the registration", async () => {
    const { container, registrations } = fakeContainer({ activate: "later" });
    const pending = registerWorkspace("a.example", container);
    await vi.waitFor(() => expect(registrations.size).toBe(1));
    const reg = registrations.get(`${ORIGIN}/w/a.example/`) as FakeRegistration;
    setState(reg.installing as FakeWorker, "redundant");
    await expect(pending).rejects.toThrow();
  });

  test.each([["a/b"], [""], ["a.example?x"], ["../x"]])(
    "a host that isn't one (%s) registers nothing",
    async (host) => {
      const { container, register } = fakeContainer();
      await expect(registerWorkspace(host, container)).rejects.toThrow();
      expect(register).not.toHaveBeenCalled();
    },
  );

  test("removing a workspace unregisters its worker, and only its own", async () => {
    const { container, registrations } = fakeContainer();
    await registerApp(container);
    await registerWorkspace("a.example", container);
    await registerWorkspace("b.example", container);
    const a = registrations.get(`${ORIGIN}/w/a.example/`) as FakeRegistration;
    await unregisterWorkspace("a.example", container);
    expect(a.unregister).toHaveBeenCalled();
    expect([...registrations.keys()].sort()).toEqual([`${ORIGIN}/`, `${ORIGIN}/w/b.example/`]);
    // Again, with no registration of its own: the app's (whose scope covers it) is left alone.
    await unregisterWorkspace("a.example", container);
    expect([...registrations.keys()].sort()).toEqual([`${ORIGIN}/`, `${ORIGIN}/w/b.example/`]);
  });
});

function workspace(host: string, patch: Partial<Workspace> = {}): Workspace {
  return {
    host,
    origin: `https://${host}`,
    name: host,
    iconUrl: null,
    order: 0,
    muted: false,
    token: "t",
    pushSubscriptionId: null,
    contract: { version: 1, min: 1 },
    lastPath: "/",
    lastSeen: "2026-12-16T00:00:00.000Z",
    ...patch,
  };
}

describe("the badge", () => {
  beforeEach(async () => {
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.deleteDatabase("brownie-shell");
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  });

  const badgeApi = () => ({
    setAppBadge: vi.fn(async (_n?: number) => {}),
    clearAppBadge: vi.fn(async () => {}),
  });

  test("the badge is the sum over stored workspaces that aren't muted", async () => {
    const store = await openStore();
    await store.put(workspace("a.example"));
    await store.put(workspace("b.example", { muted: true }));
    await store.put(workspace("c.example"));
    await store.setUnread("a.example", 2);
    await store.setUnread("b.example", 5);
    await store.setUnread("c.example", 1);
    await store.setUnread("gone.example", 9);
    const nav = badgeApi();
    await setBadgeFromStore(store, nav);
    expect(nav.setAppBadge).toHaveBeenCalledWith(3);
  });

  test("nothing unread clears the badge", async () => {
    const store = await openStore();
    await store.put(workspace("a.example"));
    await store.setUnread("a.example", 0);
    const nav = badgeApi();
    await setBadgeFromStore(store, nav);
    expect(nav.clearAppBadge).toHaveBeenCalled();
    expect(nav.setAppBadge).not.toHaveBeenCalled();
  });

  test("a browser without the badge API is left alone", async () => {
    const store = await openStore();
    await expect(setBadgeFromStore(store, {})).resolves.toBeUndefined();
  });
});
