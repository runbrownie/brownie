// The shell's worker environment (spec §9): one script, registered at `/` (the app: its offline launch, no push) and
// at `/w/<host>/` per workspace (that workspace's pushes, titles, clicks and API). Everything a workspace worker knows
// about its workspace is read from the shell's IndexedDB store at the time it is needed, never cached: the token may
// have been refreshed, or the workspace removed, since the worker started.
//
// Imports stay relative and free of zod and the DOM: this is bundled into /sw.js on its own (no aliases).
import type { WorkerEnv } from "@brownie/shared/push-worker";
import { onOrigin } from "../lib/origin.ts";
import { openStore, type Store, type Workspace } from "../lib/store.ts";
import { type BadgeApi, setBadgeFromStore } from "../push/badge.ts";
import { scopeHost } from "../push/scope.ts";
import { notificationTitle } from "../push/title.ts";

/** A worker's call to its server gives up after this long. */
const API_TIMEOUT_MS = 10_000;

export type ShellWorkerDeps = {
  /** The registration's scope (`registration.scope`). */
  scope: string;
  /** This build's id: the cache's name. */
  build: string;
  /** The build's files, cached for the offline launch. */
  assets: string[];
  fetch?: typeof fetch;
  badge?: BadgeApi;
};

/** Opens the store for one piece of work and closes it after: a worker holds no connection between events. */
async function withStore<T>(run: (store: Store) => Promise<T>): Promise<T> {
  const store = await openStore();
  try {
    return await run(store);
  } finally {
    store.close();
  }
}

/** The workspace's API URL for `path`: on its stored origin only, which must be its host's own. */
function apiUrl(ws: Workspace, path: string): URL | null {
  let stored: URL;
  try {
    stored = new URL(ws.origin);
  } catch {
    return null;
  }
  if (stored.host !== ws.host || stored.origin !== ws.origin) return null;
  return onOrigin(ws.origin, path);
}

/**
 * The workspace's team icon for its notifications: the stored absolute URL from discovery, used only on the
 * workspace's own origin (as its API is). Null for none, or for anything else: the shared worker then shows the
 * Brownie icon.
 */
function teamIcon(ws: Workspace): string | null {
  if (!ws.iconUrl) return null;
  let icon: URL;
  try {
    icon = new URL(ws.iconUrl);
  } catch {
    return null;
  }
  return apiUrl(ws, icon.href) === null ? null : icon.href;
}

export function shellWorkerEnv(deps: ShellWorkerDeps): WorkerEnv {
  const offline = {
    kind: "app" as const,
    cache: `bwn-shell-${deps.build}`,
    // Every registration (/ and each /w/<host>/) shares the caches, and a newer build's worker drops the others when
    // it activates: a workspace worker not yet updated then serves from the newer build's cache.
    family: "bwn-shell-",
    assets: deps.assets,
    // "/" rather than "/index.html": Cloudflare Pages redirects that to "/", and a cached redirected response can't
    // answer a navigation.
    index: "/",
  };
  const host = scopeHost(deps.scope);
  if (host === null) {
    // The app's registration: the offline launch only. It never subscribes, so it never gets a push.
    return {
      base: "",
      api: () => Promise.reject(new Error("the app's worker calls no server")),
      offline,
      title: async (p) => p.title,
      push: false,
    };
  }
  const fetchImpl = deps.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const badge = deps.badge ?? (globalThis.navigator as BadgeApi);

  return {
    base: `/w/${host}`,
    // The bearer is read per call and goes only to the workspace's own origin, with no cookies, no referrer, and no
    // redirect followed. No token (signed out, removed): nothing is sent.
    async api(path, init) {
      const ws = await withStore((store) => store.get(host));
      if (!ws?.token) throw new Error("no session for this workspace");
      const url = apiUrl(ws, path);
      if (url === null) throw new Error("not a path on the workspace's origin");
      const headers = new Headers(init?.headers);
      headers.set("authorization", `Bearer ${ws.token}`);
      return fetchImpl(url.href, {
        ...init,
        headers,
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
        cache: "no-store",
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
    },
    offline,
    // The CPO's prefix rules over the stored workspaces. A workspace no longer stored shows the server's title.
    // (The shared worker shows the payload's title if this fails or is slow.)
    title: (p) =>
      withStore(async (store) => {
        const all = await store.list();
        const ws = all.find((w) => w.host === host);
        return ws ? notificationTitle(p, ws, all) : p.title;
      }),
    // The workspace's own team icon (a cross-origin image, which a notification loads like any <img>). The badge
    // stays the Brownie one: Android draws it as a monochrome mask, which a full-colour icon would turn into a blob.
    icon: () =>
      withStore(async (store) => {
        const ws = await store.get(host);
        return ws ? teamIcon(ws) : null;
      }),
    // A workspace removed (say, while this device was offline) keeps its worker until the page unregisters it: a
    // click then opens the app ("/": its last or first workspace) and marks nothing read.
    exists: () => withStore(async (store) => (await store.get(host)) !== undefined),
    unread: (count) =>
      withStore(async (store) => {
        // A removed workspace's count is never stored again (its worker may outlive it): setUnread drops it.
        await store.setUnread(host, count);
        await setBadgeFromStore(store, badge);
      }),
    push: true,
  };
}
