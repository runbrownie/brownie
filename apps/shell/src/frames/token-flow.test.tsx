import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { use } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { DiscoveryResult } from "~/lib/discovery.ts";
import { openStore, type Workspace } from "~/lib/store.ts";
import { createShellRouter } from "~/router.tsx";
import {
  WorkspacesContext,
  type WorkspacesContextValue,
  WorkspacesProvider,
} from "~/workspaces/provider.tsx";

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

const A = workspace("a.example", 0, { token: "ta" });
const B = workspace("b.example", 1, { token: "tb" });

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

function Capture({ into }: { into: CtxBox }) {
  into.current = use(WorkspacesContext);
  return null;
}

async function setup(
  url: string,
  list: Workspace[] = [A, B],
  opts: { discover?: (origin: string) => Promise<DiscoveryResult> } = {},
) {
  const store = await openStore();
  for (const w of list) await store.put(w);
  const history = createMemoryHistory({ initialEntries: [url] });
  const router = createShellRouter(store, { history });
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response(null, { status: 200 }));
  const ctx: CtxBox = { current: null };
  render(
    <WorkspacesProvider
      store={store}
      router={router}
      initial={list}
      shellOrigin={SHELL_ORIGIN}
      fetch={fetchImpl}
      {...(opts.discover ? { discover: opts.discover } : {})}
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
  return { store, history, value, fetchImpl };
}

const frame = (w: Workspace) => screen.getByTitle(w.name) as HTMLIFrameElement;
const win = (w: Workspace) => frame(w).contentWindow as Window;

/** Every postMessage to a frame's window, as [message, targetOrigin]. */
function spyPosts(w: Workspace) {
  const spy = vi.spyOn(win(w), "postMessage");
  return {
    spy,
    /** The message types posted, in order. */
    types: () => spy.mock.calls.map((c) => (c[0] as { type: string }).type),
    last: (type: string) =>
      spy.mock.calls
        .map((c) => c[0] as { type: string; [k: string]: unknown })
        .filter((m) => m.type === type)
        .at(-1),
  };
}

function post(data: unknown, from: { origin: string; source: Window | null }) {
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", { data, origin: from.origin, source: from.source }),
    );
  });
}
const msg = (type: string, payload: object = {}) => ({ brownie: "shell", v: 1, type, ...payload });
const ready = msg("ready", { contract: { version: 1, min: 1 } });
const fromFrame = (w: Workspace) => ({ origin: w.origin, source: win(w) });

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

describe("the token handoff", () => {
  test("the token goes before shell-state, to the frame's own origin", async () => {
    const { value } = await setup("/w/a.example/");
    const posts = spyPosts(A);
    post(ready, fromFrame(A));
    expect(posts.types()).toEqual(["token", "shell-state"]);
    expect(posts.spy.mock.calls[0]).toEqual([
      { brownie: "shell", v: 1, type: "token", token: "ta" },
      "https://a.example",
    ]);
    expect(posts.last("shell-state")).toMatchObject({ visible: true, othersUnread: 0 });
    // Loading until the frame reports its session check.
    expect(value().state.status["a.example"]).toBe("loading");
  });

  test("tokens are never posted with '*'", async () => {
    const { value } = await setup("/w/b.example/");
    act(() => value().actions.open("a.example"));
    await waitFor(() => expect(frame(A)).not.toHaveAttribute("hidden"));
    const a = spyPosts(A);
    const b = spyPosts(B);
    post(ready, fromFrame(A));
    post(ready, fromFrame(B));
    for (const [, target] of a.spy.mock.calls) expect(target).toBe("https://a.example");
    for (const [, target] of b.spy.mock.calls) expect(target).toBe("https://b.example");
    expect(a.last("token")).toMatchObject({ token: "ta" });
    expect(b.last("token")).toMatchObject({ token: "tb" });
  });

  test("signed-in stores the frame's token and makes the workspace ready", async () => {
    const { store, value } = await setup("/w/a.example/", [workspace("a.example", 0)]);
    post(ready, fromFrame(A));
    post(msg("signed-in", { token: "fresh" }), fromFrame(A));
    await waitFor(async () => expect((await store.get("a.example"))?.token).toBe("fresh"));
    expect(value().state.status["a.example"]).toBe("ready");
  });

  test("a signed-in with an empty token is dropped", async () => {
    const { store, value } = await setup("/w/a.example/");
    post(msg("signed-in", { token: "" }), fromFrame(A));
    await act(async () => {});
    expect((await store.get("a.example"))?.token).toBe("ta");
    expect(value().state.status["a.example"]).toBe("loading");
  });

  test("after signed-out the token is dropped, and a later ready gets only shell-state", async () => {
    const { store, value } = await setup("/w/a.example/");
    post(ready, fromFrame(A));
    post(msg("signed-out"), fromFrame(A));
    await waitFor(async () => expect((await store.get("a.example"))?.token).toBeNull());
    expect(value().state.status["a.example"]).toBe("signed-out");
    const posts = spyPosts(A);
    post(ready, fromFrame(A));
    expect(posts.types()).toEqual(["shell-state"]);
  });

  test("a signed-out from another workspace's frame leaves this one alone", async () => {
    const { store, value } = await setup("/w/b.example/");
    act(() => value().actions.open("a.example"));
    await waitFor(() => expect(frame(A)).not.toHaveAttribute("hidden"));
    post(msg("signed-out"), fromFrame(B));
    await waitFor(async () => expect((await store.get("b.example"))?.token).toBeNull());
    expect((await store.get("a.example"))?.token).toBe("ta");
    expect(value().state.status["a.example"]).toBe("loading");
  });
});

