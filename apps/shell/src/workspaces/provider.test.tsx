import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ComponentProps, use } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { AddResult } from "~/lib/add-checks.ts";
import { openStore, type Store, type Workspace } from "~/lib/store.ts";
import { fakeBrowser, fakeServers } from "~/push/fake-push.ts";
import { createShellRouter } from "~/router.tsx";
import { WorkspacesContext, type WorkspacesContextValue, WorkspacesProvider } from "./provider.tsx";

const SHELL_ORIGIN = "https://web.runbrownie.com";

function workspace(host: string, order: number, patch: Partial<Workspace> = {}): Workspace {
  return {
    host,
    origin: `https://${host}`,
    name: `Team ${host}`,
    iconUrl: null,
    order,
    muted: false,
    token: null,
    pushSubscriptionId: null,
    contract: { version: 1, min: 1 },
    lastPath: "/",
    lastSeen: "2026-12-16T00:00:00.000Z",
    ...patch,
  };
}

const info = {
  contract: { version: 1, min: 1 },
  server: { version: "1.4.0" },
  origin: "https://a.example",
  team: { name: "Team A", iconUrl: "https://a.example/icon.png", maskableIconUrl: null },
  push: { key: "k" },
  allowed: true,
  apps: { origins: [] },
};
const passed: Extract<AddResult, { ok: true }> = {
  ok: true,
  host: "a.example",
  origin: "https://a.example",
  info,
  v: 1,
};

beforeEach(async () => {
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase("brownie-shell");
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type CtxBox = { current: WorkspacesContextValue | null };

/** Hands the test the context value, so it can call the actions as a component would. */
function Capture({ into }: { into: CtxBox }) {
  into.current = use(WorkspacesContext);
  return null;
}

type ProviderProps = Partial<Omit<ComponentProps<typeof WorkspacesProvider>, "children">>;

async function setup(url: string, list: Workspace[] = [], props: ProviderProps = {}) {
  const store = await openStore();
  for (const w of list) await store.put(w);
  return { store, ...(await mount(store, url, list, props)) };
}

/** Renders the provider over an existing store, as main.tsx does on a load (the initial list read first). */
async function mount(store: Store, url: string, initial: Workspace[], props: ProviderProps = {}) {
  const history = createMemoryHistory({ initialEntries: [url] });
  const router = createShellRouter(store, { history });
  const ctx: CtxBox = { current: null };
  const view = render(
    <WorkspacesProvider
      store={store}
      router={router}
      initial={initial}
      shellOrigin={SHELL_ORIGIN}
      {...props}
    >
      <Capture into={ctx} />
      <RouterProvider router={router} />
    </WorkspacesProvider>,
  );
  await act(() => router.load());
  const value = () => {
    if (!ctx.current) throw new Error("no context");
    return ctx.current;
  };
  return { history, router, value, unmount: view.unmount };
}

/** A message from the Team A frame's own window and origin. */
function fromFrameA(type: string, payload: object = {}) {
  const source = (screen.getByTitle("Team A") as HTMLIFrameElement).contentWindow;
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { brownie: "shell", v: 1, type, ...payload },
        origin: "https://a.example",
        source,
      }),
    );
  });
}

const SPEC_FIELDS = [
  "host",
  "origin",
  "name",
  "iconUrl",
  "order",
  "muted",
  "token",
  "pushSubscriptionId",
  "contract",
  "lastPath",
  "lastSeen",
].sort();

