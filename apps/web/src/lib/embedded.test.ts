import { renderHook } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { mintLinks, mintRequests } from "@/test/fake-links";
import { discovery, env, fakeFrame, SHELL, shellState } from "@/test/fake-shell";
import { mockApi } from "@/test/mock-api";
import { frameToken } from "./auth-transport";
import {
  EMBED_STORAGE_KEY,
  postTokenToOpener,
  readEmbedCandidate,
  routePathOf,
  sessionStorageOrNull,
  setEmbeddedController,
  startEmbedded,
  stripEmbedParams,
  useEmbedded,
  useEmbeddedSend,
  waitForShellState,
} from "./embedded";
import { signedUrl } from "./signed-url";

function memoryStorage(entries: Record<string, string> = {}): Storage {
  const m = new Map(Object.entries(entries));
  return {
    get length() {
      return m.size;
    },
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => void m.delete(k),
    setItem: (k, v) => void m.set(k, v),
  };
}

/** Storage under the legacy "block third-party cookies" setting: every access throws. */
function throwingStorage(): Storage {
  const fail = () => {
    throw new DOMException("The operation is insecure.", "SecurityError");
  };
  return {
    get length(): number {
      return fail();
    },
    clear: fail,
    getItem: fail,
    key: fail,
    removeItem: fail,
    setItem: fail,
  };
}

const at = (search: string) => ({ search }) as Location;
const ancestors = (...origins: string[]) => origins as unknown as DOMStringList;

