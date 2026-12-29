import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { act, render, screen, waitFor } from "@testing-library/react";
import { use } from "react";
import { beforeEach, describe, expect, test } from "vitest";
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

const A = workspace("a.example", 0);
const B = workspace("b.example", 1);

beforeEach(async () => {
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase("brownie-shell");
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
});

type CtxBox = { current: WorkspacesContextValue | null };

/** Hands the test the context value, so it can call the actions as a component would. */
function Capture({ into }: { into: CtxBox }) {
  into.current = use(WorkspacesContext);
  return null;
}

async function setup(url: string, list: Workspace[] = [A, B]) {
  const store = await openStore();
  for (const w of list) await store.put(w);
  const history = createMemoryHistory({ initialEntries: [url] });
  const router = createShellRouter(store, { history });
  const ctx: CtxBox = { current: null };
  render(
    <WorkspacesProvider store={store} router={router} initial={list} shellOrigin={SHELL_ORIGIN}>
      <Capture into={ctx} />
      <RouterProvider router={router} />
    </WorkspacesProvider>,
  );
  await act(() => router.load());
  const actions = () => {
    if (!ctx.current) throw new Error("no context");
    return ctx.current.actions;
  };
  return { store, history, router, actions, ctx };
}

const frame = (w: Workspace) => screen.getByTitle(w.name) as HTMLIFrameElement;
const queryFrame = (w: Workspace) => screen.queryByTitle(w.name) as HTMLIFrameElement | null;

/** Delivers a message the way a browser does: a `message` event on the shell's window. */
function post(data: unknown, from: { origin: string; source: Window | null }) {
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", { data, origin: from.origin, source: from.source }),
    );
  });
}
/** Lets the router finish loading whatever the URL now names, so a late rewrite of the URL would show. */
const settle = () => act(() => new Promise((r) => setTimeout(r, 30)));
const route = (path: string) => ({ brownie: "shell", v: 1, type: "route", path });
const fromFrame = (w: Workspace) => ({ origin: w.origin, source: frame(w).contentWindow });