describe("adding a workspace", () => {
  test("add opens the pending workspace in place of the add page and stores nothing", async () => {
    const { store, history, value } = await setup("/add", [workspace("b.example", 4)]);
    const length = history.length;
    await act(() => value().actions.add(passed));
    expect(await store.get("a.example")).toBeUndefined();
    expect(value().state.pending).toEqual({
      host: "a.example",
      origin: "https://a.example",
      name: "Team A",
      iconUrl: "https://a.example/icon.png",
      order: 5,
      muted: false,
      token: null,
      pushSubscriptionId: null,
      contract: { version: 1, min: 1 },
      lastPath: "/",
      lastSeen: expect.any(String),
    });
    expect(history.location.href).toBe("/w/a.example/");
    expect(history.length).toBe(length);
    // Not in the rail's list until it signs in.
    expect(value().state.workspaces.map((w) => w.host)).toEqual(["b.example"]);
    expect(value().state.current).toBe("a.example");
    expect(value().state.status["a.example"]).toBe("pending-add");
    expect(screen.getByTitle("Team A")).toBeInTheDocument();
  });

  test("an add that never signs in leaves nothing stored after reload", async () => {
    const { store, value, unmount } = await setup("/add");
    await act(() => value().actions.add(passed));
    fromFrameA("ready", { contract: { version: 1, min: 1 } });
    fromFrameA("signed-out");
    expect(await store.list()).toEqual([]);
    unmount();
    // The reload: main.tsx reads the stored list, and the pending add's URL names nothing.
    const initial = await store.list();
    const again = await mount(store, "/w/a.example/", initial);
    expect(await store.list()).toEqual([]);
    expect(again.value().state.pending).toBeNull();
    expect(await screen.findByRole("heading", { name: "Nothing here yet" })).toBeInTheDocument();
  });

  test("signed-in persists the pending workspace exactly once with the token", async () => {
    const { store, value } = await setup("/add", [workspace("b.example", 4)]);
    await act(() => value().actions.add(passed));
    const put = vi.spyOn(store, "put");
    fromFrameA("ready", { contract: { version: 1, min: 1 } });
    fromFrameA("signed-in", { token: "fresh" });
    fromFrameA("signed-in", { token: "fresh" });
    await waitFor(async () => expect((await store.get("a.example"))?.token).toBe("fresh"));
    expect(put).toHaveBeenCalledTimes(1);
    const saved = await store.get("a.example");
    expect(Object.keys(saved ?? {}).sort()).toEqual(SPEC_FIELDS);
    expect(saved).toMatchObject({ host: "a.example", name: "Team A", order: 5, token: "fresh" });
    expect(new Date(saved?.lastSeen ?? "").toISOString()).toBe(saved?.lastSeen);
    expect(value().state.pending).toBeNull();
    expect(value().state.workspaces.map((w) => w.host)).toEqual(["b.example", "a.example"]);
    expect(value().state.status["a.example"]).toBe("ready");
    expect(value().state.current).toBe("a.example");
  });

  test("a signed-out from the pending frame keeps it pending, over its sign-in page", async () => {
    const { store, value } = await setup("/add");
    await act(() => value().actions.add(passed));
    fromFrameA("ready", { contract: { version: 1, min: 1 } });
    fromFrameA("signed-out");
    await act(async () => {});
    expect(value().state.pending?.host).toBe("a.example");
    expect(value().state.status["a.example"]).toBe("pending-add");
    expect(value().state.current).toBe("a.example");
    expect(await store.list()).toEqual([]);
  });

  test("leaving the pending workspace discards it", async () => {
    const { store, history, value } = await setup("/add", [workspace("b.example", 4)]);
    await act(() => value().actions.add(passed));
    act(() => value().actions.open("b.example"));
    expect(history.location.pathname).toBe("/w/b.example/");
    expect(value().state.pending).toBeNull();
    expect(screen.queryByTitle("Team A")).toBeNull();
    expect(value().state.status["a.example"]).toBeUndefined();
    // Back to its URL names nothing now.
    act(() => history.back());
    await waitFor(() => expect(history.location.pathname).toBe("/w/a.example/"));
    expect(value().state.current).toBeNull();
    expect(await store.list()).toEqual([workspace("b.example", 4)]);
  });

  test("cancelPending discards it and leaves its URL", async () => {
    const { store, history, value } = await setup("/add");
    await act(() => value().actions.add(passed));
    await act(async () => value().actions.cancelPending());
    expect(value().state.pending).toBeNull();
    expect(await store.list()).toEqual([]);
    expect(
      await screen.findByRole("heading", { name: "Add your Brownie server" }),
    ).toBeInTheDocument();
    expect(history.location.pathname).toBe("/");
  });

  test("a token handed to add (a claimed invite) stores the full record at once", async () => {
    const { store, value } = await setup("/");
    await act(() => value().actions.add(passed, "tok"));
    const saved = await store.get("a.example");
    expect(saved?.token).toBe("tok");
    expect(Object.keys(saved ?? {}).sort()).toEqual(SPEC_FIELDS);
    expect(value().state.pending).toBeNull();
    expect(value().state.workspaces.map((w) => w.host)).toEqual(["a.example"]);
  });

  test("a passing check on the add page opens the workspace, stored only once it signs in", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () => Response.json(info)),
    );
    const { store, history } = await setup("/add");
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Server address"), "a.example");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(history.location.href).toBe("/w/a.example/"));
    expect(screen.getByTitle("Team A")).toBeInTheDocument();
    expect(await store.get("a.example")).toBeUndefined();
  });

  test("a store that refuses is the storage failure, and nothing opens", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () => Response.json(info)),
    );
    const { store, history } = await setup("/add");
    vi.spyOn(store, "nextOrder").mockRejectedValue(new DOMException("blocked", "UnknownError"));
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Server address"), "a.example");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(history.location.href).toBe("/add");
  });
});

