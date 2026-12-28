import { type FileCount, type Project, typedNameMatches } from "@brownie/shared";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { TOASTER_LABEL } from "@/components/ui/toaster";
import { resetDeletes } from "@/features/projects/deletes";
import type { WsOptions } from "@/lib/ws";
import { clearToasts, toastTimersDone } from "@/test/clear-toasts";
import { endAnimation } from "@/test/end-animation";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { listing } from "@/test/files-fixtures";
import { json, mockApi } from "@/test/mock-api";
import { stubPageWidth } from "@/test/page-width";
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

beforeEach(() => {
  localStorage.clear();
  stubPageWidth(1440);
  fakeMatchMedia.install(false);
});
afterEach(async () => {
  vi.useRealTimers();
  act(() => resetDeletes());
  await clearToasts();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const AT = new Date(new Date().getFullYear(), 11, 20, 12).toISOString();
const RUNNING = { state: "running" as const, startedAt: AT, by: null };
const STOPPED = { state: "stopped" as const };

const old = (name: string, over: Partial<Project> = {}): Project => ({
  id: `id-${name}`,
  name,
  folder: name.toLowerCase(),
  description: "",
  agents: [],
  hostAccess: false,
  blocked: false,
  createdBy: null,
  createdAt: "2026-12-10T10:00:00.000Z",
  archived: { at: AT, by: null },
  deletion: null,
  ...over,
});

const refusal = (status: number, code: string, message: string) =>
  json({ error: { code, message } }, status);
const NOT_FOUND = () => refusal(404, "project_not_found", "Project not found.");

/** A server that has these projects, and starts their deletes under the real one's rules. A test ends them. */
function serve(...initial: Project[]) {
  const state = { all: initial, count: { files: 214, more: false } as FileCount | undefined };
  const find = (id: string) => state.all.find((p) => p.id === id);
  const api = mockApi({
    "GET /api/projects": () =>
      json({
        projects: state.all.filter((p) => !p.archived),
        archived: state.all.filter((p) => p.archived),
        everyone: { blocked: false },
      }),
    "GET /api/projects/last-changes": () => json({ changes: {} }),
    "GET /api/principals": () => json({ principals: [] }),
    "GET /api/agents?": () => json({ agents: [], more: false, running: { count: 0 } }),
  });
  const set = (id: string, over: Partial<Project>) => {
    state.all = state.all.map((p) => (p.id === id ? { ...p, ...over } : p));
    return find(id);
  };
  for (const { id } of initial) {
    const path = `/api/projects/${id}`;
    const notArchived = (p: Project) =>
      refusal(409, "project_not_archived", `${p.name} isn't archived. Archive it first.`);
    api.on(`GET ${path}`, () => {
      const p = find(id);
      return p ? json(p) : NOT_FOUND();
    });
    api.on(`GET ${path}/file-count`, () => {
      const p = find(id);
      if (!p) return NOT_FOUND();
      if (!p.archived) return notArchived(p);
      return state.count
        ? json(state.count)
        : refusal(503, "project_drive_failed", "Couldn't count the project's files. Try again.");
    });
    api.on(`GET ${path}/files?as=list`, () => json(listing("", [])));
    api.on(`POST ${path}/restore`, () => json(set(id, { archived: null })));
    api.on(`POST ${path}/delete`, (body) => {
      const p = find(id);
      if (!p) return NOT_FOUND();
      if (!p.archived) return notArchived(p);
      if (p.deletion?.state === "running")
        return refusal(409, "project_deleting", `${p.name} is already being deleted.`);
      if (!typedNameMatches((body as { name: string }).name, p.name))
        return refusal(422, "project_name_mismatch", "Type the project's name exactly as shown.");
      return json(set(id, { deletion: RUNNING }), 202);
    });
  }
  const tell = (id: string) =>
    act(async () => ws.onMessage?.({ type: "projects_changed", ids: [id] }));
  return {
    api,
    state,
    tell,
    /** A change on the server, and its event. `undefined`: the project is gone. */
    async change(name: string, over: Partial<Project> | undefined) {
      const id = `id-${name}`;
      if (over) set(id, over);
      else state.all = state.all.filter((p) => p.id !== id);
      await tell(id);
    },
    posts: () => api.calls.filter((c) => c.method === "POST" && c.url.endsWith("/delete")),
  };
}

const row = (name: string) =>
  [...document.querySelectorAll<HTMLElement>("[data-project-id]")].find(
    (r) => r.querySelector("bdi")?.textContent === name,
  );
const theRow = (name: string) =>
  waitFor(() => {
    const found = row(name);
    if (!found) throw new Error(`no row for ${name}`);
    return found;
  });
const toaster = () => screen.getByRole("region", { name: new RegExp(TOASTER_LABEL), hidden: true });
const toasts = () =>
  [...toaster().querySelectorAll("[data-sonner-toast] [data-title]")].map((t) => t.textContent);
const said = (text: string) => waitFor(() => expect(toasts()).toContain(text));
const dialog = () => screen.findByRole("alertdialog");
const field = () => screen.getByRole("textbox", { name: /^Type “/ });
const button = (name: string) => screen.queryByRole("button", { name });
const noDialog = () => waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());

const WAYS = [
  "the row",
  "the page",
  "Delete again… in the row",
  "the partly deleted page",
] as const;
/** Opens the delete dialog of `name`. */
async function openFrom(way: (typeof WAYS)[number], name = "Brownie") {
  const onPage = way === "the page" || way === "the partly deleted page";
  const app = renderApp(onPage ? `/projects/id-${name}` : "/projects", alice);
  if (onPage) await screen.findByRole("heading", { level: 1, name });
  else await theRow(name);
  await openAgain(way, name);
  return app;
}
async function openAgain(way: (typeof WAYS)[number], name = "Brownie") {
  if (way === "Delete again… in the row")
    await userEvent.click(await screen.findByRole("button", { name: `Delete again ${name}` }));
  else if (way === "the partly deleted page")
    await userEvent.click(await screen.findByRole("button", { name: "Delete again…" }));
  else {
    await userEvent.click(await screen.findByRole("button", { name: `Actions for ${name}` }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Delete project…" }));
  }
  await dialog();
}
/** Types the name and sends it, and waits until the server runs the delete. */
async function send(server: ReturnType<typeof serve>, name = "Brownie") {
  await userEvent.type(field(), `${name}{Enter}`);
  await waitFor(() =>
    expect(server.state.all.find((p) => p.name === name)?.deletion).toEqual(RUNNING),
  );
}
const initial = (way: (typeof WAYS)[number]) =>
  old("Brownie", way.includes("again") || way.includes("partly") ? { deletion: STOPPED } : {});

const NO_NUMBER = ", its files and all their earlier versions";
test.each([
  ["214 files", { files: 214, more: false }, ", its 214 files and all their earlier versions"],
  ["1 file", { files: 1, more: false }, ", its 1 file and all its earlier versions"],
  ["1,000 files", { files: 1000, more: false }, ", its 1,000 files and all their earlier versions"],
  [
    "over 1,000",
    { files: 1000, more: true },
    " with more than 1,000 files and all their earlier versions",
  ],
  ["no files", { files: 0, more: false }, NO_NUMBER],
  ["a count that fails", undefined, NO_NUMBER],
])("with %s, the dialog says what goes", async (_, count, what) => {
  const server = serve(old("Brownie"));
  server.state.count = count;
  await openFrom("the row");
  const shown = await screen.findByRole("alertdialog", { name: "Delete “Brownie” for good?" });
  await waitFor(() =>
    expect(shown).toHaveAccessibleDescription(
      `This deletes the folder shared/brownie${what}. It can't be undone.`,
    ),
  );
});

test("a slow count holds nothing up", async () => {
  const server = serve(old("Brownie"));
  let answer: (r: Response) => void = () => {};
  server.api.on(
    "GET /api/projects/id-Brownie/file-count",
    () => new Promise<Response>((r) => (answer = r)),
  );
  await openFrom("the row");
  expect(await dialog()).toHaveAccessibleDescription(
    `This deletes the folder shared/brownie${NO_NUMBER}. It can't be undone.`,
  );
  await userEvent.type(field(), "Brownie");
  await act(async () => answer(json({ files: 3, more: false })));
  await waitFor(async () => expect(await dialog()).toHaveAccessibleDescription(/its 3 files/));
  expect(field()).toHaveValue("Brownie");
  await userEvent.keyboard("{Enter}");
  await waitFor(() => expect(server.posts()).toHaveLength(1));
});

test.each(WAYS)(
  "from %s, the dialog waits for the end, and then says it is deleted",
  async (way) => {
    const server = serve(initial(way), old("Launch"));
    const { router } = await openFrom(way);
    await send(server);
    expect(server.posts().map((c) => c.body)).toEqual([{ name: "Brownie" }]);
    expect(await screen.findByRole("button", { name: "Deleting…" })).toBeInTheDocument();
    await server.tell("id-Brownie");
    expect(button("Deleting…")).toBeInTheDocument();
    // It is this tab's own delete, not somebody else's.
    expect(screen.queryByText("Brownie is already being deleted.")).toBeNull();
    await server.change("Brownie", undefined);
    await noDialog();
    await said("Deleted Brownie");
    expect(within(toaster()).queryByRole("button", { name: "Undo" })).toBeNull();
    await waitFor(() => expect(router.state.location.pathname).toBe("/projects"));
    await theRow("Launch");
    expect(row("Brownie")).toBeUndefined();
    expect(document.getElementById("content")).toHaveFocus();
  },
);

test.each(WAYS)("from %s, a delete that stops says so in the open dialog", async (way) => {
  const server = serve(initial(way));
  await openFrom(way);
  await send(server);
  await server.change("Brownie", { deletion: STOPPED });
  const alert = await screen.findByText("Couldn't delete the project. Try again.");
  expect(alert.closest("[role=alert]")).not.toBeNull();
  expect(field()).toHaveValue("Brownie");
  await userEvent.click(screen.getByRole("button", { name: "Delete project" }));
  await waitFor(() => expect(server.posts()).toHaveLength(2));
  await server.change("Brownie", undefined);
  await said("Deleted Brownie");
  expect(toasts()).toEqual(["Deleted Brownie"]);
});

test.each([
  ["the row", "/projects"],
  ["the page", "/projects/id-Brownie"],
] as const)("closed while it runs from %s, its end comes as a toast", async (way, path) => {
  const server = serve(old("Brownie"));
  const { router } = await openFrom(way);
  await send(server);
  await userEvent.keyboard("{Escape}");
  await noDialog();
  expect(router.state.location.pathname).toBe(path);
  expect((await screen.findAllByText("Deleting…")).length).toBe(1);
  expect(document.activeElement).not.toBe(document.body);
  expect(toasts()).toEqual([]);
  await server.change("Brownie", undefined);
  await said("Deleted Brownie");
  await waitFor(() => expect(router.state.location.pathname).toBe("/projects"));
  if (way === "the page")
    await waitFor(() => expect(document.getElementById("content")).toHaveFocus());
});

test("a delete from the page that ends leaves the focus where the person has moved it", async () => {
  const server = serve(old("Brownie"));
  const { router } = await openFrom("the page");
  await send(server);
  await userEvent.keyboard("{Escape}");
  await noDialog();
  const tasks = screen.getByRole("link", { name: "Tasks" });
  tasks.focus();
  await server.change("Brownie", undefined);
  await waitFor(() => expect(router.state.location.pathname).toBe("/projects"));
  await said("Deleted Brownie");
  expect(tasks).toHaveFocus();
});

test("closed while it runs, a delete that stops leaves a toast until it is closed, and can be done again", async () => {
  const server = serve(old("Brownie"));
  await openFrom("the row");
  await send(server);
  await userEvent.click(screen.getByRole("button", { name: "Close" }));
  await noDialog();
  await server.change("Brownie", { deletion: STOPPED });
  await said("Couldn't finish deleting Brownie.");
  expect(within(toaster()).getByRole("button", { name: "Close" })).toBeInTheDocument();
  await openAgain("Delete again… in the row");
  expect(field()).toHaveValue("");
  expect(toasts()).toEqual(["Couldn't finish deleting Brownie."]);
  await send(server);
  // It isn't true any more.
  await waitFor(() => expect(toasts()).toEqual([]));
  await server.change("Brownie", undefined);
  await said("Deleted Brownie");
  expect(toasts()).toEqual(["Deleted Brownie"]);
});

test("the end on another page leaves that page where it is", async () => {
  const server = serve(old("Brownie"), old("Launch"));
  const { router } = await openFrom("the page");
  await send(server);
  await userEvent.keyboard("{Escape}");
  await noDialog();
  await act(() =>
    router.navigate({ to: "/projects/$id/$", params: { id: "id-Launch", _splat: "" } }),
  );
  await server.change("Brownie", undefined);
  await said("Deleted Brownie");
  expect(router.state.location.pathname).toBe("/projects/id-Launch");
});

test("two deletes at once: each ends by itself, and only the open dialog's own closes it", async () => {
  const server = serve(old("Brownie"), old("Launch"));
  await openFrom("the row");
  await send(server);
  await userEvent.keyboard("{Escape}");
  await noDialog();
  await openAgain("the row", "Launch");
  await send(server, "Launch");
  await server.change("Brownie", undefined);
  await waitFor(() => expect(row("Brownie")).toBeUndefined());
  expect(button("Deleting…")).toBeInTheDocument();
  await server.change("Launch", { deletion: STOPPED });
  expect(await screen.findByText("Couldn't delete the project. Try again.")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await said("Deleted Brownie");
  expect(toasts()).toEqual(["Deleted Brownie"]);
});

test("from the moment it is sent, the row has no Restore and no ⋯, and its link has the focus", async () => {
  const server = serve(old("Brownie"));
  let answer: () => void = () => {};
  server.api.on(
    "POST /api/projects/id-Brownie/delete",
    () =>
      new Promise<Response>((r) => {
        answer = () =>
          r(refusal(503, "project_drive_failed", "Couldn't delete Brownie. Try again."));
      }),
  );
  await openFrom("the row");
  await userEvent.type(field(), "Brownie{Enter}");
  await userEvent.keyboard("{Escape}");
  await noDialog();
  const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
  expect(await theRow("Brownie")).toHaveTextContent("Deleting…");
  expect(within(await theRow("Brownie")).queryAllByRole("button")).toEqual([]);
  expect(within(await theRow("Brownie")).getByRole("link")).toHaveFocus();
  await act(async () => answer());
  await said("Couldn't delete Brownie. Try again.");
  expect(within(toaster()).getByRole("button", { name: "Close" })).toBeInTheDocument();
  expect(button("Restore Brownie")).not.toHaveAttribute("aria-disabled");
  expect(button("Actions for Brownie")).toHaveFocus();
  // Clear of the toast, also when it was in view already.
  expect(scroll.mock.contexts).toEqual([button("Actions for Brownie")]);
  expect(scroll).toHaveBeenCalledWith({ block: "nearest" });
});

test("a delete that stops after its dialog was closed leaves the focus on Delete again…", async () => {
  const server = serve(old("Brownie"));
  await openFrom("the row");
  await send(server);
  await userEvent.keyboard("{Escape}");
  await noDialog();
  await server.change("Brownie", { deletion: STOPPED });
  await waitFor(() => expect(button("Delete again Brownie")).toHaveFocus());
});

test("a delete that fails leaves the focus where the person has moved it", async () => {
  const server = serve(old("Brownie"));
  await openFrom("the row");
  await send(server);
  await userEvent.keyboard("{Escape}");
  await noDialog();
  const tasks = screen.getByRole("link", { name: "Tasks" });
  tasks.focus();
  await server.change("Brownie", { deletion: STOPPED });
  await waitFor(() => expect(button("Delete again Brownie")).toBeInTheDocument());
  expect(tasks).toHaveFocus();
});

test.each([
  [
    "a folder that needs repair",
    409,
    "project_blocked",
    "Couldn't delete Brownie. The folder shared/brownie needs repair on the drive.",
    "Couldn't delete Brownie. The folder shared/brownie needs repair on the drive.",
  ],
  [
    "a drive that fails",
    503,
    "project_drive_failed",
    "Couldn't delete Brownie. Try again.",
    "Couldn't delete Brownie. Try again.",
  ],
  ["a server that broke", 500, "internal", "boom", "Couldn't delete the project. Try again."],
])("%s is said in the dialog, which keeps the name", async (_, status, code, message, text) => {
  const server = serve(old("Brownie"));
  server.api.on("POST /api/projects/id-Brownie/delete", () => refusal(status, code, message));
  await openFrom("the row");
  await userEvent.type(field(), "Brownie{Enter}");
  expect(await screen.findByText(text)).toBeInTheDocument();
  expect(field()).toHaveValue("Brownie");
  expect(button("Delete project")).not.toHaveAttribute("aria-disabled");
  await userEvent.keyboard("{Escape}");
  await noDialog();
  expect(toasts()).toEqual([]);
  expect(button("Actions for Brownie")).toHaveFocus();
});

const DELETE = "POST /api/projects/id-Brownie/delete";
const READ = "GET /api/projects/id-Brownie";
const LOST: [string, () => Response][] = [
  [
    "no answer",
    () => {
      throw new TypeError("Failed to fetch");
    },
  ],
  ["a server error", () => refusal(500, "internal", "boom")],
  ["an answer that can't be read", () => json({ ok: true }, 202)],
];
/** The server starts the delete, and its answer is lost. */
function loseAnswer(server: ReturnType<typeof serve>, answer: () => Response) {
  server.api.on(DELETE, () => {
    server.state.all = server.state.all.map((p) =>
      p.name === "Brownie" ? { ...p, deletion: RUNNING } : p,
    );
    return answer();
  });
}

describe.each(LOST)("a delete that runs although its request got %s", (_, answer) => {
  test.each([
    ["open", "gone"],
    ["open", "stopped"],
    ["closed", "gone"],
    ["closed", "stopped"],
  ])("with the dialog %s, is followed until it is %s", async (dialogIs, end) => {
    const server = serve(old("Brownie"));
    loseAnswer(server, answer);
    await openFrom("the row");
    await send(server);
    if (dialogIs === "closed") {
      await userEvent.keyboard("{Escape}");
      await noDialog();
    }
    await server.tell("id-Brownie");
    expect((await screen.findAllByText("Deleting…")).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Couldn't|already being deleted/)).toBeNull();
    await server.change("Brownie", end === "gone" ? undefined : { deletion: STOPPED });
    if (end === "gone") {
      await said("Deleted Brownie");
      await noDialog();
    } else if (dialogIs === "closed") await said("Couldn't finish deleting Brownie.");
    else {
      expect(
        await screen.findByText("Couldn't delete the project. Try again."),
      ).toBeInTheDocument();
      expect(toasts()).toEqual([]);
    }
  });
});

test.each([
  ["gone", undefined, "Deleted Brownie"],
  ["stopped", { deletion: STOPPED }, "Couldn't finish deleting Brownie."],
  ["not started", { deletion: null }, "Couldn't delete Brownie. Try again."],
])(
  "while the project can't be read after a lost answer, nothing is said; then it is %s",
  async (_, end, text) => {
    const server = serve(old("Brownie"));
    loseAnswer(server, () => refusal(502, "http_502", "Bad Gateway"));
    await openFrom("the row");
    const reads = () => server.api.calls.filter((c) => c.url === "/api/projects/id-Brownie").length;
    server.api.on(READ, () => refusal(500, "internal", "boom"));
    const before = reads();
    await send(server);
    await userEvent.keyboard("{Escape}");
    await noDialog();
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    await server.tell("id-Brownie");
    expect(await theRow("Brownie")).toHaveTextContent("Deleting…");
    expect(toasts()).toEqual([]);
    server.api.on(READ, () => {
      const p = server.state.all.find((q) => q.name === "Brownie");
      return p ? json(p) : NOT_FOUND();
    });
    await server.change("Brownie", end);
    await said(text);
    expect(toasts()).toEqual([text]);
  },
);

test.each([
  ["answered", () => json(old("Brownie", { deletion: RUNNING }), 202)],
  ["lost", () => refusal(500, "internal", "boom")],
])(
  "a read from before the delete doesn't end it, with the request's answer %s",
  async (_, answer) => {
    const server = serve(old("Brownie", { deletion: STOPPED }));
    loseAnswer(server, answer);
    let first: (r: Response) => void = () => {};
    let reads = 0;
    server.api.on(READ, () => {
      if (reads++ === 0) return new Promise<Response>((r) => (first = r));
      const p = server.state.all.find((q) => q.name === "Brownie");
      return p ? json(p) : NOT_FOUND();
    });
    await openFrom("Delete again… in the row");
    await waitFor(() => expect(reads).toBe(1));
    await send(server);
    await act(async () => first(json(old("Brownie", { deletion: STOPPED }))));
    await waitFor(() => expect(reads).toBeGreaterThan(1));
    await server.tell("id-Brownie");
    expect(button("Deleting…")).toBeInTheDocument();
    expect(screen.queryByText(/Couldn't/)).toBeNull();
    await server.change("Brownie", undefined);
    await said("Deleted Brownie");
    await noDialog();
  },
);

test("the page of a deleted project isn't left behind in the history", async () => {
  const server = serve(old("Brownie"));
  const { router } = await openFrom("the page");
  const entries = router.history.length;
  await send(server);
  await server.change("Brownie", undefined);
  await waitFor(() => expect(router.state.location.pathname).toBe("/projects"));
  expect(router.history.length).toBe(entries);
});

/** The end of a closing drawer's animation, which jsdom doesn't run. */
const endDrawer = () =>
  act(() => endAnimation(document.querySelector("[data-slot=drawer-content]") as HTMLElement));

test("on a phone, the drawer takes the name, waits, says that it stopped, and closes at the end", async () => {
  fakeMatchMedia.installWidth(390);
  const server = serve(old("Brownie"));
  renderApp("/projects", alice);
  await theRow("Brownie");
  await userEvent.click(screen.getByRole("button", { name: "Actions for Brownie" }));
  await userEvent.click(await screen.findByRole("button", { name: "Delete project…" }));
  endDrawer();
  const drawer = await screen.findByRole("alertdialog", { name: "Delete “Brownie” for good?" });
  expect(drawer).toHaveAttribute("data-slot", "drawer-content");
  expect(field()).toHaveFocus();
  await userEvent.click(screen.getByRole("button", { name: "Delete project" }));
  expect(server.posts()).toEqual([]);
  await userEvent.type(field(), "Brownie");
  await userEvent.click(screen.getByRole("button", { name: "Delete project" }));
  expect(await within(drawer).findByRole("button", { name: "Deleting…" })).toBeInTheDocument();
  expect(within(drawer).getByRole("button", { name: "Close" })).toBeInTheDocument();
  await server.change("Brownie", { deletion: STOPPED });
  expect(
    await within(drawer).findByText("Couldn't delete the project. Try again."),
  ).toBeInTheDocument();
  expect(field()).toHaveValue("Brownie");
  await userEvent.click(screen.getByRole("button", { name: "Delete project" }));
  await waitFor(() => expect(server.posts()).toHaveLength(2));
  await server.change("Brownie", undefined);
  await waitFor(() => expect(drawer).toHaveAttribute("data-state", "closed"));
  endDrawer();
  await noDialog();
  await said("Deleted Brownie");
  expect(row("Brownie")).toBeUndefined();
});

test("a project that somebody else is deleting holds the button, until their delete stops", async () => {
  const server = serve(old("Brownie"));
  await openFrom("the row");
  // Theirs began, and its event isn't here yet.
  server.state.all = [old("Brownie", { deletion: RUNNING })];
  await userEvent.type(field(), "Brownie{Enter}");
  expect(await screen.findByText("Brownie is already being deleted.")).toBeInTheDocument();
  await waitFor(() => expect(button("Delete project")).toHaveAttribute("aria-disabled", "true"));
  await userEvent.type(field(), "{Enter}");
  expect(server.posts()).toHaveLength(1);
  await server.change("Brownie", { deletion: STOPPED });
  await waitFor(() => expect(button("Delete project")).not.toHaveAttribute("aria-disabled"));
  expect(screen.queryByText("Brownie is already being deleted.")).toBeNull();
  expect(toasts()).toEqual([]);
});

const RESTORED = "Brownie was restored, so it can't be deleted now.";
test.each(["before", "after"])(
  "a project restored %s the name is sent isn't deleted, and the dialog says why",
  async (when) => {
    const server = serve(old("Brownie"));
    await openFrom("the row");
    await userEvent.type(field(), "Brownie");
    if (when === "before") await server.change("Brownie", { archived: null });
    else {
      server.state.all = [old("Brownie", { archived: null })];
      await userEvent.keyboard("{Enter}");
    }
    expect(await screen.findByText(RESTORED)).toBeInTheDocument();
    await waitFor(() =>
      expect(
        within(screen.getByRole("alertdialog"))
          .getAllByRole("button")
          .map((b) => b.textContent),
      ).toEqual(["Close"]),
    );
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    await noDialog();
    expect(server.state.all).toHaveLength(1);
    expect(toasts()).toEqual([]);
  },
);

test("a project archived again since its page was last open is offered for deletion", async () => {
  const server = serve(old("Brownie", { archived: null }));
  const { router } = renderApp("/projects/id-Brownie", alice);
  await screen.findByRole("heading", { level: 1, name: "Brownie" });
  await act(() => router.navigate({ to: "/projects" }));
  await theRow("Brownie");
  await server.change("Brownie", { archived: { at: AT, by: null } });
  await waitFor(() => expect(button("Restore Brownie")).toBeInTheDocument());
  // The project's own read is slow: what is known of it is from before the archive.
  server.api.on("GET /api/projects/id-Brownie", () => new Promise(() => {}));
  await openAgain("the row");
  expect(field()).toHaveFocus();
  expect(screen.queryByText(RESTORED)).toBeNull();
});

test("a project that somebody else has deleted meanwhile leaves only Close", async () => {
  const server = serve(old("Brownie"));
  await openFrom("the row");
  await server.change("Brownie", undefined);
  expect(await screen.findByText("Brownie was already deleted.")).toBeInTheDocument();
  expect(field).toThrow();
  await userEvent.click(screen.getByRole("button", { name: "Close" }));
  await noDialog();
  expect(toasts()).toEqual([]);
});

test.each([
  ["gone", undefined],
  ["stopped", { deletion: STOPPED }],
])(
  "after a reload, a delete that runs shows on its row, and makes no toast once it is %s",
  async (_, end) => {
    const server = serve(old("Brownie", { deletion: RUNNING }), old("Launch"));
    renderApp("/projects", alice);
    expect(await theRow("Brownie")).toHaveTextContent("Deleting…");
    await server.change("Brownie", end);
    await waitFor(() => expect(row("Brownie")?.textContent ?? "").not.toContain("Deleting…"));
    expect(toasts()).toEqual([]);
  },
);

test("somebody else's delete makes no toast, and leaves its page where it is", async () => {
  const server = serve(old("Brownie"));
  const { router } = renderApp("/projects/id-Brownie", alice);
  await screen.findByRole("heading", { level: 1, name: "Brownie" });
  await server.change("Brownie", { deletion: RUNNING });
  await server.change("Brownie", undefined);
  await screen.findByRole("heading", { name: "This project was deleted." });
  expect(router.state.location.pathname).toBe("/projects/id-Brownie");
  expect(toasts()).toEqual([]);
});

test("after signing out, nothing is said of a delete that was running", async () => {
  const server = serve(old("Brownie"));
  await openFrom("the row");
  await send(server);
  act(() => resetDeletes());
  await noDialog();
  await server.change("Brownie", undefined);
  await waitFor(() => expect(row("Brownie")).toBeUndefined());
  expect(toasts()).toEqual([]);
});

test("a name with a direction-changing character shows it, and its text can't hide", async () => {
  serve(old("Brownie", { name: "ab\u202Ecd" }));
  renderApp("/projects/id-Brownie", alice);
  await openAgain("the page", "ab⟨U+202E⟩cd");
  expect(
    await screen.findByRole("alertdialog", { name: "Delete “ab⟨U+202E⟩cd” for good?" }),
  ).toBeInTheDocument();
});