describe("the frame element", () => {
  test("a frame carries the sandbox without top navigation", async () => {
    await setup("/w/a.example/");
    const el = frame(A);
    expect(el.getAttribute("sandbox")).toBe(
      "allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals allow-forms",
    );
    expect(
      el
        .getAttribute("sandbox")
        ?.split(" ")
        .filter((t) => t.startsWith("allow-top")),
    ).toEqual([]);
    expect(el.getAttribute("allow")).toBe("clipboard-read; clipboard-write; fullscreen");
    expect(el.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(el.getAttribute("title")).toBe("Team a.example");
    expect(el.getAttribute("src")).toBe(
      `https://a.example/?embed=${encodeURIComponent(SHELL_ORIGIN)}&v=1`,
    );
    expect(el).not.toHaveAttribute("hidden");
  });

  test("a deep link opens the frame at its path", async () => {
    await setup("/w/a.example/tasks?f=1#top");
    expect(frame(A).getAttribute("src")).toBe(
      `https://a.example/tasks?f=1&embed=${encodeURIComponent(SHELL_ORIGIN)}&v=1#top`,
    );
  });
});

describe("route mirroring", () => {
  test("mirroring a route replaces history instead of pushing", async () => {
    const { history } = await setup("/w/a.example/");
    const length = history.length;
    post(route("/inbox"), fromFrame(A));
    post(route("/agents/x"), fromFrame(A));
    post(route("/tasks"), fromFrame(A));
    await waitFor(() => expect(history.location.pathname).toBe("/w/a.example/tasks"));
    await settle();
    expect(history.location.href).toBe("/w/a.example/tasks");
    expect(history.length).toBe(length);
  });

  test("a mirrored path keeps its query and hash exactly", async () => {
    const { history } = await setup("/w/a.example/");
    post(route("/s?q=a%20b+c&x=%7B%7D#h"), fromFrame(A));
    await waitFor(() => expect(history.location.href).toBe("/w/a.example/s?q=a%20b+c&x=%7B%7D#h"));
    await settle();
    expect(history.location.href).toBe("/w/a.example/s?q=a%20b+c&x=%7B%7D#h");
  });

  test("the frame's src does not change when its route is mirrored", async () => {
    const { history } = await setup("/w/a.example/");
    const el = frame(A);
    const src = el.getAttribute("src");
    const win = el.contentWindow;
    post(route("/tasks"), fromFrame(A));
    await waitFor(() => expect(history.location.pathname).toBe("/w/a.example/tasks"));
    expect(frame(A)).toBe(el);
    expect(el.getAttribute("src")).toBe(src);
    expect(el.contentWindow).toBe(win);
  });

  test("a mirrored route is stored as the workspace's last path", async () => {
    const { store } = await setup("/w/a.example/");
    post(route("/tasks"), fromFrame(A));
    await waitFor(async () => expect((await store.get("a.example"))?.lastPath).toBe("/tasks"));
  });

  test("a route from a workspace that isn't current doesn't touch the URL", async () => {
    const { history, store, actions } = await setup("/w/b.example/");
    act(() => actions().open("a.example"));
    await waitFor(() => expect(history.location.pathname).toBe("/w/a.example/"));
    const length = history.length;
    expect(frame(B)).toHaveAttribute("hidden");
    post(route("/b-path"), fromFrame(B));
    await waitFor(async () => expect((await store.get("b.example"))?.lastPath).toBe("/b-path"));
    expect(history.location.href).toBe("/w/a.example/");
    expect(history.length).toBe(length);
  });

  test("a route from the wrong origin or another window is ignored", async () => {
    const { history, store } = await setup("/w/a.example/");
    post(route("/evil"), { origin: "https://b.example", source: frame(A).contentWindow });
    post(route("/evil"), { origin: A.origin, source: window });
    post(route("/evil"), { origin: A.origin, source: null });
    // A message with another contract version is dropped too.
    post({ ...route("/evil"), v: 2 }, fromFrame(A));
    await act(async () => {});
    expect(history.location.href).toBe("/w/a.example/");
    expect((await store.get("a.example"))?.lastPath).toBe("/");
  });

  test("a route path the frame URL builder refuses is dropped, not a crash", async () => {
    const { history, store } = await setup("/w/a.example/");
    // The contract's path schema lets it through; the URL builder refuses it (it resolves to `//evil`).
    post(route("/.//evil"), fromFrame(A));
    await act(async () => {});
    expect(history.location.href).toBe("/w/a.example/");
    expect((await store.get("a.example"))?.lastPath).toBe("/");
    expect(frame(A)).toBeInTheDocument();
  });

  test("a change of only the path does nothing to the frame", async () => {
    const { router } = await setup("/w/a.example/");
    const el = frame(A);
    const src = el.getAttribute("src");
    await act(() => router.navigate({ href: "/w/a.example/elsewhere" }));
    expect(frame(A)).toBe(el);
    expect(el.getAttribute("src")).toBe(src);
    expect(el).not.toHaveAttribute("hidden");
  });
});

describe("switching", () => {
  test("switching workspaces pushes one entry, and Back returns to the previous one", async () => {
    const { history, actions } = await setup("/w/a.example/");
    post(route("/tasks"), fromFrame(A));
    await waitFor(() => expect(history.location.pathname).toBe("/w/a.example/tasks"));
    const length = history.length;
    act(() => actions().open("b.example"));
    await waitFor(() => expect(history.location.pathname).toBe("/w/b.example/"));
    await settle();
    expect(history.location.href).toBe("/w/b.example/");
    expect(history.length).toBe(length + 1);
    expect(frame(A)).toHaveAttribute("hidden");
    expect(frame(B)).not.toHaveAttribute("hidden");

    act(() => history.back());
    await waitFor(() => expect(frame(A)).not.toHaveAttribute("hidden"));
    expect(history.location.pathname).toBe("/w/a.example/tasks");
    expect(frame(B)).toHaveAttribute("hidden");
    expect(history.length).toBe(length + 1);
  });

  test("opening a workspace goes to its last path", async () => {
    const { history, actions } = await setup("/w/a.example/", [
      A,
      workspace("b.example", 1, { lastPath: "/agents?x=1" }),
    ]);
    act(() => actions().open("b.example"));
    await waitFor(() => expect(history.location.href).toBe("/w/b.example/agents?x=1"));
    expect(screen.getByTitle("Team b.example").getAttribute("src")).toBe(
      `https://b.example/agents?x=1&embed=${encodeURIComponent(SHELL_ORIGIN)}&v=1`,
    );
  });

  test("switching keeps every frame in place: none is moved, so none reloads", async () => {
    const { history, actions } = await setup("/w/b.example/");
    act(() => actions().open("a.example"));
    await waitFor(() => expect(history.location.pathname).toBe("/w/a.example/"));
    const before = [frame(A), frame(B)];
    const order = [...document.querySelectorAll("iframe")];
    const wins = before.map((el) => el.contentWindow);
    // Each switch reorders the LRU list; the frames' DOM order must not follow it.
    act(() => actions().open("b.example"));
    await waitFor(() => expect(frame(B)).not.toHaveAttribute("hidden"));
    act(() => actions().open("a.example"));
    await waitFor(() => expect(frame(A)).not.toHaveAttribute("hidden"));
    expect([frame(A), frame(B)]).toEqual(before);
    expect([...document.querySelectorAll("iframe")]).toEqual(order);
    expect(before.map((el) => el.contentWindow)).toEqual(wins);
  });

  test("a sixth workspace unloads the least recently used frame", async () => {
    const list = ["a", "b", "c", "d", "e", "f"].map((h, i) => workspace(`${h}.example`, i));
    const { history, actions } = await setup("/w/a.example/", list);
    for (const w of list.slice(1)) {
      act(() => actions().open(w.host));
      await waitFor(() => expect(history.location.pathname).toBe(`/w/${w.host}/`));
    }
    expect(queryFrame(list[0] as Workspace)).toBeNull();
    for (const w of list.slice(1)) expect(queryFrame(w)).toBeInTheDocument();
  });
});

describe("the workspace route", () => {
  test.each([
    ["a path the frame URL builder refuses", "/w/a.example/./%2Fevil"],
    ["a host that isn't added", "/w/c.example/"],
    ["a host that isn't a host", "/w/NOT_A_HOST/"],
  ])("%s shows the not-found panel, not a crash", async (_, url) => {
    await setup(url);
    expect(await screen.findByRole("heading", { name: "Nothing here yet" })).toBeInTheDocument();
    expect(queryFrame(A)).toBeNull();
  });
});