describe("the index", () => {
  test("/ opens the first workspace at its last path, exactly as stored", async () => {
    const { history } = await setup("/", [
      workspace("b.example", 1),
      workspace("a.example", 0, { lastPath: "/s?q=a%20b#h" }),
    ]);
    await waitFor(() => expect(history.location.href).toBe("/w/a.example/s?q=a%20b#h"));
    expect(screen.getByTitle("Team a.example").getAttribute("src")).toBe(
      `https://a.example/s?q=a%20b&embed=${encodeURIComponent(SHELL_ORIGIN)}&v=1#h`,
    );
  });

  test("/ with no workspaces is first run", async () => {
    await setup("/");
    expect(
      await screen.findByRole("heading", { name: "Add your Brownie server" }),
    ).toBeInTheDocument();
  });
});

describe("the other actions", () => {
  test("remove deletes the record and leaves its URL", async () => {
    const { store, history, value } = await setup("/w/a.example/", [
      workspace("a.example", 0),
      workspace("b.example", 1),
    ]);
    await act(() => value().actions.remove("a.example"));
    expect(await store.get("a.example")).toBeUndefined();
    await waitFor(() => expect(history.location.pathname).toBe("/w/b.example/"));
    expect(screen.queryByTitle("Team a.example")).toBeNull();
  });

  test("a route during remove doesn't store the record again", async () => {
    const { store, value } = await setup("/w/a.example/", [
      workspace("a.example", 0, { token: "t" }),
      workspace("b.example", 1),
    ]);
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () => new Response(null)),
    );
    const source = (screen.getByTitle("Team a.example") as HTMLIFrameElement).contentWindow;
    const removed = value().actions.remove("a.example");
    for (const [type, payload] of [
      ["route", { path: "/later" }],
      ["signed-in", { token: "t2" }],
    ] as const) {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { brownie: "shell", v: 1, type, ...payload },
          origin: "https://a.example",
          source,
        }),
      );
    }
    await act(() => removed);
    await act(async () => {});
    expect(await store.get("a.example")).toBeUndefined();
  });

  test("move swaps the order with the neighbour", async () => {
    const { store, value } = await setup("/w/a.example/", [
      workspace("a.example", 0),
      workspace("b.example", 1),
    ]);
    await act(() => value().actions.move("a.example", 1));
    expect(value().state.workspaces.map((w) => w.host)).toEqual(["b.example", "a.example"]);
    expect((await store.list()).map((w) => w.host)).toEqual(["b.example", "a.example"]);
    // Past either end is nothing.
    await act(() => value().actions.move("a.example", 1));
    expect((await store.list()).map((w) => w.host)).toEqual(["b.example", "a.example"]);
  });

  test("setMuted and signOut are stored", async () => {
    // signOut ends the session on the server too (frames/token-flow.test.tsx); the network is faked here.
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () => new Response(null)),
    );
    const { store, value } = await setup("/w/a.example/", [
      workspace("a.example", 0, { token: "t" }),
    ]);
    await act(() => value().actions.setMuted("a.example", true));
    await act(() => value().actions.signOut("a.example"));
    expect(await store.get("a.example")).toMatchObject({ muted: true, token: null });
  });

  test("a frame that has just mounted is loading", async () => {
    const { value } = await setup("/w/a.example/", [workspace("a.example", 0)]);
    expect(value().state.status).toEqual({ "a.example": "loading" });
    expect(value().state.live).toEqual(["a.example"]);
  });
});

