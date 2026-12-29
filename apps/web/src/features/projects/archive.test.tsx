import { MAY_STILL_HAVE_ACCESS, type Project } from "@brownie/shared";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { TOASTER_LABEL } from "@/components/ui/toaster";
import { resetArchive } from "@/features/projects/archive";
import type { WsOptions } from "@/lib/ws";
import { clearToasts, toastTimersDone } from "@/test/clear-toasts";
import { json, mockApi } from "@/test/mock-api";
import { alice, renderApp } from "@/test/render-app";

afterAll(toastTimersDone);

vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
const ws = vi.hoisted(() => ({ onMessage: undefined as WsOptions["onMessage"] | undefined }));
vi.mock("@/lib/ws", () => ({
  connectWs: (o: WsOptions) => {
    ws.onMessage = o.onMessage;
    return { close() {}, status: () => "open", send: () => true };
  },
}));

beforeEach(() => localStorage.clear());
afterEach(async () => {
  vi.useRealTimers();
  act(() => resetArchive());
  await clearToasts();
  vi.unstubAllGlobals();
});

const AT = new Date(new Date().getFullYear(), 11, 20, 12).toISOString();
const agents = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ ref: `a${i}`, sessions: 0, spawned: 0, host: false }));

const project = (name: string, over: Partial<Project> = {}): Project => ({
  id: `id-${name}`,
  name,
  folder: "folder",
  description: "",
  agents: [],
  hostAccess: false,
  blocked: false,
  createdBy: null,
  createdAt: "2026-12-10T10:00:00.000Z",
  archived: null,
  deletion: null,
  ...over,
});
const old = (name: string, over: Partial<Project> = {}) =>
  project(name, { archived: { at: AT, by: null }, ...over });

const failure = (status: number, code: string, message: string) =>
  json({ error: { code, message } }, status);
/** A request that stays open until it is answered. */
function held() {
  let answer: (r: Response) => void = () => {};
  const response = new Promise<Response>((r) => (answer = r));
  return { handler: () => response, answer: (r: Response) => act(async () => answer(r)) };
}

/** A server that archives and restores the projects it has. */
function serve(initial: Project[]) {
  const state = { all: initial };
  const list = () =>
    json({
      projects: state.all.filter((p) => !p.archived),
      archived: state.all.filter((p) => p.archived),
      everyone: { blocked: false },
    });
  const api = mockApi({
    "GET /api/projects": list,
    "GET /api/projects/last-changes": () => json({ changes: {} }),
  });
  /** What the server does when it takes the request: the answer. */
  const apply = (id: string, to: "archive" | "restore") => {
    const was = state.all.find((p) => p.id === id) as Project;
    const now = { ...was, archived: to === "archive" ? { at: AT, by: null } : null };
    state.all = [now, ...state.all.filter((p) => p.id !== id)];
    return json(now);
  };
  for (const p of initial) {
    for (const to of ["archive", "restore"] as const) {
      api.on(`POST /api/projects/${p.id}/${to}`, () => apply(p.id, to));
    }
  }
  return { api, state, apply };
}

const posts = (api: ReturnType<typeof mockApi>) =>
  api.calls.filter((c) => c.method === "POST").map((c) => c.url);
const row = (name: string) => {
  // Not by the link's name: the sidebar has a "Brownie" link of its own.
  const found = [...document.querySelectorAll<HTMLElement>("[data-project-id]")].find(
    (r) => r.querySelector("bdi")?.textContent === name,
  );
  if (!found) throw new Error(`no row for ${name}`);
  return found;
};
// Plain strings, not role queries: a `waitFor` that retries those is slow enough to time out.
/** The group a list item is in. */
const groupOf = (el: Element) =>
  el.closest("ul")?.getAttribute("aria-label") === "Projects" ? "live" : "archived";
const where = (name: string) => groupOf(row(name));
/** The row whose link has the focus, with its group. */
const focused = () => {
  const link = document.activeElement?.closest("a");
  const li = link?.closest("[data-project-id]");
  return li ? `${groupOf(li)}: ${li.querySelector("bdi")?.textContent}` : "no row";
};
/** The toasts that aren't on their way out. */
const toasts = () =>
  [...document.querySelectorAll("[data-sonner-toast]:not([data-removed=true]) [data-title]")].map(
    (t) => t.textContent,
  );