describe("shell-state", () => {
  test("hidden shell tells every frame it is not visible", async () => {
    const { value } = await setup("/w/b.example/");
    act(() => value().actions.open("a.example"));
    await waitFor(() => expect(frame(A)).not.toHaveAttribute("hidden"));
    const a = spyPosts(A);
    const b = spyPosts(B);
    post(ready, fromFrame(A));
    post(ready, fromFrame(B));
    expect(a.last("shell-state")).toMatchObject({ visible: true });
    expect(b.last("shell-state")).toMatchObject({ visible: false });
    try {
      setVisibility("hidden");
      await waitFor(() => expect(a.last("shell-state")).toMatchObject({ visible: false }));
      expect(b.last("shell-state")).toMatchObject({ visible: false });
      setVisibility("visible");
      await waitFor(() => expect(a.last("shell-state")).toMatchObject({ visible: true }));
      expect(b.last("shell-state")).toMatchObject({ visible: false });
    } finally {
      Reflect.deleteProperty(document, "visibilityState");
    }
  });

  test("a switch and another workspace's unread are sent again, and only what changed", async () => {
    const { value } = await setup("/w/b.example/");
    act(() => value().actions.open("a.example"));
    await waitFor(() => expect(frame(A)).not.toHaveAttribute("hidden"));
    const a = spyPosts(A);
    const b = spyPosts(B);
    post(ready, fromFrame(A));
    post(ready, fromFrame(B));
    a.spy.mockClear();
    b.spy.mockClear();

    post(msg("unread", { count: 3 }), fromFrame(B));
    await waitFor(() => expect(a.last("shell-state")).toMatchObject({ othersUnread: 3 }));
    // B's own count isn't B's othersUnread: B's shell-state didn't change, so B hears nothing.
    expect(b.types()).toEqual([]);

    act(() => value().actions.open("b.example"));
    await waitFor(() => expect(b.last("shell-state")).toMatchObject({ visible: true }));
    expect(a.last("shell-state")).toMatchObject({ visible: false });
  });

  test("after the frame reloads, nothing reaches the new document before its ready, which gets token then shell-state", async () => {
    await setup("/w/a.example/");
    fireEvent.load(frame(A));
    post(ready, fromFrame(A));
    // An in-frame reload: the new document's load comes before its ready.
    fireEvent.load(frame(A));
    const posts = spyPosts(A);
    try {
      setVisibility("hidden");
      await act(async () => {});
      expect(posts.types()).toEqual([]);
      post(ready, fromFrame(A));
      expect(posts.types()).toEqual(["token", "shell-state"]);
      expect(posts.last("shell-state")).toMatchObject({ visible: false });
    } finally {
      Reflect.deleteProperty(document, "visibilityState");
    }
  });

  test("a ready that arrives before the frame's load keeps it hearing shell-state", async () => {
    await setup("/w/a.example/");
    post(ready, fromFrame(A));
    fireEvent.load(frame(A));
    const posts = spyPosts(A);
    try {
      setVisibility("hidden");
      await waitFor(() => expect(posts.last("shell-state")).toMatchObject({ visible: false }));
    } finally {
      Reflect.deleteProperty(document, "visibilityState");
    }
  });

  test("a frame that hasn't sent ready hears nothing", async () => {
    const { value } = await setup("/w/a.example/");
    const posts = spyPosts(A);
    setVisibility("hidden");
    try {
      await act(() => value().actions.setMuted("b.example", true));
      expect(posts.types()).toEqual([]);
    } finally {
      Reflect.deleteProperty(document, "visibilityState");
    }
  });
});

