import { screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { z } from "zod";
import { apiFetch } from "@/lib/api-fetch";
import { bootEmbedded, embeddedState, setEmbeddedController } from "@/lib/embedded";
import { createQueryClient } from "@/lib/query-client";
import { sessionQueryOptions } from "@/lib/session";
import { discovery, env, fakeFrame, SHELL, shellState } from "@/test/fake-shell";
import { json, mockApi } from "@/test/mock-api";
import { alice, renderApp } from "@/test/render-app";

const auth = vi.hoisted(() => ({ signOut: vi.fn(async () => ({ data: null, error: null })) }));
vi.mock("@/lib/auth-client", () => ({ authClient: auth }));
vi.mock("@/lib/ws", () => ({
  connectWs: () => ({ close() {}, status: () => "open", send: () => true }),
}));

afterEach(() => {
  setEmbeddedController(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  auth.signOut.mockClear();
});

const unauthorized = () => json({ error: { code: "unauthorized", message: "no" } }, 401);

/**
 * The network under the frame's own fetch: `/api/me` answers Alice only to `Bearer <token>` (null: never), and
 * `authOfMe()` lists the `authorization` each `/api/me` request carried.
 */
function network(token: string | null) {
  const api = mockApi({
    "GET /api/shell": () => json(discovery),
    "GET /api/inbox/unread-count": () => json({ count: 4, byAgent: {} }),
  });
  const inner = vi.mocked(fetch);
  const authOf = (init?: RequestInit) => new Headers(init?.headers).get("authorization");
  api.on("GET /api/me", () =>
    token !== null && authOf(inner.mock.lastCall?.[1]) === `Bearer ${token}`
      ? json(alice.user)
      : unauthorized(),
  );
  const authOfMe = () =>
    inner.mock.calls.filter(([url]) => url === "/api/me").map(([, init]) => authOf(init));
  return { api, authOfMe, inner };
}

const signedInMsg = (token: string) => ({
  data: env({ type: "signed-in", token }),
  targetOrigin: SHELL,
});

/** A booted frame that has had the shell's `token` and first `shell-state`. */
async function embeddedFrame(path = "/") {
  const frame = fakeFrame(`?embed=${encodeURIComponent(SHELL)}&v=1`);
  const booted = bootEmbedded(async () => discovery, frame.win);
  await waitFor(() => expect(frame.types()).toEqual(["ready"]));
  frame.receive(env({ type: "token", token: "shell-tok" }));
  frame.receive(env({ type: "shell-state", ...shellState }));
  await booted;
  return { frame, ...renderApp(path, alice) };
}

test("a candidate doesn't check its session before the handshake", async () => {
  const { authOfMe } = network("shell-tok");
  const frame = fakeFrame(`?embed=${encodeURIComponent(SHELL)}&v=1`);
  const booted = bootEmbedded(async () => discovery, frame.win);
  const { router } = renderApp("/", undefined);
  await waitFor(() => expect(frame.types()).toEqual(["ready"]));
  expect(authOfMe()).toEqual([]);
  expect(screen.queryByLabelText("Email")).not.toBeInTheDocument();

  frame.receive(env({ type: "token", token: "shell-tok" }));
  frame.receive(env({ type: "shell-state", ...shellState }));
  await booted;
  await waitFor(() => expect(router.state.location.pathname).toBe("/inbox"));
  expect(authOfMe()[0]).toBe("Bearer shell-tok");
  expect(authOfMe().every((a) => a === "Bearer shell-tok")).toBe(true);
});

test("after the held check succeeds the frame tells the shell it is signed in", async () => {
  network("shell-tok");
  const frame = fakeFrame(`?embed=${encodeURIComponent(SHELL)}&v=1`);
  const booted = bootEmbedded(async () => discovery, frame.win);
  await waitFor(() => expect(frame.types()).toEqual(["ready"]));
  frame.receive(env({ type: "token", token: "shell-tok" }));
  frame.receive(env({ type: "shell-state", ...shellState }));
  await booted;
  const qc = createQueryClient({ queries: { retry: false } });
  await qc.fetchQuery(sessionQueryOptions);
  expect(frame.posted.filter((p) => (p.data as { type: string }).type !== "ready")).toEqual([
    signedInMsg("shell-tok"),
  ]);
});

test("after the held check fails the frame tells the shell it is signed out", async () => {
  const { authOfMe } = network(null);
  const frame = fakeFrame(`?embed=${encodeURIComponent(SHELL)}&v=1`);
  const booted = bootEmbedded(async () => discovery, frame.win);
  await waitFor(() => expect(frame.types()).toEqual(["ready"]));
  frame.receive(env({ type: "token", token: "expired-tok" }));
  frame.receive(env({ type: "shell-state", ...shellState }));
  await booted;
  const qc = createQueryClient({ queries: { retry: false } });
  await expect(qc.fetchQuery(sessionQueryOptions)).resolves.toBeNull();
  expect(frame.types()).toEqual(["ready", "signed-out"]);
  // The refused token is dropped: the next check goes without it.
  await qc.fetchQuery({ ...sessionQueryOptions, staleTime: 0 });
  expect(authOfMe()).toEqual(["Bearer expired-tok", null]);
});

test("a new token from the shell is checked at once with that bearer", async () => {
  const { api, authOfMe } = network("shell-tok");
  const { frame } = await embeddedFrame("/inbox");
  await screen.findByRole("heading", { level: 1, name: "Inbox" });
  const before = authOfMe().length;
  api.on("GET /api/me", () => json(alice.user));
  frame.receive(env({ type: "token", token: "new-tok" }));
  await waitFor(() => expect(authOfMe().slice(before)).toContain("Bearer new-tok"));
});

test("a candidate that never hears from the shell boots as in its own tab after 3 s", async () => {
  vi.useFakeTimers();
  const { authOfMe } = network(null);
  const frame = fakeFrame(`?embed=${encodeURIComponent(SHELL)}&v=1`);
  void bootEmbedded(async () => discovery, frame.win);
  const qc = createQueryClient({ queries: { retry: false } });
  const check = qc.fetchQuery(sessionQueryOptions);
  await vi.advanceTimersByTimeAsync(2999);
  expect(authOfMe()).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  await expect(check).resolves.toBeNull();
  expect(authOfMe()).toEqual([null]);

  // A shell that answers late is no longer heard: the frame stays as in its own tab.
  frame.receive(env({ type: "token", token: "late-tok" }));
  frame.receive(env({ type: "shell-state", ...shellState }));
  expect(embeddedState()).toBeNull();
  expect(frame.types()).toEqual(["ready"]);
});

test("a frame whose embed the server doesn't allow checks its session at once and posts nothing", async () => {
  const { authOfMe } = network(null);
  const frame = fakeFrame(`?embed=${encodeURIComponent("https://evil.example")}&v=1`);
  await bootEmbedded(async () => discovery, frame.win);
  const qc = createQueryClient({ queries: { retry: false } });
  await expect(qc.fetchQuery(sessionQueryOptions)).resolves.toBeNull();
  expect(authOfMe()).toEqual([null]);
  expect(frame.posted).toEqual([]);
});

test("a frame whose real parent isn't its allowed embed posts nothing", async () => {
  vi.useFakeTimers();
  const frame = fakeFrame(`?embed=${encodeURIComponent(SHELL)}&v=1`);
  Object.assign(frame.win.location, { ancestorOrigins: ["https://evil.example"] });
  const booted = bootEmbedded(async () => discovery, frame.win);
  await vi.advanceTimersByTimeAsync(3000);
  await booted;
  expect(frame.posted).toEqual([]);
});

test("the frame's token is never sent to another origin", async () => {
  const { inner } = network("shell-tok");
  await embeddedFrame();
  inner.mockClear();
  const any = z.unknown();
  await apiFetch("/x", { baseUrl: "https://elsewhere.example", schema: any }).catch(() => {});
  await apiFetch("/api/agents", { schema: any }).catch(() => {});
  const authOf = (url: string) =>
    inner.mock.calls
      .filter(([u]) => u === url)
      .map(([, init]) => new Headers(init?.headers).get("authorization"));
  expect(authOf("https://elsewhere.example/x")).toEqual([null]);
  expect(authOf("/api/agents")).toEqual(["Bearer shell-tok"]);
});

test("the frame tells the shell its route, without the embed parameters, and its title", async () => {
  network("shell-tok");
  const { frame, router } = await embeddedFrame(`/tasks?embed=${encodeURIComponent(SHELL)}&v=1#t`);
  await waitFor(() =>
    expect(frame.posted).toContainEqual({
      data: env({ type: "route", path: "/tasks#t" }),
      targetOrigin: SHELL,
    }),
  );
  await router.navigate({ to: "/inbox" });
  await waitFor(() =>
    expect(frame.posted).toContainEqual({
      data: env({ type: "route", path: "/inbox" }),
      targetOrigin: SHELL,
    }),
  );
  await waitFor(() =>
    expect(frame.posted).toContainEqual({
      data: env({ type: "title", title: "Inbox · mindmount" }),
      targetOrigin: SHELL,
    }),
  );
  expect(document.title).toBe("Inbox · mindmount");
});

test("the frame tells the shell its unread count", async () => {
  network("shell-tok");
  const { frame } = await embeddedFrame("/inbox");
  await waitFor(() =>
    expect(frame.posted).toContainEqual({
      data: env({ type: "unread", count: 4 }),
      targetOrigin: SHELL,
    }),
  );
});

test("a navigate from the shell routes in the app, and a path off this server is dropped", async () => {
  network("shell-tok");
  const { frame, router } = await embeddedFrame("/inbox");
  await screen.findByRole("heading", { level: 1, name: "Inbox" });
  frame.receive(env({ type: "navigate", path: "/settings/team?x=1" }));
  await waitFor(() => expect(router.state.location.href).toBe("/settings/team?x=1"));
  await waitFor(() => expect(router.state.status).toBe("idle"));
  frame.receive(env({ type: "navigate", path: "//evil.example/x" }));
  await waitFor(() => expect(router.state.status).toBe("idle"));
  expect(router.state.location.href).toBe("/settings/team?x=1");
});

test("a sign-out from the shell signs out and tells the shell", async () => {
  const { api } = network("shell-tok");
  const { frame, router } = await embeddedFrame("/inbox");
  await screen.findByRole("heading", { level: 1, name: "Inbox" });
  api.on("GET /api/me", unauthorized);
  const before = frame.posted.length;
  frame.receive(env({ type: "sign-out" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/sign-in"));
  expect(auth.signOut).toHaveBeenCalledOnce();
  expect(frame.types().slice(before)).toContain("signed-out");
});
