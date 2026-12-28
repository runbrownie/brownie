import type { DeletedEntry, DeletedFiles, Project, Restored } from "@brownie/shared";
import { EditorView } from "@codemirror/view";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeEach, expect, test, vi } from "vitest";
import type { WsOptions } from "@/lib/ws";
import { clearToasts, toastTimersDone } from "@/test/clear-toasts";
import { mintLinks } from "@/test/fake-links";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { entry, filesApi, folderFile, listing, textFile } from "@/test/files-fixtures";
import { json, mockApi } from "@/test/mock-api";
import { stubPageWidth } from "@/test/page-width";
import { refFor } from "@/test/refs";
import { alice, renderApp } from "@/test/render-app";
import { detail } from "@/test/session-fixtures";

afterAll(toastTimersDone);

const ws = vi.hoisted(() => ({
  onMessage: undefined as WsOptions["onMessage"] | undefined,
  onOpen: undefined as WsOptions["onOpen"] | undefined,
}));
vi.mock("@/lib/ws", () => ({
  connectWs: (o: WsOptions) => {
    ws.onMessage = o.onMessage;
    ws.onOpen = o.onOpen;
    return { close() {}, status: () => "open", send: () => true };
  },
}));
vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

beforeEach(() => {
  stubPageWidth(1440);
  fakeMatchMedia.install(false);
  Element.prototype.scrollIntoView = vi.fn();
  localStorage.clear();
});
afterEach(async () => {
  vi.useRealTimers();
  await clearToasts();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const DEV = refFor("dev");
const SAM = refFor("sam");
const GONE = refFor("gone");

const person = (handle: string, name: string, kind: "agent" | "human", over = {}) => ({
  id: handle,
  ref: refFor(handle),
  kind,
  handle,
  name,
  state: "live",
  avatar: kind === "agent" ? { avatarVersion: null, color: null } : null,
  ...over,
});

const now = new Date();
/** A local time `ago` days before today. */
const at = (ago: number, hour = 9, minute = 14) =>
  new Date(now.getFullYear(), now.getMonth(), now.getDate() - ago, hour, minute).toISOString();
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const dayOf = (iso: string) => {
  const d = new Date(iso);
  const year = d.getFullYear() === now.getFullYear() ? "" : ` ${d.getFullYear()}`;
  return `${d.getDate()} ${MONTHS[d.getMonth()]}${year}`;
};

const row = (path: string, id: number, over: Partial<DeletedEntry> = {}): DeletedEntry => ({
  kind: "file",
  path,
  files: 1,
  id,
  at: at(0, 0, 1),
  by: { ref: DEV },
  ...over,
});

const answer = (entries: DeletedEntry[], over: Partial<DeletedFiles> = {}): DeletedFiles => ({
  entries,
  since: at(30),
  ...over,
});

const PLAN = row("specs/plan.md", 30);
const DRAFTS = row("old-drafts", 20, { kind: "folder", files: 5, by: { ref: SAM } });
const NOTES = row("notes-old.txt", 10, { at: at(6, 16, 2), by: "brownie" });

const project = (over: Partial<Project> = {}): Project => ({
  id: "p1",
  name: "Brownie",
  folder: "brownie",
  description: "The product.",
  agents: [],
  hostAccess: false,
  blocked: false,
  createdBy: null,
  createdAt: "2026-12-10T10:00:00.000Z",
  archived: null,
  deletion: null,
  ...over,
});

const ARCHIVED = { archived: { at: "2026-12-20T14:02:00.000Z", by: null } } as Partial<Project>;

const error = (status: number, code: string, message: string) =>
  json({ error: { code, message } }, status);

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** A project (`p1`, or Everyone) with `notes.txt`, or empty, and its deleted files; `state` can change under the page. */
function serve({
  id = "p1",
  over = {},
  entries = [PLAN, DRAFTS, NOTES],
  empty = false,
}: {
  id?: string;
  over?: Partial<Project>;
  entries?: DeletedEntry[];
  empty?: boolean;
} = {}) {
  const base = `/api/projects/${id}`;
  const files = `${base}/files`;
  const state = {
    list: answer(entries),
    older: {} as Record<string, () => Response | Promise<Response>>,
    restore: (row: DeletedEntry): Response | Promise<Response> => {
      state.list = answer(state.list.entries.filter((e) => e.id !== row.id));
      return restored({ path: row.path });
    },
    names: empty ? [] : ["notes.txt", "docs"],
  };
  const api = mockApi({
    "POST /api/links": mintLinks(),
    "GET /api/projects": () => json({ projects: [], archived: [], everyone: { blocked: false } }),
    "GET /api/projects/p1": () => json(project(over)),
    "GET /api/principals": () =>
      json({
        principals: [
          person("dev", "Developer", "agent"),
          person("sam", "Sam Stone", "human"),
          person("gone", "Kim", "human", { deleted: true }),
        ],
      }),
    [`GET ${files}?as=list`]: () =>
      json(
        listing(
          "",
          state.names.map((n) => entry(n, n === "docs" ? "folder" : "file")),
        ),
      ),
    [`GET ${files}?as=file`]: () => json(folderFile("")),
    [`GET ${files}/docs?as=list`]: () => json(listing("docs", [])),
    [`GET ${files}/docs?as=file`]: () => json(folderFile("docs")),
    [`GET ${files}/notes.txt?as=file`]: () => json(textFile("notes.txt", "as it is", "h1")),
    [`GET ${base}/deleted`]: () => json(state.list),
    [`GET ${base}/deleted?`]: (_b, url) => {
      const before = new URL(url, "http://x").searchParams.get("before") as string;
      return state.older[before]?.() ?? error(404, "not_found", url);
    },
    [`POST ${base}/deleted/restore`]: (body) => state.restore(body as DeletedEntry),
  });
  const restores = () => api.calls.filter((c) => c.url === `${base}/deleted/restore`);
  return { state, api, restores };
}

const restored = (over: Partial<Restored> = {}) =>
  json({ path: "specs/plan.md", renamed: false, files: 1, failed: 0, ...over });

type Router = ReturnType<typeof renderApp>["router"];
const search = (router: Router) => router.state.location.search as Record<string, unknown>;
const view = (path = "", id = "p1") => renderApp(`/projects/${id}/${path}?view=deleted`, alice);
const heading = () => screen.findByRole("heading", { name: "Deleted files" });
const rows = () => screen.queryAllByRole("listitem").filter((li) => li.dataset.row !== undefined);
const rowOf = async (name: string) =>
  (await screen.findByText(name, { exact: true })).closest("li") as HTMLElement;
const restoreIn = (li: HTMLElement) => within(li).getByRole("button", { name: "Restore" });
const press = async (name: string) => userEvent.click(restoreIn(await rowOf(name)));
const toBack = () => screen.getByRole("button", { name: "Back to files" });
const menu = (name = "Brownie") => screen.findByRole("button", { name: `Actions for ${name}` });
const fromMenu = async (name = "Brownie") => {
  await userEvent.click(await menu(name));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Deleted files…" }));
};

test.each([
  ["p1", "Brownie"],
  ["everyone", "Everyone"],
])(
  "Deleted files… in the ⋯ of %s opens the view, and leaving it returns to ⋯",
  async (id, name) => {
    serve({ id });
    const { router } = renderApp(`/projects/${id}/`, alice);
    await fromMenu(name);
    await waitFor(async () => expect(await heading()).toHaveFocus());
    expect(search(router)).toEqual({ view: "deleted" });
    expect(await screen.findByRole("tree")).toBeInTheDocument();
    await userEvent.click(toBack());
    await waitFor(async () => expect(await menu(name)).toHaveFocus());
    expect(search(router)).toEqual({});
    expect(screen.queryByRole("heading", { name: "Deleted files" })).toBeNull();
  },
);

test.each([
  ["p1", "Brownie"],
  ["everyone", "Everyone"],
])("an empty %s offers it beside Upload files, and gets the focus back", async (id, name) => {
  serve({ id, empty: true, entries: [] });
  renderApp(`/projects/${id}/`, alice);
  const open = await screen.findByRole("button", { name: "Deleted files…" });
  expect(screen.getByRole("button", { name: "Upload files" }).parentElement).toBe(
    open.parentElement,
  );
  await userEvent.click(open);
  await waitFor(async () => expect(await heading()).toHaveFocus());
  expect(await screen.findByText("Nothing deleted in the last 30 days.")).toBeInTheDocument();
  expect(await menu(name)).toBeInTheDocument();
  await userEvent.click(toBack());
  await waitFor(() => expect(screen.getByRole("button", { name: "Deleted files…" })).toHaveFocus());
});

test("an empty archived project has no buttons there, and ⋯ still opens the view", async () => {
  serve({ over: ARCHIVED, empty: true });
  renderApp("/projects/p1/", alice);
  await screen.findByRole("heading", { name: "No files" });
  expect(screen.queryByRole("button", { name: "Deleted files…" })).toBeNull();
  await fromMenu();
  expect(await heading()).toBeInTheDocument();
});

test("rows are grouped by day, with the folder, the count and who deleted", async () => {
  serve({
    entries: [PLAN, DRAFTS, NOTES, row("by-gone.txt", 5, { at: at(6), by: { ref: GONE } })],
  });
  view();
  const today = await screen.findByRole("list", { name: "Today" });
  expect(within(today).getAllByRole("listitem")).toHaveLength(2);
  await waitFor(() =>
    expect(within(today).getAllByRole("listitem")[0]).toHaveTextContent(
      /plan\.md.*specs.*Deleted 00:01 by @dev.*Restore/,
    ),
  );
  expect(within(today).getAllByRole("listitem")[1]).toHaveTextContent(
    /old-drafts\/.*5 files.*Deleted 00:01 by Sam Stone/,
  );
  const older = screen.getByRole("list", { name: dayOf(at(6)) });
  expect(older).toHaveTextContent(/notes-old\.txt.*Deleted 16:02 by Brownie/);
  await waitFor(() => expect(older).toHaveTextContent("Deleted 09:14 by Kim (deleted)"));
  expect(screen.getByText("Deleted files are kept for 30 days.")).toBeInTheDocument();
});

test("days follow the viewer's midnight, over a change of summer time", async () => {
  vi.stubEnv("TZ", "Europe/London");
  vi.useFakeTimers({ toFake: ["Date"] });
  // The clocks went back on 25 Oct 2026, a day of 25 hours.
  vi.setSystemTime(new Date("2026-10-26T00:05:00Z"));
  serve({
    entries: [
      row("after.txt", 4, { at: "2026-10-26T00:01:00Z" }),
      row("late.txt", 3, { at: "2026-10-25T23:59:00Z" }),
      row("early.txt", 2, { at: "2026-10-24T23:30:00Z" }),
      row("before.txt", 1, { at: "2026-10-24T22:30:00Z" }),
    ],
  });
  view();
  const names = async (day: string) =>
    within(await screen.findByRole("list", { name: day }))
      .getAllByRole("listitem")
      .map((li) => li.dataset.row);
  expect(await names("Today")).toEqual(["file after.txt"]);
  expect(await names("Yesterday")).toEqual(["file late.txt", "file early.txt"]);
  expect(await names("24 Oct")).toEqual(["file before.txt"]);
  expect(await screen.findByRole("list", { name: "Yesterday" })).toHaveTextContent("00:30");
});

test("a name with control characters shows them", async () => {
  serve({ entries: [row("a\u202eb/c\u0007d.txt", 1)] });
  view();
  const li = await rowOf("c⟨U+0007⟩d.txt");
  expect(li).toHaveTextContent("a⟨U+202E⟩b");
  expect(li.textContent).not.toContain("\u202e");
  expect(li.textContent).not.toContain("\u0007");
});

test("Restore sends the row's path, kind and id, and the row stays until it is done", async () => {
  const { state, restores } = serve();
  const done = deferred<Response>();
  state.restore = () => done.promise;
  const { router } = view();
  await press("plan.md");
  const li = await rowOf("plan.md");
  expect(within(li).getByRole("button", { name: "Restoring…" })).toHaveFocus();
  await userEvent.click(within(li).getByRole("button", { name: "Restoring…" }));
  expect(restores()).toHaveLength(1);
  expect(restores()[0]?.body).toEqual({ kind: "file", path: "specs/plan.md", id: 30 });
  state.list = answer([DRAFTS, NOTES]);
  // Read again while it runs: the row stays.
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(screen.getByRole("button", { name: "Restoring…" })).toBeInTheDocument();
  await act(async () => done.resolve(restored()));
  expect(await screen.findByText("Restored plan.md")).toBeInTheDocument();
  await waitFor(() => expect(screen.queryByText("plan.md")).toBeNull());
  await userEvent.click(screen.getByRole("button", { name: "Open" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/projects/p1/specs/plan.md"));
  expect(search(router)).toEqual({});
});

test("a restore under a taken name says so", async () => {
  const { state } = serve();
  state.restore = () => restored({ path: "specs/plan (restored).md", renamed: true });
  view();
  await press("plan.md");
  expect(
    await screen.findByText("Restored as plan (restored).md because plan.md exists"),
  ).toBeInTheDocument();
});

test("the time it has taken shows after 10 seconds, also on the way back to the view", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { state } = serve();
  state.restore = () => new Promise<Response>(() => {});
  view();
  await press("plan.md");
  const button = () => screen.getByRole("button", { name: /^Restoring…/ });
  expect(button()).toHaveTextContent(/^Restoring…$/);
  await act(() => vi.advanceTimersByTimeAsync(12_000));
  expect(button()).toHaveTextContent(/Restoring…\s*1\ds/);
  await userEvent.click(toBack());
  await fromMenu();
  await heading();
  expect(button()).toHaveTextContent(/Restoring…\s*1\ds/);
});

test("several run at once; a failure stays in its row", async () => {
  const { state, restores } = serve();
  const first = deferred<Response>();
  const second = deferred<Response>();
  state.restore = (r) => (r.kind === "file" ? first.promise : second.promise);
  view();
  await press("plan.md");
  await press("old-drafts/");
  expect(restores()).toHaveLength(2);
  expect(screen.getAllByRole("button", { name: "Restoring…" })).toHaveLength(2);
  await act(async () => first.resolve(error(500, "internal_error", "Internal server error")));
  const li = await rowOf("plan.md");
  expect(await within(li).findByRole("alert")).toHaveTextContent("Couldn't restore. Try again.");
  state.list = answer([PLAN, NOTES]);
  await act(async () => second.resolve(restored({ path: "old-drafts", files: 5 })));
  await waitFor(() => expect(screen.queryByText("old-drafts/")).toBeNull());
  expect(await screen.findByText("Restored old-drafts")).toBeInTheDocument();
  expect(within(await rowOf("plan.md")).getByRole("alert")).toBeInTheDocument();
});

test.each([
  [409, "exists", "Couldn't restore that folder. A file or a link has its name now."],
  [409, "version_conflict", "Couldn't restore that file. Something at its place keeps changing."],
])("a refusal (%i %s) shows the server's sentence in the row", async (status, code, message) => {
  const { state } = serve();
  state.restore = () => error(status, code, message);
  view();
  await press("plan.md");
  const li = await rowOf("plan.md");
  expect(await within(li).findByRole("alert")).toHaveTextContent(message);
  expect(restoreIn(li)).toBeInTheDocument();
});

test("a row with nothing left to restore keeps its line, and its focus goes to the next", async () => {
  const { state } = serve();
  const line = "It was already restored, or it isn't kept any more.";
  state.restore = () => error(404, "nothing_deleted", line);
  view();
  await press("plan.md");
  const li = await rowOf("plan.md");
  expect(await within(li).findByRole("alert")).toHaveTextContent(line);
  expect(within(li).queryByRole("button")).toBeNull();
  await waitFor(async () => expect(restoreIn(await rowOf("old-drafts/"))).toHaveFocus());
  // A row without Restore is passed over.
  await press("notes-old.txt");
  await waitFor(async () => expect(restoreIn(await rowOf("old-drafts/"))).toHaveFocus());
});

test("a folder with files left says how many, with both numbers from the answer", async () => {
  const { state, restores } = serve();
  state.restore = () => restored({ path: "old-drafts (restored)", files: 12, failed: 3 });
  const { router } = view();
  await press("old-drafts/");
  const li = await rowOf("old-drafts/");
  expect(await within(li).findByRole("alert")).toHaveTextContent(
    "Couldn't restore 3 of its 12 files. Try again.",
  );
  expect(restores()[0]?.body).toEqual({ kind: "folder", path: "old-drafts", id: 20 });
  await userEvent.click(within(li).getByRole("button", { name: "Open" }));
  await waitFor(() =>
    expect(router.state.location.pathname).toBe("/projects/p1/old-drafts (restored)"),
  );
});

test("a folder of which nothing came back offers no Open", async () => {
  const { state } = serve();
  state.restore = () => restored({ path: "old-drafts", files: 12, failed: 12 });
  view();
  await press("old-drafts/");
  const li = await rowOf("old-drafts/");
  expect(await within(li).findByRole("alert")).toHaveTextContent(
    "Couldn't restore that folder. Try again.",
  );
  expect(screen.queryByRole("button", { name: "Open" })).toBeNull();
});

test("a folder restored at the second try hides its files before the list is read again", async () => {
  const left = row("old-drafts/a.md", 19);
  const { state, api } = serve();
  state.restore = () => {
    state.list = answer([left, PLAN, NOTES]);
    return restored({ path: "old-drafts", files: 5, failed: 1 });
  };
  view();
  await press("old-drafts/");
  const li = await rowOf("old-drafts/");
  await within(li).findByRole("alert");
  // The list has the file that is left; the folder's row stands for it.
  expect(screen.queryByText("a.md")).toBeNull();

  const next = deferred<Response>();
  api.on("GET /api/projects/p1/deleted", () => next.promise);
  state.restore = () => restored({ path: "old-drafts", files: 1 });
  await userEvent.click(restoreIn(li));
  expect(await screen.findByText("Restored old-drafts")).toBeInTheDocument();
  await waitFor(() => expect(screen.queryByText("old-drafts/")).toBeNull());
  expect(screen.queryByText("a.md")).toBeNull();
  await userEvent.type(screen.getByRole("searchbox"), "a.md");
  expect(screen.queryByText("a.md")).toBeNull();
  await userEvent.clear(screen.getByRole("searchbox"));

  // A list read after the restore is taken at its word.
  await act(async () => next.resolve(json(answer([row("old-drafts/new.md", 40), PLAN, NOTES]))));
  expect(await screen.findByText("new.md")).toBeInTheDocument();
});

test("after the newer file of a name is restored, the older one's row restores with its own id", async () => {
  const older = row("specs/plan.md", 25, { at: at(3) });
  const { state, restores } = serve({ entries: [PLAN] });
  state.restore = () => {
    state.list = answer([older]);
    return restored();
  };
  view();
  await press("plan.md");
  expect(await screen.findByRole("list", { name: dayOf(at(3)) })).toBeInTheDocument();
  await press("plan.md");
  await waitFor(() => expect(restores()).toHaveLength(2));
  expect(restores().map((c) => (c.body as DeletedEntry).id)).toEqual([30, 25]);
});

test("after a restore the focus goes to the next row, else the one before, else the heading", async () => {
  serve();
  view();
  await press("old-drafts/");
  await waitFor(async () => expect(restoreIn(await rowOf("notes-old.txt"))).toHaveFocus());
  await press("notes-old.txt");
  await waitFor(async () => expect(restoreIn(await rowOf("plan.md"))).toHaveFocus());
  await press("plan.md");
  await waitFor(async () => expect(await heading()).toHaveFocus());
});

test("an archived project lists the files and holds Restore", async () => {
  const { restores } = serve({ over: ARCHIVED });
  view();
  const button = restoreIn(await rowOf("plan.md"));
  expect(screen.getAllByText("Restore the project to change its files.")).toHaveLength(1);
  expect(button).toHaveAttribute("aria-disabled", "true");
  expect(button).toHaveAccessibleDescription(/Restore the project to change its files\./);
  await userEvent.click(button);
  expect(restores()).toHaveLength(0);
});

test("search filters by name, and 50 rows show at a time", async () => {
  const many = Array.from({ length: 120 }, (_, i) => row(`specs/file-${i}.md`, 200 - i));
  serve({ entries: many });
  view();
  await rowOf("file-0.md");
  expect(rows()).toHaveLength(50);
  await userEvent.click(screen.getByRole("button", { name: "Show 50 more" }));
  expect(rows()).toHaveLength(100);
  await userEvent.click(screen.getByRole("button", { name: "Show 50 more" }));
  expect(rows()).toHaveLength(120);
  expect(screen.queryByRole("button", { name: "Show 50 more" })).toBeNull();
  const box = screen.getByRole("searchbox", { name: "Search deleted files" });
  await userEvent.type(box, "FILE-119");
  expect(rows()).toHaveLength(1);
  await userEvent.clear(box);
  // The folder's name isn't the file's.
  await userEvent.type(box, "specs");
  expect(rows()).toHaveLength(0);
  expect(screen.getByText("No deleted files match “specs”.")).toBeInTheDocument();
});

test("Look further back joins what it finds and moves the date, also when it finds nothing", async () => {
  const { state } = serve();
  state.list = answer([PLAN, DRAFTS], { since: at(5), next: "c1" });
  const second = deferred<Response>();
  state.older.c1 = () => second.promise;
  state.older.c2 = () => error(502, "files_unreachable", "Brownie can't reach the files.");
  view();
  await rowOf("plan.md");
  expect(screen.getByText(`Showing files deleted since ${dayOf(at(5))}.`)).toBeInTheDocument();
  expect(screen.getByText("Deleted files are kept for 30 days.")).toBeInTheDocument();
  await userEvent.type(screen.getByRole("searchbox"), "zzz");
  expect(screen.getByText(`No matches since ${dayOf(at(5))}.`)).toBeInTheDocument();
  await userEvent.clear(screen.getByRole("searchbox"));
  await userEvent.click(screen.getByRole("button", { name: "Look further back" }));
  expect(screen.getByText("Looking…")).toBeInTheDocument();
  expect(restoreIn(await rowOf("plan.md"))).toBeInTheDocument();
  await act(async () => second.resolve(json(answer([], { since: at(12), next: "c2" }))));
  expect(
    await screen.findByText(`Showing files deleted since ${dayOf(at(12))}.`),
  ).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Look further back" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Couldn't look further back. Try again.",
  );
  expect(screen.getByText(`Showing files deleted since ${dayOf(at(12))}.`)).toBeInTheDocument();
  expect(rows()).toHaveLength(2);
  state.older.c2 = () =>
    json(answer([row("old-drafts", 8, { kind: "folder", files: 7, at: at(20) })]));
  await userEvent.click(screen.getByRole("button", { name: "Look further back" }));
  expect(await screen.findByText("Deleted files are kept for 30 days.")).toBeInTheDocument();
  expect(rows()).toHaveLength(2);
  expect(await rowOf("old-drafts/")).toHaveTextContent("12 files");
  expect(screen.queryByRole("alert")).toBeNull();
});

test("a restore while it looks further back doesn't stop the look", async () => {
  const { state } = serve();
  state.list = answer([PLAN, NOTES], { since: at(8), next: "c1" });
  const second = deferred<Response>();
  state.older.c1 = () => second.promise;
  state.restore = () => {
    state.list = answer([NOTES], { since: at(8), next: "c1" });
    return restored();
  };
  view();
  await rowOf("plan.md");
  await userEvent.click(screen.getByRole("button", { name: "Look further back" }));
  await press("plan.md");
  await waitFor(() => expect(screen.queryByText("plan.md")).toBeNull());
  expect(screen.getByText("Looking…")).toBeInTheDocument();
  await act(async () => second.resolve(json(answer([DRAFTS]))));
  expect(await screen.findByText("old-drafts/")).toBeInTheDocument();
  expect(screen.queryByText("plan.md")).toBeNull();
});

test("a list that can't be loaded offers Retry", async () => {
  const { api, state } = serve();
  api.on("GET /api/projects/p1/deleted", () => error(500, "internal_error", "boom"));
  view();
  expect(await screen.findByText("Couldn't load deleted files")).toBeInTheDocument();
  api.on("GET /api/projects/p1/deleted", () => json(state.list));
  await userEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("plan.md")).toBeInTheDocument();
});

test("the address opens the view, and Back leaves it", async () => {
  serve();
  const { router } = renderApp("/projects/p1/docs", alice);
  await fromMenu();
  await heading();
  expect(router.state.location.pathname).toBe("/projects/p1/docs");
  act(() => router.history.back());
  await waitFor(() => expect(screen.queryByRole("heading", { name: "Deleted files" })).toBeNull());
  await waitFor(async () => expect(await menu()).toHaveFocus());
  act(() => router.history.forward());
  expect(await heading()).toBeInTheDocument();
});

test("a direct link on a path that isn't there shows the view", async () => {
  serve();
  view("specs/plan.md");
  expect(await rowOf("plan.md")).toBeInTheDocument();
});

test("New folder leaves the view for the folder", async () => {
  serve();
  const { router } = view();
  await heading();
  await userEvent.click(screen.getByRole("button", { name: "New folder" }));
  expect(await screen.findByRole("textbox", { name: /folder/i })).toBeInTheDocument();
  expect(search(router)).toEqual({});
});

test("a delete's Undo takes the row off the list", async () => {
  const gone = row("notes.txt", 40);
  const { api, state } = serve();
  api.on("DELETE /api/projects/p1/files/notes.txt", () => {
    state.names = ["docs"];
    state.list = answer([gone, NOTES]);
    return json({
      undo: {
        at: new Date().toISOString(),
        undoUntil: new Date(Date.now() + 60_000).toISOString(),
      },
    });
  });
  api.on("POST /api/projects/p1/undo", () => {
    state.names = ["notes.txt", "docs"];
    state.list = answer([NOTES]);
    return json({});
  });
  renderApp("/projects/p1/notes.txt", alice);
  await userEvent.click(await screen.findByRole("button", { name: "Delete notes.txt" }));
  await screen.findByText("Deleted notes.txt");
  await fromMenu();
  const li = () => rows().find((r) => r.dataset.row === "file notes.txt");
  await waitFor(() => expect(li()).toBeDefined());
  await userEvent.click(screen.getByRole("button", { name: "Undo" }));
  await waitFor(() => expect(li()).toBeUndefined());
});

const editor = async () => {
  const box = await screen.findByRole("textbox", { name: "notes.txt" });
  return EditorView.findFromDOM(box) as EditorView;
};
const type = async () => {
  const cm = await editor();
  act(() => cm.dispatch({ changes: { from: 0, insert: "mine " } }));
};
const deletedShown = () => screen.queryByRole("heading", { name: "Deleted files" });

test.each([
  ["the menu", () => fromMenu()],
  [
    "a link",
    async (router: Router) => {
      await act(async () => {
        void router.navigate({
          to: "/projects/$id/$",
          params: { id: "p1", _splat: "notes.txt" },
          search: { view: "deleted" },
        });
      });
    },
  ],
])("with unsaved text, opening it by %s asks first", async (_, go) => {
  serve();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const { router } = renderApp("/projects/p1/notes.txt", alice);
  await type();
  await go(router);
  await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
  expect(deletedShown()).toBeNull();
  expect(search(router)).toEqual({});
  expect((await editor()).state.doc.toString()).toBe("mine as it is");

  confirm.mockReturnValue(true);
  await go(router);
  expect(await heading()).toBeInTheDocument();
  expect(confirm).toHaveBeenCalledTimes(2);
  await userEvent.click(toBack());
  expect((await editor()).state.doc.toString()).toBe("as it is");
});

test.each([
  [
    "a server error",
    "plan.md",
    () => error(500, "internal_error", "Internal server error"),
    "Couldn't restore plan.md. Try again.",
  ],
  [
    "files that can't be reached",
    "plan.md",
    () => error(502, "files_unreachable", "Brownie can't reach the files."),
    "Couldn't restore plan.md. Brownie can't reach the files.",
  ],
  [
    "a closed project",
    "plan.md",
    () => error(409, "project_archived", "Restore the project to change its files."),
    "Couldn't restore plan.md. Restore the project to change its files.",
  ],
  [
    "a sentence that says what failed",
    "old-drafts/",
    () => error(409, "exists", "Couldn't restore that folder. A file or a link has its name now."),
    "Couldn't restore that folder. A file or a link has its name now.",
  ],
  [
    "a folder restored in part",
    "old-drafts/",
    () => restored({ path: "old-drafts", files: 12, failed: 3 }),
    "Couldn't restore 3 of the 12 files in old-drafts. Try again.",
  ],
  [
    "a folder of which nothing came back",
    "old-drafts/",
    () => restored({ path: "old-drafts", files: 12, failed: 12 }),
    "Couldn't restore old-drafts. Try again.",
  ],
])("%s after the view was left is said in a toast that stays", async (_, name, answer, line) => {
  const { state } = serve();
  const done = deferred<Response>();
  state.restore = () => done.promise;
  const { router } = view();
  await press(name);
  await userEvent.click(toBack());
  await act(async () => done.resolve(answer()));
  const said = (await screen.findByText(line)).closest("[data-sonner-toast]") as HTMLElement;
  expect(within(said).getByRole("button", { name: "Close" })).toBeInTheDocument();
  await userEvent.click(within(said).getByRole("button", { name: "Deleted files" }));
  await waitFor(async () => expect(await heading()).toHaveFocus());
  expect(search(router)).toEqual({ view: "deleted" });
});

test("a toast after the view was left shows a name's control characters", async () => {
  const { state } = serve({ entries: [row("a\u202eb.md", 1)] });
  const done = deferred<Response>();
  state.restore = () => done.promise;
  view();
  await press("a⟨U+202E⟩b.md");
  await userEvent.click(toBack());
  await act(async () => done.resolve(error(500, "internal_error", "Internal server error")));
  expect(await screen.findByText("Couldn't restore a⟨U+202E⟩b.md. Try again.")).toBeInTheDocument();
});

/** What the list has once 9 of the folder's 12 files are back: no row for the folder, one for each file left. */
const LEFT = ["a.md", "b.md", "c.md"].map((n, i) => row(`old-drafts/${n}`, 19 - i));

test.each([
  [
    "an answer with files left",
    () => restored({ path: "old-drafts", files: 12, failed: 3 }),
    "Couldn't restore 3 of its 12 files. Try again.",
  ],
  [
    "an error",
    () => error(502, "bad_gateway", "Bad gateway"),
    "Couldn't restore the whole folder. Try again.",
  ],
])(
  "a folder's row keeps %s and stands for the files left in it, and restores it again",
  async (_, reply, line) => {
    const { state, restores } = serve();
    state.restore = () => {
      state.list = answer([row("old-drafts/new.md", 40), ...LEFT]);
      return reply();
    };
    view();
    await press("old-drafts/");
    // Deleted after the folder: no part of its row.
    await rowOf("new.md");
    const li = await rowOf("old-drafts/");
    expect(within(li).getByRole("alert")).toHaveTextContent(line);
    expect(screen.queryByText("c.md")).toBeNull();
    // A search finds them all the same.
    await userEvent.type(screen.getByRole("searchbox"), "c.md");
    await rowOf("c.md");
    await userEvent.clear(screen.getByRole("searchbox"));
    expect(screen.queryByText("c.md")).toBeNull();
    expect(within(await rowOf("old-drafts/")).getByRole("button", { name: "Open" })).toBeVisible();
    state.restore = () => {
      state.list = answer([]);
      return restored({ path: "old-drafts", files: 3 });
    };
    await userEvent.click(restoreIn(await rowOf("old-drafts/")));
    await waitFor(() => expect(screen.queryByText("old-drafts/")).toBeNull());
    expect(restores().map((c) => (c.body as DeletedEntry).id)).toEqual([20, 20]);
  },
);

test("Open after a restore that was cut off goes to the folder", async () => {
  const { state } = serve();
  state.restore = () => {
    state.list = answer(LEFT);
    return error(502, "bad_gateway", "Bad gateway");
  };
  const { router } = view();
  await press("old-drafts/");
  await userEvent.click(await screen.findByRole("button", { name: "Open" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/projects/p1/old-drafts"));
});

test.each([
  ["old-drafts/", "Couldn't restore that folder. Try again."],
  ["plan.md", "Couldn't restore. Try again."],
])("%s cut off with nothing back says that alone", async (name, line) => {
  const { state } = serve();
  state.restore = unreachable;
  view();
  await press(name);
  const li = await rowOf(name);
  await waitFor(() => expect(within(li).getByRole("alert").textContent).toBe(line));
  expect(within(li).queryByRole("button", { name: "Open" })).toBeNull();
  expect(restoreIn(li)).toBeInTheDocument();
});

const unreachable = () => error(502, "files_unreachable", "Brownie can't reach the files.");

test.each([
  [
    "an error",
    unreachable,
    "Couldn't restore old-drafts. Brownie can't reach the files.",
    "Couldn't restore the whole folder. Try again.",
  ],
  [
    "files left",
    () => restored({ path: "old-drafts", files: 12, failed: 3 }),
    "Couldn't restore 3 of the 12 files in old-drafts. Try again.",
    "Couldn't restore 3 of its 12 files. Try again.",
  ],
])(
  "a restore cut off with %s is said while the files can't be shown, and its row restores it once they are back",
  async (_, reply, said, line) => {
    const { state, api, restores } = serve();
    const file = "GET /api/projects/p1/files?as=file";
    state.restore = () => {
      state.list = answer(LEFT);
      api.on(file, unreachable);
      return reply();
    };
    view();
    await press("old-drafts/");
    await screen.findByRole("heading", { name: "Can't show the files right now" });
    expect(screen.getByRole("alert")).toHaveTextContent(said);

    api.on(file, () => json(folderFile("")));
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    const li = await rowOf("old-drafts/");
    await waitFor(() => expect(within(li).getByRole("alert")).toHaveTextContent(line));
    state.restore = () => {
      state.list = answer([]);
      return restored({ path: "old-drafts", files: 3 });
    };
    await userEvent.click(restoreIn(li));
    await waitFor(() => expect(screen.queryByText("old-drafts/")).toBeNull());
    expect(restores().map((c) => (c.body as DeletedEntry).id)).toEqual([20, 20]);
  },
);

test("leaving the view while the files can't be shown drops its failed rows", async () => {
  const { state, api } = serve();
  const file = "GET /api/projects/p1/files?as=file";
  state.restore = () => {
    api.on(file, unreachable);
    return unreachable();
  };
  const { router } = view();
  await press("plan.md");
  await screen.findByRole("heading", { name: "Can't show the files right now" });
  expect(screen.getByRole("alert")).toBeInTheDocument();
  await act(async () => {
    await router.navigate({ to: "/projects/$id/$", params: { id: "p1", _splat: "" }, search: {} });
  });
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
});

test("a toast's Open gives the focus to the name of what it opens", async () => {
  const { state } = serve();
  state.restore = () => restored({ path: "notes.txt" });
  view();
  await press("notes-old.txt");
  await userEvent.click(await screen.findByRole("button", { name: "Open" }));
  await waitFor(() => expect(screen.getByRole("heading", { name: "notes.txt" })).toHaveFocus());
});

test("Open on a partly restored folder gives the focus to the folder's name", async () => {
  const { state } = serve();
  state.restore = () => restored({ path: "docs", files: 12, failed: 3 });
  view();
  await press("old-drafts/");
  await userEvent.click(await screen.findByRole("button", { name: "Open" }));
  await waitFor(() => expect(screen.getByRole("heading", { name: "docs" })).toHaveFocus());
});

test("leaving the view drops a failed row that the list no longer has", async () => {
  const { state } = serve();
  state.restore = () => {
    state.list = answer(LEFT);
    return restored({ path: "old-drafts", files: 12, failed: 3 });
  };
  view();
  await press("old-drafts/");
  expect(await screen.findByRole("alert")).toBeInTheDocument();
  await userEvent.click(toBack());
  await fromMenu();
  await rowOf("c.md");
  expect(screen.queryByText("old-drafts/")).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
});

test("a failure said in a toast leaves no row behind", async () => {
  const { state } = serve();
  const done = deferred<Response>();
  state.restore = () => done.promise;
  view();
  await press("plan.md");
  await userEvent.click(toBack());
  await act(async () => done.resolve(error(500, "internal_error", "Internal server error")));
  await screen.findByText("Couldn't restore plan.md. Try again.");
  await fromMenu();
  await rowOf("plan.md");
  expect(screen.queryByRole("alert")).toBeNull();
});

test("a failure after leaving the view and coming back is said in its row alone", async () => {
  const { state } = serve();
  const done = deferred<Response>();
  state.restore = () => done.promise;
  view();
  await press("plan.md");
  await userEvent.click(toBack());
  await fromMenu();
  await heading();
  await act(async () => done.resolve(error(500, "internal_error", "Internal server error")));
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't restore. Try again.");
  expect(document.querySelector("[data-sonner-toast]")).toBeNull();
});

/** A look further back that is on its way, and what it finds. */
async function looking(state: ReturnType<typeof serve>["state"]) {
  const older = deferred<Response>();
  let asked = 0;
  state.older.c1 = () => (asked++ === 0 ? older.promise : json(answer([DRAFTS])));
  await userEvent.click(await screen.findByRole("button", { name: "Look further back" }));
  return () => act(async () => older.resolve(json(answer([DRAFTS]))));
}
const LATE = row("late.md", 50);

test.each([
  ["Refresh", () => userEvent.click(screen.getByRole("button", { name: "Refresh" }))],
  [
    "news of the project",
    async () => act(() => ws.onMessage?.({ type: "projects_changed", ids: ["p1"] })),
  ],
  [
    "a reconnect",
    // The first open reads nothing again.
    async () =>
      act(() => {
        ws.onOpen?.();
        ws.onOpen?.();
      }),
  ],
])("%s doesn't stop a look further back, and the list is read again", async (_, reread) => {
  const { state } = serve();
  state.list = answer([PLAN], { since: at(8), next: "c1" });
  view();
  await rowOf("plan.md");
  const finish = await looking(state);
  state.list = answer([LATE, PLAN], { since: at(8), next: "c1" });
  await reread();
  expect(screen.getByText("Looking…")).toBeInTheDocument();
  await finish();
  expect(await rowOf("late.md")).toBeInTheDocument();
  expect(await rowOf("old-drafts/")).toBeInTheDocument();
});

test("a look that fails after news of the project says so, and the list is read again", async () => {
  const { state } = serve();
  state.list = answer([PLAN], { since: at(8), next: "c1" });
  const older = deferred<Response>();
  let asked = 0;
  state.older.c1 = () => (asked++ === 0 ? older.promise : json(answer([DRAFTS])));
  view();
  await rowOf("plan.md");
  await userEvent.click(screen.getByRole("button", { name: "Look further back" }));
  state.list = answer([LATE, PLAN], { since: at(8), next: "c1" });
  act(() => ws.onMessage?.({ type: "projects_changed", ids: ["p1"] }));
  await act(async () =>
    older.resolve(error(502, "files_unreachable", "Brownie can't reach the files.")),
  );
  expect(await rowOf("late.md")).toBeInTheDocument();
  expect(screen.getByRole("alert")).toHaveTextContent("Couldn't look further back. Try again.");
  await userEvent.click(screen.getByRole("button", { name: "Look further back" }));
  expect(await rowOf("old-drafts/")).toBeInTheDocument();
  expect(screen.queryByRole("alert")).toBeNull();
});

test("a delete's Undo doesn't stop a look further back", async () => {
  const { api, state } = serve();
  state.list = answer([PLAN], { since: at(8), next: "c1" });
  api.on("DELETE /api/projects/p1/files/notes.txt", () =>
    json({
      undo: {
        at: new Date().toISOString(),
        undoUntil: new Date(Date.now() + 60_000).toISOString(),
      },
    }),
  );
  api.on("POST /api/projects/p1/undo", () => json({}));
  renderApp("/projects/p1/notes.txt", alice);
  await userEvent.click(await screen.findByRole("button", { name: "Delete notes.txt" }));
  await screen.findByText("Deleted notes.txt");
  await fromMenu();
  const finish = await looking(state);
  await userEvent.click(screen.getByRole("button", { name: "Undo" }));
  await waitFor(() => expect(api.calls.some((c) => c.url === "/api/projects/p1/undo")).toBe(true));
  expect(screen.getByText("Looking…")).toBeInTheDocument();
  await finish();
  expect(await rowOf("old-drafts/")).toBeInTheDocument();
});

test("the last Show 50 more hands the focus to the first row it showed", async () => {
  const many = Array.from({ length: 60 }, (_, i) => row(`specs/file-${i}.md`, 200 - i));
  serve({ entries: many });
  view();
  await rowOf("file-0.md");
  await userEvent.click(screen.getByRole("button", { name: "Show 50 more" }));
  await waitFor(async () => expect(restoreIn(await rowOf("file-50.md"))).toHaveFocus());
});

test.each([
  ["a row", [DRAFTS], async () => restoreIn(await rowOf("old-drafts/"))],
  ["nothing", [], () => heading()],
])("the last Look further back that finds %s hands the focus on", async (_, found, target) => {
  const { state } = serve();
  state.list = answer([PLAN], { since: at(8), next: "c1" });
  state.older.c1 = () => json(answer(found));
  view();
  await rowOf("plan.md");
  await userEvent.click(screen.getByRole("button", { name: "Look further back" }));
  await waitFor(() => expect(screen.queryByText(/^Showing files deleted since/)).toBeNull());
  await waitFor(async () => expect(await target()).toHaveFocus());
});

test("with nothing deleted, a search adds no second empty line", async () => {
  serve({ entries: [] });
  view();
  await screen.findByText("Nothing deleted in the last 30 days.");
  await userEvent.type(screen.getByRole("searchbox"), "zzz");
  expect(screen.queryByText(/No deleted files match/)).toBeNull();
  expect(screen.getByText("Nothing deleted in the last 30 days.")).toBeInTheDocument();
});

test("after a press elsewhere, a row that leaves takes no focus", async () => {
  const { state } = serve();
  view();
  const button = restoreIn(await rowOf("plan.md"));
  act(() => button.focus());
  // As a press on space that takes no focus: the focus goes to the page's body.
  fireEvent.pointerDown(screen.getByText("Deleted files are kept for 30 days."));
  act(() => button.blur());
  state.list = answer([DRAFTS, NOTES]);
  act(() => ws.onMessage?.({ type: "projects_changed", ids: ["p1"] }));
  await waitFor(() => expect(screen.queryByText("plan.md")).toBeNull());
  expect(document.body).toHaveFocus();
});

test("an agent's Files page asks nothing for the deleted files' address", async () => {
  const ref = refFor("lead");
  mockApi({
    [`GET /api/agents/${ref}`]: () => json(detail({ handle: "lead", displayName: "Lead" })),
    ...filesApi(
      { "": listing("", [entry("notes.txt", "file")]) },
      { "notes.txt": textFile("notes.txt", "as it is", "h") },
    ),
  });
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const { router } = renderApp(`/agents/${ref}/files/notes.txt`, alice);
  await type();
  await act(() => router.navigate({ href: `/agents/${ref}/files/notes.txt?view=deleted` }));
  expect(search(router)).toEqual({ view: "deleted" });
  expect(confirm).not.toHaveBeenCalled();
  expect((await editor()).state.doc.toString()).toBe("mine as it is");
});