const toaster = () => screen.getByRole("region", { name: new RegExp(TOASTER_LABEL) });
const said = (text: string) => within(toaster()).findByText(text);

async function open(name: string) {
  renderApp("/projects", alice);
  await waitFor(() => row(name));
}
async function archiveFromRow(name: string) {
  await userEvent.click(screen.getByRole("button", { name: `Actions for ${name}` }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Archive" }));
}
const restoreFromRow = (name: string) =>
  userEvent.click(screen.getByRole("button", { name: `Restore ${name}` }));

test("a row's menu archives a live project and restores an archived one; Everyone has none", async () => {
  serve([project("Brownie"), old("Launch")]);
  await open("Brownie");
  expect(within(row("Everyone")).queryByRole("button")).toBeNull();
  const items = async (name: string) => {
    await userEvent.click(screen.getByRole("button", { name: `Actions for ${name}` }));
    const labels = (await screen.findAllByRole("menuitem")).map((i) => i.textContent);
    await userEvent.keyboard("{Escape}");
    return labels;
  };
  expect(await items("Brownie")).toEqual(["Archive"]);
  expect(await items("Launch")).toEqual(["Restore", "Delete project…"]);
  // ⋯ sits beside the row's link, never inside it.
  for (const l of screen.getAllByRole("link")) expect(within(l).queryByRole("button")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Actions for Launch" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Restore" }));
  await waitFor(() => expect(where("Launch")).toBe("live"));
});

test.each([
  [0, "Archived Brownie", "Restored Brownie"],
  [
    1,
    "Archived Brownie. Its agent can't open it now.",
    "Restored Brownie. Its agent can open it again.",
  ],
  [
    6,
    "Archived Brownie. Its 6 agents can't open it now.",
    "Restored Brownie. Its 6 agents can open it again.",
  ],
])(
  "with %i agents, archive and restore say so, and each Undo does the opposite",
  async (count, archived, restored) => {
    const { api } = serve([project("Brownie", { agents: agents(count) })]);
    await open("Brownie");
    await archiveFromRow("Brownie");
    expect(await said(archived)).toBeInTheDocument();
    expect(where("Brownie")).toBe("archived");
    await userEvent.click(within(toaster()).getByRole("button", { name: "Undo" }));
    expect(await said(restored)).toBeInTheDocument();
    await waitFor(() => expect(where("Brownie")).toBe("live"));
    const restoredToast = within(toaster()).getByText(restored).closest("li") as HTMLElement;
    await userEvent.click(within(restoredToast).getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(where("Brownie")).toBe("archived"));
    expect(posts(api)).toEqual([
      "/api/projects/id-Brownie/archive",
      "/api/projects/id-Brownie/restore",
      "/api/projects/id-Brownie/archive",
    ]);
  },
);

test("an Undo that fails says what the server said, and the project stays archived", async () => {
  const { api } = serve([project("Brownie")]);
  const message = "Couldn't restore Brownie. The folder shared/folder needs repair on the drive.";
  api.on("POST /api/projects/id-Brownie/restore", () => failure(409, "project_blocked", message));
  await open("Brownie");
  await archiveFromRow("Brownie");
  await said("Archived Brownie");
  await userEvent.click(within(toaster()).getByRole("button", { name: "Undo" }));
  expect(await said(message)).toBeInTheDocument();
  expect(where("Brownie")).toBe("archived");
});

test.each([
  [
    "refused",
    409,
    "project_partly_deleted",
    "Brownie was partly deleted.",
    "Brownie was partly deleted.",
  ],
  ["broken", 500, "internal", "boom", "Couldn't restore Brownie. Try again."],
])(
  "a restore that is %s says so in a toast that goes by itself",
  async (_, status, code, message, text) => {
    const { api } = serve([old("Brownie")]);
    api.on("POST /api/projects/id-Brownie/restore", () => failure(status, code, message));
    await open("Brownie");
    await restoreFromRow("Brownie");
    expect(await said(text)).toBeInTheDocument();
    expect(within(toaster()).queryByRole("button", { name: "Close" })).toBeNull();
    expect(focused()).toBe("archived: Brownie");
  },
);

