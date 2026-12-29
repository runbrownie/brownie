// A fake service worker scope for the shell worker's tests: installWorker listens on it, and the test dispatches
// events and reads what the worker did. Only what the shared push worker touches is here.
import { vi } from "vitest";

type Listener = (event: unknown) => void;

export type FakeClient = {
  url: string;
  focus: ReturnType<typeof vi.fn>;
  postMessage: ReturnType<typeof vi.fn>;
};

export function fakeClient(url: string): FakeClient {
  return { url, focus: vi.fn(async () => {}), postMessage: vi.fn() };
}

export function fakeScope(
  opts: { origin?: string; network?: () => Promise<Response>; windows?: FakeClient[] } = {},
) {
  const origin = opts.origin ?? "https://web.runbrownie.com";
  const listeners = new Map<string, Listener>();
  const caches = new Map<string, Map<string, Response>>();
  const network = opts.network ?? (() => Promise.reject(new TypeError("Failed to fetch")));
  const scope = {
    addEventListener: (type: string, fn: Listener) => listeners.set(type, fn),
    caches: {
      open: async (name: string) => {
        const store = caches.get(name) ?? new Map<string, Response>();
        caches.set(name, store);
        return {
          add: async (url: string) => void store.set(url, new Response(`cached ${url}`)),
          addAll: async (urls: string[]) => {
            for (const url of urls) store.set(url, new Response(`cached ${url}`));
          },
          match: async (url: string) => store.get(url)?.clone(),
        };
      },
      keys: async () => [...caches.keys()],
      delete: async (name: string) => caches.delete(name),
    },
    clients: {
      claim: vi.fn(async () => {}),
      matchAll: vi.fn(async () => opts.windows ?? []),
      openWindow: vi.fn(async (_url: string) => null),
    },
    skipWaiting: vi.fn(async () => {}),
    location: { origin },
    registration: {
      showNotification: vi.fn(async (_title: string, _options?: unknown) => {}),
      getNotifications: vi.fn(async () => []),
      pushManager: { getSubscription: vi.fn(async () => null) },
    },
    fetch: vi.fn(network),
  };

  async function dispatch(type: string, event: Record<string, unknown>): Promise<void> {
    let pending: Promise<unknown> = Promise.resolve();
    listeners.get(type)?.({ ...event, waitUntil: (p: Promise<unknown>) => (pending = p) });
    await pending;
  }

  return {
    scope,
    self: scope as unknown as ServiceWorkerGlobalScope,
    listens: (type: string) => listeners.has(type),
    install: () => dispatch("install", {}),
    push: (payload: unknown) =>
      dispatch("push", { data: { json: () => payload, text: () => JSON.stringify(payload) } }),
    click: (data: unknown) =>
      dispatch("notificationclick", { notification: { data, close: vi.fn() } }),
    /** Dispatches a navigation; resolves the response the worker answered with. */
    async navigate(url: string): Promise<Response | null> {
      const respondWith = vi.fn();
      listeners.get("fetch")?.({ request: { mode: "navigate", url }, respondWith });
      return (respondWith.mock.calls[0]?.[0] as Promise<Response> | undefined) ?? null;
    },
  };
}