describe("push per workspace", () => {
  /** A browser with service workers and the permission granted, and servers that each answer with their own key. */
  async function pushSetup(url: string, list: Workspace[], device: boolean) {
    const browser = fakeBrowser();
    browser.state.permission = "granted";
    const servers = fakeServers(browser.log);
    const discover = vi.fn(async (origin: string) => ({
      kind: "ok" as const,
      info: { ...info, origin, push: { key: origin.includes("a.example") ? "AQID" : "BAUG" } },
    }));
    const store = await openStore();
    for (const w of list) await store.put(w);
    await store.setApp({ notifyDevice: device });
    const mounted = await mount(store, url, list, {
      fetch: servers.fetch,
      discover,
      push: { container: () => browser.container, permission: () => browser.state.permission },
    });
    return { store, browser, servers, ...mounted };
  }

  test("a workspace that signs in while notifications are on subscribes silently, with its own key", async () => {
    const { store, browser, servers, value } = await pushSetup("/add", [], true);
    await act(() => value().actions.add(passed));
    fromFrameA("ready", { contract: { version: 1, min: 1 } });
    fromFrameA("signed-in", { token: "fresh" });
    await waitFor(async () =>
      expect((await store.get("a.example"))?.pushSubscriptionId).toBe("sub-a.example"),
    );
    expect(browser.subs.get("a.example")?.key).toEqual(new Uint8Array([1, 2, 3]));
    const post = servers.calls.find((c) => c.url.endsWith("/api/push/subscriptions"));
    expect(post?.url).toBe("https://a.example/api/push/subscriptions");
    expect(post?.headers.authorization).toBe("Bearer fresh");
    await waitFor(() => expect(value().state.push["a.example"]).toBe("on"));
  });

  test("a workspace that signs in while notifications are off is not subscribed", async () => {
    const { store, browser, value } = await pushSetup("/add", [], false);
    await act(() => value().actions.add(passed));
    fromFrameA("ready", { contract: { version: 1, min: 1 } });
    fromFrameA("signed-in", { token: "fresh" });
    await waitFor(async () => expect((await store.get("a.example"))?.token).toBe("fresh"));
    await act(async () => {});
    expect(browser.log.filter((l) => l.startsWith("subscribe"))).toEqual([]);
  });

  test("muting removes the subscription and unmuting makes it again", async () => {
    const a = workspace("a.example", 0, { token: "tok" });
    const { store, browser, servers, value } = await pushSetup("/w/a.example/", [a], true);
    await act(() => value().actions.notifications.prepare());
    await act(async () => {
      await value().actions.notifications.turnOn();
    });
    expect((await store.get("a.example"))?.pushSubscriptionId).toBe("sub-a.example");
    expect(value().state.notifyDevice).toBe(true);

    await act(() => value().actions.setMuted("a.example", true));
    expect(servers.calls.some((c) => c.method === "DELETE")).toBe(true);
    expect(browser.subs.has("a.example")).toBe(false);
    expect(await store.get("a.example")).toMatchObject({ muted: true, pushSubscriptionId: null });
    expect(value().state.push["a.example"]).toBe("muted");

    await act(() => value().actions.setMuted("a.example", false));
    expect(browser.subs.has("a.example")).toBe(true);
    expect(await store.get("a.example")).toMatchObject({
      muted: false,
      pushSubscriptionId: "sub-a.example",
    });
  });

  test("removing a workspace ends its subscription before it signs out, and unregisters its worker", async () => {
    const a = workspace("a.example", 0, { token: "tok" });
    const { browser, value } = await pushSetup("/w/a.example/", [a], true);
    await act(() => value().actions.notifications.prepare());
    await act(async () => {
      await value().actions.notifications.turnOn();
    });
    browser.log.length = 0;
    await act(() => value().actions.remove("a.example"));
    expect(browser.log).toEqual([
      "DELETE a.example/api/push/subscriptions/sub-a.example",
      "unsubscribe a.example",
      "unregister a.example",
      "POST a.example/api/auth/sign-out",
    ]);
  });
});