test("an archive that may have left access says so in a toast that stays until closed", async () => {
  const { api } = serve([project("Brownie", { agents: agents(2) })]);
  const message = `Couldn't archive Brownie, so its agents ${MAY_STILL_HAVE_ACCESS}.`;
  api.on("POST /api/projects/id-Brownie/archive", () => failure(409, "project_blocked", message));
  await open("Brownie");
  await archiveFromRow("Brownie");
  expect(await said(message)).toBeInTheDocument();
  expect(within(toaster()).getByRole("button", { name: "Close" })).toBeInTheDocument();
  await waitFor(() => expect(focused()).toBe("live: Brownie"));
});

test("while the server is asked, the row says so, holds its controls, and shows the time after 10 s", async () => {
  const { api, apply } = serve([project("Brownie")]);
  const archive = held();
  api.on("POST /api/projects/id-Brownie/archive", archive.handler);
  await open("Brownie");
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  const menu = screen.getByRole("button", { name: "Actions for Brownie" });
  await user.click(menu);
  await user.click(await screen.findByRole("menuitem", { name: "Archive" }));
  await waitFor(() => expect(row("Brownie")).toHaveTextContent("Archiving…"));
  expect(row("Brownie")).not.toHaveTextContent(/\d+s/);
  expect(menu).toHaveAttribute("aria-disabled", "true");
  await waitFor(() => expect(menu).toHaveFocus());
  await user.click(menu);
  expect(screen.queryByRole("menuitem")).toBeNull();
  // Nothing has moved: nobody's access is taken as gone before the server says so.
  expect(where("Brownie")).toBe("live");
  await act(() => vi.advanceTimersByTimeAsync(11_000));
  expect(row("Brownie")).toHaveTextContent(/Archiving… 1\ds/);
  await archive.answer(apply("id-Brownie", "archive"));
  await waitFor(() => expect(focused()).toBe("archived: Brownie"));
  expect(row("Brownie")).not.toHaveTextContent("Archiving…");
});

