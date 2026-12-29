// Test-only: a provider and router around the shell, with a fake discovery. Not imported by app code.
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { act, render, screen } from "@testing-library/react";
import { use } from "react";
import { vi } from "vitest";
import type { Discovery, DiscoveryResult } from "~/lib/discovery.ts";
import { openStore, type Workspace } from "~/lib/store.ts";
import { fakeBrowser, fakeServers, installBrowser } from "~/push/fake-push.ts";
import { createShellRouter } from "~/router.tsx";
import {
  WorkspacesContext,
  type WorkspacesContextValue,
  WorkspacesProvider,
} from "~/workspaces/provider.tsx";

export const SHELL_ORIGIN = "https://web.runbrownie.com";

export function workspace(host: string, order: number, patch: Partial<Workspace> = {}): Workspace {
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

export function discovery(host: string, patch: Partial<Discovery> = {}): Discovery {
  return {
    contract: { version: 1, min: 1 },
    server: { version: "1.0.0" },
    origin: `https://${host}`,
    team: { name: `Team ${host}`, iconUrl: null, maskableIconUrl: null },
    push: { key: "k" },
    allowed: true,
    apps: { origins: [SHELL_ORIGIN] },
    ...patch,
  };
}

export const resetDb = () =>
  new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase("brownie-shell");
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });

type CtxBox = { current: WorkspacesContextValue | null };
function Capture({ into }: { into: CtxBox }) {
  into.current = use(WorkspacesContext);
  return null;
}

export async function setupShell(
  url: string,
  list: Workspace[],
  discover: (origin: string) => Promise<DiscoveryResult> = async () => ({ kind: "unreachable" }),
  // The shell's calls with a bearer (unread polling, sign-out). Offline unless a test serves them: a test never
  // reaches the network.
  fetchImpl: typeof fetch = vi.fn<typeof fetch>(async () => {
    throw new TypeError("Failed to fetch");
  }),
) {
  const store = await openStore();
  for (const w of list) await store.put(w);
  const history = createMemoryHistory({ initialEntries: [url] });
  const router = createShellRouter(store, { history });
  const ctx: CtxBox = { current: null };
  const discoverSpy = vi.fn(discover);
  render(
    <WorkspacesProvider
      store={store}
      router={router}
      initial={list}
      shellOrigin={SHELL_ORIGIN}
      discover={discoverSpy}
      fetch={fetchImpl}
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
  return { store, history, value, discover: discoverSpy, fetch: fetchImpl };
}

/**
 * `setupShell` in a push-capable browser (fake service workers, `Notification.permission` undecided) whose servers
 * answer discovery with their own key (a.* "AQID", others "BAUG") and take subscriptions. `undo` puts the page's
 * globals back (call it in afterEach, and between two shells in one test).
 */
export async function setupPushShell(url: string, list: Workspace[]) {
  const browser = fakeBrowser();
  const undo = installBrowser(browser);
  const servers = fakeServers(browser.log);
  const mounted = await setupShell(
    url,
    list,
    async (origin) => ({
      kind: "ok",
      info: {
        contract: { version: 1, min: 1 },
        server: { version: "1.0.0" },
        origin,
        team: { name: origin, iconUrl: null, maskableIconUrl: null },
        push: { key: origin.includes("a.") ? "AQID" : "BAUG" },
        allowed: true,
        apps: { origins: [SHELL_ORIGIN] },
      },
    }),
    servers.fetch,
  );
  return { browser, servers, undo, ...mounted };
}

export const frameOf = (w: Workspace) => screen.getByTitle(w.name) as HTMLIFrameElement;
export const msg = (type: string, payload: object = {}) => ({
  brownie: "shell",
  v: 1,
  type,
  ...payload,
});

/** A message event on the shell's window, as a browser delivers it. */
export function post(data: unknown, from: { origin: string; source: Window | null }) {
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", { data, origin: from.origin, source: from.source }),
    );
  });
}
export const fromFrame = (w: Workspace) => ({ origin: w.origin, source: frameOf(w).contentWindow });

/** The viewport is a phone (below 48rem) for the rest of this test; the setup puts the desktop back after it. */
export function setPhone(on: boolean) {
  (window as unknown as { __phone?: boolean }).__phone = on;
}

/** The shell runs as the installed app (`display-mode: standalone`) for the rest of this test. Set it before
 *  `setupShell`: the shell reads it at start and on a display-mode change. */
export function setInstalled(on: boolean) {
  (window as unknown as { __installed?: boolean }).__installed = on;
}