describe("signing out on the server", () => {
  /** The sign-out calls only: the layout also polls the unread of the workspaces without a live frame. */
  const signOuts = (f: ReturnType<typeof vi.fn<typeof fetch>>) =>
    f.mock.calls.filter(([url]) => String(url).endsWith("/api/auth/sign-out"));

  test("removing a workspace signs its session out on the server", async () => {
    const { store, fetchImpl, value } = await setup("/w/a.example/");
    await act(() => value().actions.remove("a.example"));
    expect(await store.get("a.example")).toBeUndefined();
    expect(signOuts(fetchImpl)).toHaveLength(1);
    const [url, init] = signOuts(fetchImpl)[0] ?? [];
    expect(url).toBe("https://a.example/api/auth/sign-out");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer ta");
    expect(init?.credentials).toBe("omit");
  });

  test("a server that can't be reached doesn't stop the removal", async () => {
    const { store, fetchImpl, value } = await setup("/w/a.example/");
    fetchImpl.mockRejectedValue(new TypeError("Failed to fetch"));
    await act(() => value().actions.remove("a.example"));
    expect(await store.get("a.example")).toBeUndefined();
    expect(value().state.workspaces.map((w) => w.host)).toEqual(["b.example"]);
  });

  test("a workspace without a token makes no call", async () => {
    const { fetchImpl, value } = await setup("/w/a.example/", [workspace("a.example", 0)]);
    await act(() => value().actions.remove("a.example"));
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test("signOut tells the live frame, drops the token and ends the session on the server", async () => {
    const { store, fetchImpl, value } = await setup("/w/a.example/");
    const posts = spyPosts(A);
    await act(() => value().actions.signOut("a.example"));
    expect(posts.spy).toHaveBeenCalledWith(
      { brownie: "shell", v: 1, type: "sign-out" },
      "https://a.example",
    );
    expect((await store.get("a.example"))?.token).toBeNull();
    const [url, init] = signOuts(fetchImpl)[0] ?? [];
    expect(url).toBe("https://a.example/api/auth/sign-out");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer ta");
  });
});

describe("the sign-in popup", () => {
  /** A stand-in for the popup's Window that records, in order, what the shell does to it. */
  function fakePopup() {
    const log: string[] = [];
    let opener: unknown = window;
    const popup = {
      closed: false,
      close: vi.fn(),
      get opener() {
        return opener;
      },
      set opener(value: unknown) {
        log.push(`opener=${value === null ? "null" : "window"}`);
        opener = value;
      },
      location: {
        set href(url: string) {
          log.push(`href=${url}`);
        },
      },
    };
    return { popup, log, win: popup as unknown as Window };
  }

  async function withPopup(popup: Window | null) {
    const open = vi.spyOn(window, "open").mockReturnValue(popup);
    const s = await setup("/w/b.example/", [workspace("a.example", 0), B]);
    act(() => s.value().actions.open("a.example"));
    await waitFor(() => expect(frame(A)).not.toHaveAttribute("hidden"));
    return { ...s, open };
  }

  test("the opened popup has no opener (opener nulled before navigation)", async () => {
    const { popup, log, win } = fakePopup();
    const { open, value } = await withPopup(win);
    post(msg("open-popup", { path: "/sign-in/google?popup=0&x=1" }), fromFrame(A));
    expect(open).toHaveBeenCalledWith("about:blank", "_blank", "popup,width=480,height=680");
    expect(log).toEqual([
      "opener=null",
      `href=https://a.example/sign-in/google?x=1&embed=${encodeURIComponent(SHELL_ORIGIN)}&v=1&popup=1`,
    ]);
    expect(popup.opener).toBeNull();
    expect(value().state.waitingForPopup).toEqual({ "a.example": true });
  });

  test("the waiting line ends when the popup closes", async () => {
    const { popup, win } = fakePopup();
    const { value } = await withPopup(win);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      post(msg("open-popup", { path: "/sign-in" }), fromFrame(A));
      expect(value().state.waitingForPopup).toEqual({ "a.example": true });
      popup.closed = true;
      act(() => vi.advanceTimersByTime(1000));
      expect(value().state.waitingForPopup).toEqual({});
    } finally {
      vi.useRealTimers();
    }
  });

  test("a blocked popup shows the blocked line, and Try again opens it again", async () => {
    const { open, value } = await withPopup(null);
    post(msg("open-popup", { path: "/sign-in" }), fromFrame(A));
    expect(value().state.popupBlocked).toEqual({ "a.example": true });
    expect(value().state.waitingForPopup).toEqual({});
    open.mockReturnValue(fakePopup().win);
    act(() => value().actions.retryPopup("a.example"));
    expect(open).toHaveBeenCalledTimes(2);
    expect(value().state.popupBlocked).toEqual({});
    expect(value().state.waitingForPopup).toEqual({ "a.example": true });
  });

  test("Cancel closes the popup and stops waiting for it", async () => {
    const { popup, win } = fakePopup();
    const { value } = await withPopup(win);
    post(msg("open-popup", { path: "/sign-in" }), fromFrame(A));
    act(() => value().actions.cancelPopup("a.example"));
    expect(popup.close).toHaveBeenCalled();
    expect(value().state.waitingForPopup).toEqual({});
  });

  test("a path off the workspace origin, or a workspace that isn't on screen, opens nothing", async () => {
    const { open, value } = await withPopup(fakePopup().win);
    post(msg("open-popup", { path: "/.//evil.example" }), fromFrame(A));
    post(msg("open-popup", { path: "/sign-in" }), fromFrame(B));
    await act(async () => {});
    expect(open).not.toHaveBeenCalled();
    expect(value().state.waitingForPopup).toEqual({});
    expect(value().state.popupBlocked).toEqual({});
  });
});

describe("recheck", () => {
  const info = (contract: { version: number; min: number }, allowed = true) => ({
    kind: "ok" as const,
    info: {
      contract,
      server: { version: "1.4.0" },
      origin: "https://a.example",
      team: { name: "Team A", iconUrl: null, maskableIconUrl: null },
      push: { key: "k" },
      allowed,
      apps: { origins: [] },
    },
  });

  test("maps discovery to a status, and ok lifts only a failure", async () => {
    const discover = vi.fn<(origin: string) => Promise<DiscoveryResult>>();
    const { value } = await setup("/w/a.example/", [A, B], { discover });
    // A loading frame stays loading when its server answers.
    discover.mockResolvedValue(info({ version: 1, min: 1 }));
    await act(async () => expect(await value().actions.recheck("a.example")).toBe("loading"));
    expect(discover).toHaveBeenCalledWith("https://a.example");

    discover.mockResolvedValue({ kind: "unreachable" });
    await act(async () => expect(await value().actions.recheck("a.example")).toBe("unreachable"));
    expect(value().state.status["a.example"]).toBe("unreachable");

    discover.mockResolvedValue(info({ version: 1, min: 1 }, false));
    await act(async () => expect(await value().actions.recheck("a.example")).toBe("not-allowed"));
    expect(value().state.status["a.example"]).toBe("not-allowed");

    discover.mockResolvedValue(info({ version: 3, min: 2 }));
    await act(async () =>
      expect(await value().actions.recheck("a.example")).toBe("needs-newer-app"),
    );

    discover.mockResolvedValue(info({ version: 1, min: 1 }));
    await act(async () => expect(await value().actions.recheck("a.example")).toBe("loading"));
    expect(value().state.status["a.example"]).toBe("loading");
  });

  test("a moved contract range is stored", async () => {
    const discover = vi.fn(async () => info({ version: 2, min: 1 }));
    const { store, value } = await setup("/w/a.example/", [A, B], { discover });
    await act(() => value().actions.recheck("a.example"));
    expect((await store.get("a.example"))?.contract).toEqual({ version: 2, min: 1 });
  });
});
