import type { Project } from "@brownie/shared";
import { act, renderHook } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import {
  changeAgent,
  useAgentChanges,
  useChangesOnScreen,
} from "@/features/projects/agent-changes";
import { showDeleteProject, startDelete, useDeletes } from "@/features/projects/deletes";
import { signOut } from "@/features/session/sign-out";
import { authClient } from "@/lib/auth-client";
import { frameToken, setFrameToken } from "@/lib/auth-transport";
import { createQueryClient } from "@/lib/query-client";
import { refreshSession } from "@/lib/session";
import { signedUrl } from "@/lib/signed-url";
import { mintLinks, mintRequests } from "@/test/fake-links";
import { json, mockApi } from "@/test/mock-api";
import { refFor } from "@/test/refs";
import { alice } from "@/test/render-app";
import { embedShell } from "@/test/render-embedded";

vi.mock("@/lib/auth-client", () => ({
  authClient: { signOut: vi.fn(async () => ({ data: null, error: null })) },
}));

test("signing out forgets the previous user's principals, agents and chats, so the next user in the tab sees none of them", async () => {
  const qc = createQueryClient({ queries: { retry: false } });
  // What the previous user's shell had loaded: their own Chief of Staff is visible only to them.
  const hiddenChief = { ref: refFor("alice-cos"), handle: "alice-chief-of-staff", kind: "agent" };
  qc.setQueryData(["session"], alice);
  qc.setQueryData(["principals"], [hiddenChief]);
  qc.setQueryData(["agents", false], [{ ref: hiddenChief.ref }]);
  qc.setQueryData(["chats", hiddenChief.ref], { messages: [] });
  const api = mockApi({
    "GET /api/me": () => json({ error: { code: "unauthorized", message: "no" } }, 401),
  });

  await signOut(qc);
  expect(qc.getQueryData(["session"])).toBeNull();

  const bob = { ...alice.user, id: "u2", name: "Bob", handle: "bob", ref: refFor("bob") };
  api.on("GET /api/me", () => json(bob));
  await refreshSession(qc);

  expect(qc.getQueryData(["session"])).toEqual({ user: bob });
  const left = qc
    .getQueryCache()
    .getAll()
    .map((q) => q.queryKey);
  expect(left).toEqual([["session"]]);
});

test("signing out forgets the changes of a project's agents, on their way or failed", async () => {
  const qc = createQueryClient({ queries: { retry: false } });
  const [ada, dev] = ["ada", "dev"].map((handle) => ({
    ref: refFor(handle),
    handle,
    name: handle,
  }));
  if (!ada || !dev) throw new Error("no agents");
  mockApi({
    [`PUT /api/projects/p1/agents/${ada.ref}`]: () =>
      json({ error: { code: "internal", message: "boom" } }, 500),
    [`PUT /api/projects/p1/agents/${dev.ref}`]: () => new Promise(() => {}),
    "GET /api/me": () => json({ error: { code: "unauthorized", message: "no" } }, 401),
  });
  const { result } = renderHook(() => {
    useChangesOnScreen("p1", true);
    return useAgentChanges("p1");
  });
  await act(() => changeAgent(qc, "p1", "add", ada));
  act(() => void changeAgent(qc, "p1", "add", dev));
  expect([...result.current.failed.keys()]).toEqual([ada.ref]);
  expect([...result.current.running.keys()]).toEqual([dev.ref]);

  await act(() => signOut(qc));
  expect(result.current.failed.size).toBe(0);
  expect(result.current.running.size).toBe(0);
  expect(result.current.said).toBe("");
});

test("signing out closes the delete dialog and forgets the deletes that run", async () => {
  const qc = createQueryClient({ queries: { retry: false } });
  const project: Project = {
    id: "p1",
    name: "Brownie",
    folder: "brownie",
    description: "",
    agents: [],
    hostAccess: false,
    blocked: false,
    createdBy: null,
    createdAt: "2026-12-10T10:00:00.000Z",
    archived: { at: "2026-12-20T10:00:00.000Z", by: null },
    deletion: null,
  };
  mockApi({
    "POST /api/projects/p1/delete": () => new Promise(() => {}),
    "GET /api/me": () => json({ error: { code: "unauthorized", message: "no" } }, 401),
  });
  const { result } = renderHook(() => useDeletes());
  act(() => showDeleteProject(project));
  act(() => void startDelete(qc, project, "Brownie"));
  expect(result.current.dialog?.open).toBe(true);
  expect([...result.current.started.keys()]).toEqual(["p1"]);

  await act(() => signOut(qc));
  expect(result.current.dialog).toBeUndefined();
  expect(result.current.started.size).toBe(0);
});

const signedOutSent = (shell: ReturnType<typeof embedShell>) =>
  shell.sent().some((m) => m.type === "signed-out");

test("embedded, a sign-out the server ended tells the shell signed-out", async () => {
  mockApi({ "GET /api/me": () => json({ error: { code: "unauthorized", message: "no" } }, 401) });
  const shell = embedShell();
  setFrameToken("shell-tok");
  await expect(signOut(createQueryClient({ queries: { retry: false } }))).resolves.toBe(true);
  expect(signedOutSent(shell)).toBe(true);
  expect(frameToken()).toBeNull();
});

test.each([
  ["answers with an error", async () => ({ data: null, error: { status: 500, statusText: "x" } })],
  [
    "throws",
    async () => {
      throw new TypeError("Failed to fetch");
    },
  ],
])("embedded, a sign-out whose server call %s leaves the shell's token alone", async (_, fail) => {
  vi.mocked(authClient.signOut).mockImplementationOnce(fail as typeof authClient.signOut);
  mockApi({ "GET /api/me": () => json(alice.user) });
  const shell = embedShell();
  setFrameToken("shell-tok");
  await expect(signOut(createQueryClient({ queries: { retry: false } }))).resolves.toBe(false);
  expect(signedOutSent(shell)).toBe(false);
  expect(frameToken()).toBe("shell-tok");
});

test("a link minted before sign-out isn't reused for the next person: a new mint request goes out", async () => {
  const qc = createQueryClient({ queries: { retry: false } });
  const api = mockApi({
    "POST /api/links": mintLinks(),
    "GET /api/me": () => json({ error: { code: "unauthorized", message: "no" } }, 401),
  });
  const path = "/api/agents/a/avatar.svg?v=1";
  const alices = await signedUrl(path);
  expect(await signedUrl(path)).toBe(alices);
  expect(mintRequests(api.calls)).toHaveLength(1);

  await signOut(qc);

  const bobs = await signedUrl(path);
  expect(bobs).not.toBe(alices);
  expect(mintRequests(api.calls)).toEqual([[path], [path]]);
});