afterEach(() => {
  setEmbeddedController(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test("not framed → not embedded, nothing posted", () => {
  const storage = memoryStorage();
  expect(readEmbedCandidate(at(`?embed=${SHELL}&v=1`), storage, false)).toBeNull();
  expect(storage.getItem(EMBED_STORAGE_KEY)).toBeNull();
});

test("an embed origin the server doesn't allow → nothing posted, not embedded", () => {
  const { win, posted } = fakeFrame();
  const c = readEmbedCandidate(at("?embed=https://evil.example&v=1"), memoryStorage(), true);
  expect(c).toEqual({ shellOrigin: "https://evil.example", v: 1 });
  expect(startEmbedded(c as NonNullable<typeof c>, discovery, win)).toBeNull();
  expect(posted).toEqual([]);
});

test.each([
  ["a path", `${SHELL}/x`],
  ["a trailing slash", `${SHELL}/`],
  ["credentials", "https://u:p@web.runbrownie.com"],
  ["not a URL", "web.runbrownie.com"],
  ["javascript:", "javascript:alert(1)"],
])("an embed with %s is not a candidate", (_, embed) => {
  const search = `?embed=${encodeURIComponent(embed)}&v=1`;
  expect(readEmbedCandidate(at(search), memoryStorage(), true)).toBeNull();
});

test("a popup whose embed isn't an allowed origin posts nothing", () => {
  const opener = { postMessage: vi.fn() } as unknown as Window;
  const posted = postTokenToOpener(
    "tok",
    { shellOrigin: "https://evil.example", v: 1 },
    discovery,
    opener,
  );
  expect(posted).toBe(false);
  expect(opener.postMessage).not.toHaveBeenCalled();
});

test("a popup with an allowed embed posts signed-in to exactly that origin", () => {
  const opener = { postMessage: vi.fn() } as unknown as Window;
  expect(postTokenToOpener("tok", { shellOrigin: SHELL, v: 1 }, discovery, opener)).toBe(true);
  expect(opener.postMessage).toHaveBeenCalledExactlyOnceWith(
    { brownie: "shell", v: 1, type: "signed-in", token: "tok" },
    SHELL,
  );
});

test("a popup with no opener posts nothing", () => {
  expect(postTokenToOpener("tok", { shellOrigin: SHELL, v: 1 }, discovery, null)).toBe(false);
});

test("an allowed embed origin posts ready to exactly that origin", () => {
  const { win, posted } = fakeFrame();
  const c = readEmbedCandidate(
    at(`?embed=${encodeURIComponent(SHELL)}&v=1`),
    memoryStorage(),
    true,
  );
  expect(startEmbedded(c as NonNullable<typeof c>, discovery, win)).not.toBeNull();
  expect(posted).toEqual([
    {
      data: { brownie: "shell", v: 1, type: "ready", contract: { version: 1, min: 1 } },
      targetOrigin: SHELL,
    },
  ]);
});

test("every send goes to the shell origin in the negotiated envelope", () => {
  const { win, posted } = fakeFrame();
  const controller = startEmbedded({ shellOrigin: SHELL, v: 1 }, discovery, win);
  controller?.send({ type: "route", path: "/inbox" });
  expect(posted.at(-1)).toEqual({
    data: { brownie: "shell", v: 1, type: "route", path: "/inbox" },
    targetOrigin: SHELL,
  });
});

test("storage that throws doesn't break embedded mode", () => {
  const { win, receive } = fakeFrame();
  const c = readEmbedCandidate(at(`?embed=${SHELL}&v=1`), throwingStorage(), true);
  expect(c).toEqual({ shellOrigin: SHELL, v: 1 });
  const controller = startEmbedded(c as NonNullable<typeof c>, discovery, win);
  setEmbeddedController(controller);
  receive(env({ type: "token", token: "shell-tok" }));
  receive(env({ type: "shell-state", ...shellState }));
  expect(controller?.state()).toEqual(shellState);
  expect(frameToken()).toBe("shell-tok");
});

test("a window whose sessionStorage can't be read still reads the URL's embed", () => {
  vi.spyOn(window, "sessionStorage", "get").mockImplementation(() => {
    throw new DOMException("The operation is insecure.", "SecurityError");
  });
  expect(readEmbedCandidate(at(`?embed=${SHELL}&v=1`), sessionStorageOrNull(), true)).toEqual({
    shellOrigin: SHELL,
    v: 1,
  });
});

test("framed with no URL params and storage that throws → not a candidate", () => {
  expect(readEmbedCandidate(at(""), throwingStorage(), true)).toBeNull();
});

test("a real ancestor origin that disagrees with embed is refused", () => {
  const search = `?embed=${SHELL}&v=1`;
  expect(
    readEmbedCandidate(at(search), memoryStorage(), true, ancestors("https://evil.example")),
  ).toBeNull();
  expect(readEmbedCandidate(at(search), memoryStorage(), true, ancestors(SHELL))).toEqual({
    shellOrigin: SHELL,
    v: 1,
  });
});

test("a window that isn't framed is never started and posts nothing", () => {
  const posted: unknown[] = [];
  const win = Object.assign(new EventTarget(), {
    postMessage: (data: unknown, targetOrigin: string) => posted.push({ data, targetOrigin }),
  }) as unknown as Window;
  Object.assign(win, { parent: win });
  expect(startEmbedded({ shellOrigin: SHELL, v: 1 }, discovery, win)).toBeNull();
  expect(posted).toEqual([]);
});

test("ancestorOrigins reporting 'null' (Firefox with no-referrer) falls back to embed", () => {
  const read = (embed: string) =>
    readEmbedCandidate(at(`?embed=${embed}&v=1`), memoryStorage(), true, ancestors("null"));
  expect(read(SHELL)).toEqual({ shellOrigin: SHELL, v: 1 });
  // The embed is still checked against the server's allowed origins.
  const { win, posted } = fakeFrame();
  const evil = read("https://evil.example");
  expect(evil).toEqual({ shellOrigin: "https://evil.example", v: 1 });
  expect(startEmbedded(evil as NonNullable<typeof evil>, discovery, win)).toBeNull();
  expect(posted).toEqual([]);
});

test.each([0, 2])("a version outside the server's range (v=%i) → not embedded", (v) => {
  const { win, posted } = fakeFrame();
  expect(startEmbedded({ shellOrigin: SHELL, v }, discovery, win)).toBeNull();
  expect(postTokenToOpener("tok", { shellOrigin: SHELL, v }, discovery, win.parent)).toBe(false);
  expect(posted).toEqual([]);
});

test.each(["", "1.5", "x", "-1"])("a malformed version (v=%j) is not a candidate", (v) => {
  expect(readEmbedCandidate(at(`?embed=${SHELL}&v=${v}`), memoryStorage(), true)).toBeNull();
});

test("embedded only after a valid shell-state", () => {
  const { win, receive } = fakeFrame();
  setEmbeddedController(startEmbedded({ shellOrigin: SHELL, v: 1 }, discovery, win));
  const { result } = renderHook(() => ({ state: useEmbedded(), send: useEmbeddedSend() }));
  expect(result.current).toEqual({ state: null, send: null });

  receive(env({ type: "shell-state", ...shellState, theme: "sepia" }));
  receive(env({ type: "shell-state", ...shellState }, 2));
  receive({ type: "shell-state", ...shellState });
  expect(result.current).toEqual({ state: null, send: null });

  receive(env({ type: "shell-state", ...shellState }));
  expect(result.current.state).toEqual(shellState);
  expect(result.current.send).toBeTypeOf("function");
});

test("a shell-state from the right origin but another window is dropped", () => {
  const { win, receive } = fakeFrame();
  const controller = startEmbedded({ shellOrigin: SHELL, v: 1 }, discovery, win);
  const popup = { postMessage: () => {} };
  receive(env({ type: "shell-state", ...shellState }), SHELL, popup);
  receive(env({ type: "token", token: "popup-tok" }), SHELL, popup);
  expect(controller?.state()).toBeNull();
  expect(frameToken()).toBeNull();
});

test("a shell-state from another origin is dropped", () => {
  const { win, receive } = fakeFrame();
  const controller = startEmbedded({ shellOrigin: SHELL, v: 1 }, discovery, win);
  receive(env({ type: "shell-state", ...shellState }), "https://evil.example");
  receive(env({ type: "token", token: "evil-tok" }), "https://evil.example");
  expect(controller?.state()).toBeNull();
  expect(frameToken()).toBeNull();
});

test("a navigate from the shell reaches its handler, and nothing after unsubscribing", () => {
  const { win, receive } = fakeFrame();
  const controller = startEmbedded({ shellOrigin: SHELL, v: 1 }, discovery, win);
  const paths: string[] = [];
  const off = controller?.on("navigate", (m) => paths.push(m.path));
  receive(env({ type: "navigate", path: "/tasks/T-1" }));
  receive(env({ type: "navigate", path: "//evil.example" }));
  receive(env({ type: "navigate", path: "javascript:alert(1)" }));
  off?.();
  receive(env({ type: "navigate", path: "/inbox" }));
  expect(paths).toEqual(["/tasks/T-1"]);
});

test("a message type this frame doesn't know, from the shell, is ignored", () => {
  const { win, receive, types } = fakeFrame();
  const controller = startEmbedded({ shellOrigin: SHELL, v: 1 }, discovery, win);
  receive(env({ type: "shell-state", ...shellState }));
  receive(env({ type: "future", token: "future-tok", theme: "light" }));
  expect(frameToken()).toBeNull();
  expect(controller?.state()).toEqual(shellState);
  expect(types()).toEqual(["ready"]);
  receive(env({ type: "token", token: "shell-tok" }));
  expect(frameToken()).toBe("shell-tok");
});

test("after a reload the stored candidate is used", () => {
  const storage = memoryStorage();
  const first = readEmbedCandidate(at(`?embed=${SHELL}&v=1`), storage, true);
  expect(readEmbedCandidate(at(""), storage, true)).toEqual(first);
});

test("a tampered stored candidate is not used", () => {
  const storage = memoryStorage({
    [EMBED_STORAGE_KEY]: JSON.stringify({ shellOrigin: `${SHELL}/x`, v: 1 }),
  });
  expect(readEmbedCandidate(at(""), storage, true)).toBeNull();
});

test("waiting for the first shell-state gives up after the timeout", async () => {
  vi.useFakeTimers();
  const { win } = fakeFrame();
  const controller = startEmbedded({ shellOrigin: SHELL, v: 1 }, discovery, win);
  const waited = waitForShellState(controller as NonNullable<typeof controller>, 3000);
  await vi.advanceTimersByTimeAsync(3000);
  await expect(waited).resolves.toBeNull();
});

test("waiting for the first shell-state resolves with it", async () => {
  const { win, receive } = fakeFrame();
  const controller = startEmbedded({ shellOrigin: SHELL, v: 1 }, discovery, win);
  const waited = waitForShellState(controller as NonNullable<typeof controller>, 3000);
  receive(env({ type: "shell-state", ...shellState }));
  await expect(waited).resolves.toEqual(shellState);
});

test.each([
  ["/inbox?embed=https%3A%2F%2Fweb.runbrownie.com&v=1", "/inbox"],
  ["/inbox?a=b%20c&embed=x&v=1&z=1#h", "/inbox?a=b%20c&z=1#h"],
  ["/tasks/T-1#c", "/tasks/T-1#c"],
  ["/?v=1", "/"],
])("stripEmbedParams(%j) is %j", (input, expected) => {
  expect(stripEmbedParams(input)).toBe(expected);
});

const long = (n: number) => "a".repeat(n);

test.each([
  ["a path within the cap, stripped", `/tasks?q=1&embed=${SHELL}&v=1#h`, "/tasks?q=1#h"],
  ["exactly the cap", `/${long(2047)}`, `/${long(2047)}`],
  ["over the cap: the pathname alone", `/tasks/T-1?q=${long(2048)}#h`, "/tasks/T-1"],
  ["a pathname over the cap: nothing", `/${long(2048)}?q=1`, null],
])("routePathOf: %s", (_, href, expected) => {
  expect(routePathOf(href)).toBe(expected);
});

test("a token for another session drops the links minted for the last; the same token keeps them", async () => {
  const api = mockApi({ "POST /api/links": mintLinks() });
  const { win, receive } = fakeFrame();
  startEmbedded({ shellOrigin: SHELL, v: 1 }, discovery, win);
  receive(env({ type: "token", token: "alice-tok" }));
  const first = await signedUrl("/api/agents/a/avatar.svg?v=1");
  receive(env({ type: "token", token: "alice-tok" }));
  expect(await signedUrl("/api/agents/a/avatar.svg?v=1")).toBe(first);
  receive(env({ type: "token", token: "bob-tok" }));
  expect(await signedUrl("/api/agents/a/avatar.svg?v=1")).not.toBe(first);
  expect(mintRequests(api.calls)).toHaveLength(2);
});