test("a restore on its way holds Restore and ⋯, and isn't sent twice", async () => {
  const { api } = serve([old("Launch")]);
  api.on("POST /api/projects/id-Launch/restore", held().handler);
  await open("Launch");
  await restoreFromRow("Launch");
  await waitFor(() => expect(row("Launch")).toHaveTextContent("Restoring…"));
  expect(row("Launch")).not.toHaveTextContent("Archived 20 Dec");
  const restore = screen.getByRole("button", { name: "Restore Launch" });
  expect(restore).toHaveAttribute("aria-disabled", "true");
  expect(screen.getByRole("button", { name: "Actions for Launch" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  await userEvent.click(restore);
  expect(posts(api)).toHaveLength(1);
});

test("two rows can be on their way at once, and each ends by itself", async () => {
  const { api, apply } = serve([project("Atlas"), project("Brownie")]);
  const atlas = held();
  const brownie = held();
  api.on("POST /api/projects/id-Atlas/archive", atlas.handler);
  api.on("POST /api/projects/id-Brownie/archive", brownie.handler);
  await open("Brownie");
  await archiveFromRow("Atlas");
  await archiveFromRow("Brownie");
  await waitFor(() => expect(row("Atlas")).toHaveTextContent("Archiving…"));
  expect(row("Brownie")).toHaveTextContent("Archiving…");
  await brownie.answer(apply("id-Brownie", "archive"));
  await waitFor(() => expect(where("Brownie")).toBe("archived"));
  expect(row("Atlas")).toHaveTextContent("Archiving…");
  await atlas.answer(apply("id-Atlas", "archive"));
  await waitFor(() => expect(where("Atlas")).toBe("archived"));
});

test("a restore from the keyboard leaves focus on the live row", async () => {
  serve([project("Atlas"), old("Launch")]);
  await open("Launch");
  act(() => screen.getByRole("button", { name: "Restore Launch" }).focus());
  await userEvent.keyboard("{Enter}");
  await waitFor(() => expect(focused()).toBe("live: Launch"));
});

test("when the row lands past the fifth archived one, Show all opens and it has the focus", async () => {
  const five = Array.from({ length: 5 }, (_, i) => old(`Old${i}`));
  const { api, state } = serve([...five, project("Zed")]);
  // Five others were archived after it, by the time the server answers for this one.
  const earlier = old("Zed", { archived: { at: "2020-01-01T00:00:00.000Z", by: null } });
  api.on("POST /api/projects/id-Zed/archive", () => {
    state.all = [...five, earlier];
    return json(earlier);
  });
  await open("Zed");
  await archiveFromRow("Zed");
  await waitFor(() => expect(focused()).toBe("archived: Zed"));
  expect(screen.queryByRole("button", { name: /^Show all/ })).toBeNull();
});

test("a project somebody else archived moves to Archived, with no toast", async () => {
  const { state } = serve([project("Brownie")]);
  await open("Brownie");
  state.all = [old("Brownie")];
  act(() => ws.onMessage?.({ type: "projects_changed", ids: ["id-Brownie"] }));
  await waitFor(() => expect(where("Brownie")).toBe("archived"));
  expect(document.querySelector("[data-sonner-toast]")).toBeNull();
});

test.each([
  ["running", { state: "running", startedAt: AT, by: null } as const, "Deleting…", []],
  ["stopped", { state: "stopped" } as const, "Couldn't finish deleting", ["Delete again…"]],
])("a %s delete shows on its row, with no Restore and no ⋯", async (_, deletion, text, offered) => {
  serve([old("Launch", { deletion })]);
  await open("Launch");
  expect(row("Launch")).toHaveTextContent(text);
  expect(
    within(row("Launch"))
      .queryAllByRole("button")
      .map((b) => b.textContent),
  ).toEqual(offered);
});

test.each([
  ["a restore", false, "Restoring…"],
  ["a delete", true, "Deleting…"],
])("%s that takes long shows its time, which isn't read out", async (_, runs, words) => {
  const launch = old("Launch", { agents: agents(2) });
  const { api, state, apply } = serve([launch]);
  const restore = held();
  api.on("POST /api/projects/id-Launch/restore", restore.handler);
  await open("Launch");
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  if (runs) {
    // Somebody else's.
    const startedAt = new Date().toISOString();
    state.all = [{ ...launch, deletion: { state: "running", startedAt, by: null } }];
    act(() => ws.onMessage?.({ type: "projects_changed", ids: ["id-Launch"] }));
  } else await user.click(screen.getByRole("button", { name: "Restore Launch" }));
  await waitFor(() => expect(row("Launch")).toHaveTextContent(words));
  await act(() => vi.advanceTimersByTimeAsync(11_000));
  expect(row("Launch")).toHaveTextContent(new RegExp(`${words} \\d.* · 2 agents`));
  expect(within(row("Launch")).getByRole("link")).toHaveAccessibleName(
    new RegExp(`${words}\\s·\\s2 agents$`),
  );
  if (runs) return;
  await restore.answer(apply("id-Launch", "restore"));
  await waitFor(() => expect(where("Launch")).toBe("live"));
});

test("a press on a held ⋯ opens no menu when the request ends", async () => {
  const { api } = serve([project("Brownie")]);
  const archive = held();
  api.on("POST /api/projects/id-Brownie/archive", archive.handler);
  await open("Brownie");
  await archiveFromRow("Brownie");
  await waitFor(() => expect(row("Brownie")).toHaveTextContent("Archiving…"));
  const menu = screen.getByRole("button", { name: "Actions for Brownie" });
  await userEvent.click(menu);
  act(() => menu.focus());
  await userEvent.keyboard("{Enter}");
  await archive.answer(failure(500, "internal", "boom"));
  await said("Couldn't archive Brownie. Try again.");
  expect(menu).not.toHaveAttribute("aria-disabled");
  expect(screen.queryByRole("menuitem")).toBeNull();
});

test("a slow answer leaves focus where the person has moved to", async () => {
  const others = Array.from({ length: 7 }, (_, i) => project(`Other${i}`));
  const { api, apply } = serve([...others, old("Launch")]);
  const restore = held();
  api.on("POST /api/projects/id-Launch/restore", restore.handler);
  await open("Launch");
  await restoreFromRow("Launch");
  const search = screen.getByRole("searchbox", { name: "Search projects" });
  await userEvent.click(search);
  await restore.answer(apply("id-Launch", "restore"));
  await said("Restored Launch");
  await waitFor(() => expect(where("Launch")).toBe("live"));
  expect(search).toHaveFocus();
});

test("the same failure again takes the place of its toast", async () => {
  const { api } = serve([old("Brownie")]);
  api.on("POST /api/projects/id-Brownie/restore", () => failure(500, "internal", "boom"));
  await open("Brownie");
  const text = "Couldn't restore Brownie. Try again.";
  await restoreFromRow("Brownie");
  await said(text);
  await restoreFromRow("Brownie");
  await waitFor(() => expect(posts(api)).toHaveLength(2));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Restore Brownie" })).not.toHaveAttribute(
      "aria-disabled",
    ),
  );
  await waitFor(() => expect(toasts()).toEqual([text]));
});

test("a restore soon after an archive leaves only its own toast, whose Undo works", async () => {
  serve([project("Brownie"), project("Atlas")]);
  await open("Brownie");
  await archiveFromRow("Atlas");
  await archiveFromRow("Brownie");
  await said("Archived Brownie");
  await waitFor(() => expect(where("Brownie")).toBe("archived"));
  await restoreFromRow("Brownie");
  await said("Restored Brownie");
  // Another project's stays.
  await waitFor(() => expect(toasts().sort()).toEqual(["Archived Atlas", "Restored Brownie"]));
  const own = within(toaster()).getByText("Restored Brownie").closest("li") as HTMLElement;
  await userEvent.click(within(own).getByRole("button", { name: "Undo" }));
  await waitFor(() => expect(where("Brownie")).toBe("archived"));
});

describe("the toast that says agents may still have access", () => {
  const WARNING = `Couldn't archive Brownie, so its agents ${MAY_STILL_HAVE_ACCESS}.`;
  async function warned() {
    const server = serve([project("Brownie")]);
    const { api, apply } = server;
    const archive = "POST /api/projects/id-Brownie/archive";
    api.on(archive, () => failure(409, "project_blocked", WARNING));
    await open("Brownie");
    await archiveFromRow("Brownie");
    await said(WARNING);
    await waitFor(() => expect(row("Brownie")).not.toHaveTextContent("Archiving…"));
    return {
      ...server,
      fail: () => api.on(archive, () => failure(500, "internal", "boom")),
      work: () => api.on(archive, () => apply("id-Brownie", "archive")),
      warn: () => api.on(archive, () => failure(409, "project_blocked", WARNING)),
    };
  }

  test("goes once the project is archived", async () => {
    const { work } = await warned();
    work();
    await archiveFromRow("Brownie");
    await waitFor(() => expect(toasts()).toEqual(["Archived Brownie"]));
  });

  test("stays beside a later failure, and is there once after another", async () => {
    const { api, fail, warn } = await warned();
    fail();
    await archiveFromRow("Brownie");
    const failed = "Couldn't archive Brownie. Try again.";
    await said(failed);
    expect(toasts().sort()).toEqual([failed, WARNING].sort());
    await waitFor(() => expect(row("Brownie")).not.toHaveTextContent("Archiving…"));
    warn();
    await archiveFromRow("Brownie");
    await waitFor(() => expect(posts(api)).toHaveLength(3));
    await waitFor(() => expect(toasts()).toEqual([WARNING]));
  });

  test("stays when the project is restored", async () => {
    const { state } = await warned();
    // Somebody else archives it.
    state.all = [old("Brownie")];
    act(() => ws.onMessage?.({ type: "projects_changed", ids: ["id-Brownie"] }));
    await waitFor(() => expect(where("Brownie")).toBe("archived"));
    await restoreFromRow("Brownie");
    await said("Restored Brownie");
    expect(toasts().sort()).toEqual([WARNING, "Restored Brownie"].sort());
  });

  test("goes when it is closed", async () => {
    await warned();
    await userEvent.click(within(toaster()).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(toasts()).toEqual([]));
  });
});
