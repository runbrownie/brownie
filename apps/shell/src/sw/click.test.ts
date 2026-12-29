// The shell worker's titles and clicks, end to end through the shared worker: a fake worker scope, the real store.
import { installWorker } from "@brownie/shared/push-worker";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { openStore, type Workspace } from "../lib/store.ts";
import { shellWorkerEnv } from "./env.ts";
import { fakeClient, fakeScope } from "./fake-scope.ts";

const SHELL = "https://web.runbrownie.com";

function workspace(host: string, patch: Partial<Workspace> = {}): Workspace {
  return {
    host,
    origin: `https://${host}`,
    name: "Brownie",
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

/** The worker of `host`'s scope, installed on a fake scope, with the server answering `status`. */
function workerFor(
  host: string,
  opts: { status?: number; windows?: ReturnType<typeof fakeClient>[] } = {},
) {
  const fetch = vi.fn(
    async (_url: RequestInfo | URL, _init?: RequestInit) =>
      new Response(null, { status: opts.status ?? 204 }),
  );
  const worker = fakeScope({ origin: SHELL, windows: opts.windows });
  installWorker(
    worker.self,
    shellWorkerEnv({ scope: `${SHELL}/w/${host}/`, build: "b1", assets: [], fetch, badge: {} }),
  );
  return { ...worker, fetch, openWindow: worker.scope.clients.openWindow };
}

const push = { title: "@cto: Needs a secret", body: "1 new", tag: "t:1", key: "t", newestId: "i1" };
const data = { url: "/tasks/T-1", key: "task:T-1", newestId: "i1", itemIds: ["i1"] };

describe("titles", () => {
  test("two workspaces named Brownie on the default name are told apart by host", async () => {
    await stored(workspace("a.example"), workspace("b.example", { order: 1 }));
    const a = workerFor("a.example");
    await a.push({ ...push, team: "" });
    const b = workerFor("b.example");
    await b.push({ ...push, team: "" });
    expect(a.scope.registration.showNotification.mock.calls[0]?.[0]).toBe(
      "Brownie (a.example) · @cto: Needs a secret",
    );
    expect(b.scope.registration.showNotification.mock.calls[0]?.[0]).toBe(
      "Brownie (b.example) · @cto: Needs a secret",
    );
  });

  test("with one workspace the server's title is shown as sent", async () => {
    await stored(workspace("a.example"));
    const a = workerFor("a.example");
    await a.push({ ...push, team: "" });
    expect(a.scope.registration.showNotification.mock.calls[0]?.[0]).toBe("@cto: Needs a secret");
  });
});

describe("clicks", () => {
  test("a click opens the workspace's page and marks its items read on its own server", async () => {
    await stored(workspace("a.example"));
    const a = workerFor("a.example", { windows: [] });
    await a.click(data);
    expect(a.openWindow).toHaveBeenCalledWith("/w/a.example/tasks/T-1");
    expect(a.fetch).toHaveBeenCalledTimes(1);
    expect(a.fetch.mock.calls[0]?.[0]).toBe("https://a.example/api/inbox/i1/read");
  });

  test("a click routes an open window of the app to the workspace's page", async () => {
    await stored(workspace("a.example"));
    const win = fakeClient(`${SHELL}/w/b.example/inbox`);
    const a = workerFor("a.example", { windows: [win] });
    await a.click(data);
    expect(win.postMessage).toHaveBeenCalledWith({ type: "open", url: "/w/a.example/tasks/T-1" });
    expect(win.focus).toHaveBeenCalled();
    expect(a.openWindow).not.toHaveBeenCalled();
  });

  test("a push for a workspace removed while offline still shows a notification, and its click opens the app", async () => {
    await stored(workspace("b.example"));
    // a.example's worker is still registered, but the workspace is gone from the store.
    const a = workerFor("a.example", { windows: [] });
    await a.push({ ...push, url: "/tasks/T-1", unread: 2 });
    expect(a.scope.registration.showNotification).toHaveBeenCalledTimes(1);
    await a.click(data);
    expect(a.openWindow).toHaveBeenCalledWith("/");
    // No token, nothing marked read.
    expect(a.fetch).not.toHaveBeenCalled();
  });

  test.each([[[]], [[fakeClient(`${SHELL}/w/a.example/`)]]])(
    "an expired token (401 on mark-read) does not stop the click",
    async (windows) => {
      await stored(workspace("a.example"));
      const a = workerFor("a.example", { status: 401, windows });
      await a.click(data);
      expect(a.fetch).toHaveBeenCalledTimes(1);
      const [win] = windows;
      if (win) expect(win.focus).toHaveBeenCalled();
      else expect(a.openWindow).toHaveBeenCalledWith("/w/a.example/tasks/T-1");
    },
  );
});
