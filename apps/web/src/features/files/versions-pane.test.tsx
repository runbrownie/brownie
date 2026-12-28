import type { FileVersion, OpenFile, Project } from "@brownie/shared";
import { EditorView } from "@codemirror/view";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeEach, expect, test, vi } from "vitest";
import { hostGroup, library, skill } from "@/features/skills/fixtures";
import type { WsOptions } from "@/lib/ws";
import { clearToasts, toastTimersDone } from "@/test/clear-toasts";
import { mintLinks } from "@/test/fake-links";
import { fakeMatchMedia } from "@/test/fake-match-media";
import {
  entry,
  filesApi,
  folderFile,
  imageFile,
  listing,
  opaqueFile,
  textFile,
} from "@/test/files-fixtures";
import { json, mockApi } from "@/test/mock-api";
import { stubPageWidth } from "@/test/page-width";
import { refFor } from "@/test/refs";
import { alice, renderApp } from "@/test/render-app";
import { detail } from "@/test/session-fixtures";

afterAll(toastTimersDone);

const ws = vi.hoisted(() => ({ onMessage: undefined as WsOptions["onMessage"] | undefined }));
vi.mock("@/lib/ws", () => ({
  connectWs: (o: WsOptions) => {
    ws.onMessage = o.onMessage;
    return { close() {}, status: () => "open", send: () => true };
  },
}));
vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const FILES = "/api/projects/p1/files";
const VERSIONS = "/api/projects/p1/versions";
const RESTORE = `${VERSIONS}/restore`;
const WIDE = 1440;
const PHONE = 390;

beforeEach(() => {
  stubPageWidth(WIDE);
  fakeMatchMedia.install(false);
  Element.prototype.scrollIntoView = vi.fn();
  localStorage.clear();
});
afterEach(async () => {
  await clearToasts();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const DEV = refFor("dev");
const SAM = refFor("sam");
const COS = refFor("or-cos");

const person = (handle: string, name: string, kind: "agent" | "human") => ({
  id: handle,
  ref: refFor(handle),
  kind,
  handle,
  name,
  state: "live",
  avatar: kind === "agent" ? { avatarVersion: null, color: null } : null,
});

// Local times, as the page shows them.
const at = (day: number, hour: number, minute: number) =>
  new Date(new Date().getFullYear(), 11, day, hour, minute).toISOString();

const version = (id: number, day: number, over: Partial<FileVersion> = {}): FileVersion => ({
  id,
  at: at(day, 9, id),
  by: { ref: DEV },
  size: 3300,
  restoredFrom: null,
  ...over,
});

const VERSION_LIST = [
  version(30, 26, { by: { ref: SAM } }),
  version(22, 22),
  version(14, 14, { by: "brownie", restoredFrom: at(12, 8, 0) }),
  version(12, 12, { by: "unknown" }),
];

const error = (status: number, code: string, message: string) =>
  json({ error: { code, message } }, status);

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

/** The project `p1` with `notes.txt` and its versions; `state` can change under the page. */
function serve(over: Partial<Project> = {}) {
  const state = {
    content: "as it is",
    versions: VERSION_LIST,
    old: {} as Record<number, OpenFile>,
  };
  const current = () => json(textFile("notes.txt", state.content, `h-${state.content}`));
  const api = mockApi({
    "POST /api/links": mintLinks(),
    "GET /api/projects": () => json({ projects: [], archived: [], everyone: { blocked: false } }),
    "GET /api/projects/p1": () => json(project(over)),
    "GET /api/principals": () =>
      json({
        principals: [
          person("dev", "Developer", "agent"),
          person("sam", "Sam Stone", "human"),
          { ref: COS, kind: "agent", private: { ownerLabel: "Or's Chief of Staff" } },
        ],
      }),
    [`GET ${FILES}?as=list`]: () =>
      json(listing("", [entry("notes.txt", "file"), entry("docs", "folder")])),
    [`GET ${FILES}?as=file`]: () => json(folderFile("")),
    [`GET ${FILES}/docs?as=list`]: () => json(listing("docs", [])),
    [`GET ${FILES}/docs?as=file`]: () => json(folderFile("docs")),
    [`GET ${FILES}/notes.txt?as=file`]: current,
    [`GET ${VERSIONS}/notes.txt`]: () => json({ versions: state.versions }),
    [`GET ${VERSIONS}/notes.txt?`]: (_b, url) => {
      const id = Number(new URL(url, "http://x").searchParams.get("version"));
      return json(state.old[id] ?? textFile("notes.txt", `text of ${id}`, `v${id}`));
    },
    [`POST ${RESTORE}`]: (body) => {
      const { version: id } = body as { version: number };
      state.content = `text of ${id}`;
      return json({ before: 30 });
    },
  });
  return { state, api };
}

type Router = ReturnType<typeof renderApp>["router"];
const search = (router: Router) => router.state.location.search as Record<string, unknown>;
const open = (query = "", path = "notes.txt") => renderApp(`/projects/p1/${path}${query}`, alice);
const history = () => screen.findByRole("button", { name: "History" });
const options = () => screen.findAllByRole("option");
const selected = () => screen.getByRole("option", { selected: true });
/** The text the named editor or viewer holds. */
async function shows(text: string) {
  await waitFor(() => {
    const texts = screen
      .queryAllByRole("textbox")
      .map((el) => EditorView.findFromDOM(el as HTMLElement)?.state.doc.toString());
    expect(texts).toContain(text);
  });
}
const toBack = () => screen.getByRole("button", { name: "Back to file" });

test("History lists the versions with who and when, the newest earlier one selected", async () => {
  serve();
  const { router } = open();
  await userEvent.click(await history());
  const rows = await options();
  expect(search(router)).toEqual({ view: "versions" });
  await waitFor(() => expect(rows[0]).toHaveTextContent("Now · currentSam Stone3.2 KB"));
  await waitFor(() => expect(rows[1]).toHaveTextContent(/22 Dec, 09:22.*Developer.*@dev.*3\.2 KB/));
  // Shown over the look, and in the row to a screen reader alone.
  expect(within(rows[1] as HTMLElement).getByText("@dev")).toHaveClass("sr-only");
  expect(rows[2]).toHaveTextContent(/14 Dec, 09:14BrownieRestored from 12 Dec, 08:00/);
  expect(rows[3]).toHaveTextContent(/12 Dec, 09:12Unknown/);
  expect(rows[1]).toHaveAttribute("aria-selected", "true");
  await waitFor(() => expect(rows[1]).toHaveFocus());
  expect(screen.getByText("Earlier versions are kept for 30 days.")).toBeInTheDocument();
  expect(
    await screen.findByText("22 Dec, 09:22 · saved by Developer @dev · 3.2 KB"),
  ).toBeInTheDocument();
  expect(screen.getByRole("heading", { level: 2, name: "notes.txt" })).toBeInTheDocument();
  await shows("text of 22");
});

test("the file as it is can't be restored", async () => {
  serve();
  open("?view=versions");
  const rows = await options();
  await userEvent.click(rows[0] as HTMLElement);
  await shows("text of 30");
  expect(screen.queryByRole("button", { name: "Restore this version" })).toBeNull();
});

test.each([
  ["Back to file", () => userEvent.click(toBack())],
  ["Escape", () => userEvent.keyboard("{Escape}")],
])("%s returns to the file, with the focus on History", async (_, leave) => {
  serve();
  const { router } = open();
  await userEvent.click(await history());
  await waitFor(() => expect(selected()).toHaveFocus());
  await leave();
  await shows("as it is");
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(search(router)).toEqual({});
  await waitFor(() => expect(screen.getByRole("button", { name: "History" })).toHaveFocus());
});

test("Up and Down move the selection, and the look and the address follow", async () => {
  serve();
  const { router } = open("?view=versions");
  await waitFor(() => expect(selected()).toHaveFocus());
  await userEvent.keyboard("{ArrowDown}");
  await shows("text of 14");
  expect(search(router)).toEqual({ view: "versions", version: 14 });
  expect(selected()).toHaveFocus();
  expect(selected()).toHaveTextContent("14 Dec");
  await userEvent.keyboard("{ArrowUp}{ArrowUp}");
  await shows("text of 30");
  expect(selected()).toHaveTextContent("Now · current");
});

test("narrow: the list, then a version's look, and both ways back", async () => {
  stubPageWidth(PHONE);
  serve();
  const { router } = open("?view=versions");
  await waitFor(() => expect(selected()).toHaveFocus());
  expect(screen.queryByRole("button", { name: "Restore this version" })).toBeNull();

  await userEvent.keyboard("{ArrowDown}");
  expect(search(router)).toEqual({ view: "versions" });
  await userEvent.keyboard("{Enter}");
  await shows("text of 14");
  expect(search(router)).toEqual({ view: "versions", version: 14 });
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(screen.getByRole("button", { name: "Restore this version" })).toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole("button", { name: "Versions" })).toHaveFocus());

  await userEvent.click(screen.getByRole("button", { name: "Versions" }));
  await waitFor(() => expect(selected()).toHaveTextContent("14 Dec"));
  await waitFor(() => expect(selected()).toHaveFocus());

  await userEvent.click((await options())[1] as HTMLElement);
  await shows("text of 22");
  act(() => router.history.back());
  await waitFor(() => expect(screen.getByRole("listbox")).toBeInTheDocument());
  expect(search(router)).toEqual({ view: "versions" });
});

test.each([
  ["wide", WIDE],
  ["narrow", PHONE],
])("%s: an address with a version opens on it, and Back leaves the mode", async (_, width) => {
  stubPageWidth(width);
  serve();
  const { router } = open();
  await shows("as it is");
  await act(() => router.navigate({ href: "/projects/p1/notes.txt?view=versions" }));
  await act(() => router.navigate({ href: "/projects/p1/notes.txt?view=versions&version=14" }));
  await shows("text of 14");
  act(() => router.history.back());
  await screen.findByRole("listbox");
  act(() => router.history.back());
  await shows("as it is");
  expect(screen.queryByRole("listbox")).toBeNull();
});

test("a reload on a version's address shows that version", async () => {
  serve();
  open("?view=versions&version=14");
  await shows("text of 14");
  await waitFor(() => expect(selected()).toHaveTextContent("14 Dec"));
});

test.each([
  ["wide", WIDE],
  ["narrow", PHONE],
])("%s: restoring shows the restored file, and Undo puts back what was there", async (_, width) => {
  stubPageWidth(width);
  const { api } = serve();
  const { router } = open("?view=versions&version=22");
  await shows("text of 22");
  await userEvent.click(screen.getByRole("button", { name: "Restore this version" }));
  await screen.findByText("Restored the 22 Dec, 09:22 version");
  await shows("text of 22");
  expect(screen.queryByRole("button", { name: "Restore this version" })).toBeNull();
  expect(search(router)).toEqual({});
  await waitFor(() =>
    expect(screen.getByRole("heading", { level: 2, name: "notes.txt" })).toHaveFocus(),
  );
  await userEvent.click(screen.getByRole("button", { name: "Undo" }));
  await shows("text of 30");
  expect(api.calls.filter((c) => c.url === RESTORE).map((c) => c.body)).toEqual([
    { path: "notes.txt", version: 22 },
    { path: "notes.txt", version: 30 },
  ]);
});

test("an Undo pressed over unsaved changes leaves them in the editor", async () => {
  serve();
  open("?view=versions");
  await userEvent.click(await screen.findByRole("button", { name: "Restore this version" }));
  await screen.findByText("Restored the 22 Dec, 09:22 version");
  await shows("text of 22");
  await userEvent.type(screen.getByRole("textbox", { name: "notes.txt" }), "mine ");
  await userEvent.click(screen.getByRole("button", { name: "Undo" }));
  await screen.findByRole("button", { name: /Reload/ });
  await shows("mine text of 22");
});

test("while a restore runs the button says so and sends nothing more", async () => {
  const { api } = serve();
  let finish = (_: Response) => {};
  api.on(`POST ${RESTORE}`, () => new Promise<Response>((done) => (finish = done)));
  open("?view=versions");
  await userEvent.click(await screen.findByRole("button", { name: "Restore this version" }));
  const button = await screen.findByRole("button", { name: /Restoring…/ });
  await userEvent.click(button);
  expect(api.calls.filter((c) => c.url === RESTORE)).toHaveLength(1);
  act(() => finish(json({ before: 30 })));
  await screen.findByText("Restored the 22 Dec, 09:22 version");
});

test.each([
  ["any failure", error(500, "internal", "Boom."), "Couldn't restore that version. Try again."],
  [
    "files that can't be reached",
    error(503, "files_unreachable", "Brownie can't reach the files."),
    "Couldn't restore that version. Brownie can't reach the files.",
  ],
  [
    "a file changed meanwhile",
    error(
      409,
      "version_conflict",
      "Couldn't restore that version. The file was changed meanwhile. Try again.",
    ),
    "Couldn't restore that version. The file was changed meanwhile. Try again.",
  ],
])("%s is said above the button", async (_, answer, line) => {
  const { api } = serve();
  api.on(`POST ${RESTORE}`, () => answer.clone());
  open("?view=versions");
  await userEvent.click(await screen.findByRole("button", { name: "Restore this version" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(line);
  expect(screen.getByRole("button", { name: "Restore this version" })).toBeInTheDocument();
});

test.each([
  [
    "files that can't be reached",
    error(503, "files_unreachable", "Brownie can't reach the files."),
    "Couldn't undo the restore of notes.txt. Brownie can't reach the files.",
  ],
  [
    "a project that was archived",
    error(409, "project_archived", "Restore the project to change its files."),
    "Couldn't undo the restore of notes.txt. Restore the project to change its files.",
  ],
  [
    "a file changed meanwhile",
    error(
      409,
      "version_conflict",
      "Couldn't restore that version. The file was changed meanwhile. Try again.",
    ),
    "Couldn't undo the restore of notes.txt. Open History to try again.",
  ],
  [
    "any other failure",
    error(500, "internal", "Boom."),
    "Couldn't undo the restore of notes.txt. Open History to try again.",
  ],
])("an Undo that fails for %s says so in a toast that stays", async (_, answer, line) => {
  const { api } = serve();
  open("?view=versions");
  await userEvent.click(await screen.findByRole("button", { name: "Restore this version" }));
  await screen.findByText("Restored the 22 Dec, 09:22 version");
  await shows("text of 22");
  api.on(`POST ${RESTORE}`, () => answer.clone());
  await userEvent.click(screen.getByRole("button", { name: "Undo" }));
  const said = (await screen.findByText(line)).closest("li") as HTMLElement;
  expect(within(said).getByRole("button", { name: "Close" })).toBeInTheDocument();
});

test("after a restore refused for a change made meanwhile, the list has that change", async () => {
  const { api, state } = serve();
  api.on(`POST ${RESTORE}`, () => {
    state.versions = [version(40, 27), ...VERSION_LIST];
    return error(409, "version_conflict", "Couldn't restore that version. Try again.");
  });
  open("?view=versions");
  await userEvent.click(await screen.findByRole("button", { name: "Restore this version" }));
  await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(5));
  expect(selected()).toHaveTextContent("22 Dec");
  expect(screen.getByRole("alert")).toHaveTextContent("Couldn't restore that version. Try again.");
});

test("a version that can't be loaded says so, with Retry", async () => {
  const { api } = serve();
  api.on(`GET ${VERSIONS}/notes.txt?`, () => error(500, "internal", "Something went wrong."));
  open("?view=versions");
  expect(await screen.findByText("Couldn't load this version.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
});

test("a restore cut off is said while the files can't be shown, and above the button once they are back", async () => {
  const { api } = serve();
  const file = `GET ${FILES}/notes.txt?as=file`;
  const line = "Couldn't restore that version. Brownie can't reach the files.";
  const unreachable = () => error(503, "files_unreachable", "Brownie can't reach the files.");
  api.on(`POST ${RESTORE}`, () => {
    api.on(file, unreachable);
    return unreachable();
  });
  open("?view=versions&version=14");
  await shows("text of 14");
  await userEvent.click(screen.getByRole("button", { name: "Restore this version" }));
  await screen.findByRole("heading", { name: "Can't show the files right now" });
  expect(screen.getByRole("alert")).toHaveTextContent(line);

  api.on(file, () => json(textFile("notes.txt", "as it is", "h1")));
  await userEvent.click(screen.getByRole("button", { name: "Retry" }));
  await shows("text of 14");
  expect(screen.getByRole("alert")).toHaveTextContent(line);
  await userEvent.click((await options())[1] as HTMLElement);
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
});

test("History is on while the versions show, and pressing it goes back to the file", async () => {
  serve();
  const { router } = open();
  expect(await history()).toHaveAttribute("aria-pressed", "false");
  await userEvent.click(await history());
  await options();
  expect(await history()).toHaveAttribute("aria-pressed", "true");
  await userEvent.click(await history());
  await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
  expect(search(router)).toEqual({});
  await waitFor(async () => expect(await history()).toHaveAttribute("aria-pressed", "false"));
});

test("an Undo refused because the files can't be reached looks at the file again", async () => {
  const { api } = serve();
  open("?view=versions");
  await userEvent.click(await screen.findByRole("button", { name: "Restore this version" }));
  await screen.findByText("Restored the 22 Dec, 09:22 version");
  await shows("text of 22");
  const reads = () => api.calls.filter((c) => c.url === `${FILES}/notes.txt?as=file`).length;
  const before = reads();
  api.on(`POST ${RESTORE}`, () =>
    error(503, "files_unreachable", "Brownie can't reach the files."),
  );
  await userEvent.click(screen.getByRole("button", { name: "Undo" }));
  await waitFor(() => expect(reads()).toBeGreaterThan(before));
});

test.each([
  [
    "any failure",
    () => error(500, "internal", "Boom."),
    "Couldn't restore that version. Try again.",
  ],
  [
    "files that can't be reached",
    () => error(503, "files_unreachable", "Brownie can't reach the files."),
    "Couldn't restore that version. Brownie can't reach the files.",
  ],
])("%s after another version was picked is said in a toast that stays", async (_, answer, line) => {
  const { api } = serve();
  let finish = (_: Response) => {};
  api.on(`POST ${RESTORE}`, () => new Promise<Response>((done) => (finish = done)));
  open("?view=versions");
  await userEvent.click(await screen.findByRole("button", { name: "Restore this version" }));
  await screen.findByRole("button", { name: /Restoring…/ });
  await userEvent.click((await options())[2] as HTMLElement);
  await shows("text of 14");
  await act(async () => finish(answer()));
  const said = (await screen.findByText(line)).closest("li") as HTMLElement;
  expect(within(said).getByRole("button", { name: "Close" })).toBeInTheDocument();
});

test.each([
  ["showing", `GET ${VERSIONS}/notes.txt?version=12&as=file`, "GET"],
  ["restoring", `POST ${RESTORE}`, "POST"],
])("a version that expired is said when %s it, and the list is read again", async (_, key, m) => {
  const { api, state } = serve();
  api.on(key, () => {
    state.versions = VERSION_LIST.slice(0, 3);
    return error(404, "version_not_found", "That version isn't kept any more.");
  });
  open("?view=versions&version=12");
  if (m === "POST")
    await userEvent.click(await screen.findByRole("button", { name: "Restore this version" }));
  expect(await screen.findByText("That version isn't kept any more.")).toBeInTheDocument();
  await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(3));
});

test("an address naming a version that isn't listed says so", async () => {
  serve();
  const { router } = open("?view=versions&version=999");
  expect(await screen.findByText("That version isn't kept any more.")).toBeInTheDocument();
  await waitFor(() => expect(search(router)).toEqual({ view: "versions" }));
});

test("a file with no earlier version says each save from now on is kept", async () => {
  const { state } = serve();
  state.versions = VERSION_LIST.slice(0, 1);
  open("?view=versions");
  expect(
    await screen.findByText("No earlier versions. Each save from now on is kept."),
  ).toBeInTheDocument();
});

test("versions still loading show still rows, and a failure offers Retry", async () => {
  const { api } = serve();
  let finish = (_: Response) => {};
  api.on(`GET ${VERSIONS}/notes.txt`, () => new Promise<Response>((done) => (finish = done)));
  open("?view=versions");
  await screen.findByRole("status", { name: "Loading versions" });
  api.on(`GET ${VERSIONS}/notes.txt`, () => json({ versions: VERSION_LIST }));
  act(() => finish(error(500, "internal", "Boom.")));
  expect(await screen.findByText("Couldn't load versions")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await options()).toHaveLength(4);
});

test("an archived project's versions can be viewed, not restored", async () => {
  const { api } = serve({ archived: { at: at(20, 14, 2), by: null } });
  open("?view=versions");
  await shows("text of 22");
  const button = screen.getByRole("button", { name: "Restore this version" });
  expect(button).toHaveAttribute("aria-disabled", "true");
  expect(button).toHaveAccessibleDescription("Restore the project to change its files.");
  await userEvent.click(button);
  expect(api.calls.filter((c) => c.method === "POST" && c.url === RESTORE)).toEqual([]);
});

test("a save by somebody else adds its row and leaves the selection", async () => {
  const { state } = serve();
  open("?view=versions");
  await waitFor(() => expect(selected()).toHaveTextContent("22 Dec"));
  state.versions = [version(31, 27), ...VERSION_LIST];
  act(() => ws.onMessage?.({ type: "projects_changed", ids: ["p1"] }));
  await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(5));
  expect(selected()).toHaveTextContent("22 Dec");
});

test("with unsaved changes History is held and says why, and the address can't open it", async () => {
  serve();
  const confirm = vi.spyOn(window, "confirm");
  const { router } = open();
  await userEvent.type(await screen.findByRole("textbox", { name: "notes.txt" }), "xyz");
  const button = await history();
  expect(button).toHaveAttribute("aria-disabled", "true");
  expect(button).toHaveAccessibleDescription(
    "Save or discard your changes to see earlier versions.",
  );
  const announced = () =>
    screen.queryAllByRole("status").filter((el) => el.textContent?.includes("Save or discard"));
  expect(announced()).toEqual([]);
  await userEvent.click(button);
  expect(announced()).toHaveLength(1);
  expect(screen.queryByRole("listbox")).toBeNull();
  await act(() => router.navigate({ href: "/projects/p1/notes.txt?view=versions" }));
  await waitFor(() => expect(search(router)).toEqual({}));
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(screen.getByRole("button", { name: "Save changes" })).toBeInTheDocument();
  expect(confirm).not.toHaveBeenCalled();
});

test.each([
  ["a folder", "docs"],
  ["a missing file", "gone.txt"],
])("the versions of %s aren't asked for", async (_, path) => {
  const { api } = serve();
  open("?view=versions", path);
  await screen.findByRole("heading", { level: 1, name: "Brownie" });
  await screen.findByRole("tree");
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(screen.queryByRole("button", { name: "Back to file" })).toBeNull();
  expect(api.calls.filter((c) => c.url.startsWith(VERSIONS))).toEqual([]);
});

test("an agent's Files page has no History and ignores the address", async () => {
  const ref = refFor("lead");
  mockApi({
    [`GET /api/agents/${ref}`]: () => json(detail({ handle: "lead", displayName: "Lead" })),
    ...filesApi(
      { "": listing("", [entry("a.txt", "file")]) },
      { "a.txt": textFile("a.txt", "mine", "h") },
    ),
  });
  renderApp(`/agents/${ref}/files/a.txt?view=versions`, alice);
  await shows("mine");
  expect(screen.queryByRole("button", { name: "History" })).toBeNull();
  expect(screen.queryByRole("listbox")).toBeNull();
});

test("a skill's files have no History and ignore the address", async () => {
  const base = "/api/library/skills/host/tdd";
  mockApi({
    "GET /api/library/skills": () => json(library([hostGroup([skill("tdd")])])),
    [`GET ${base}`]: () =>
      json({
        ...skill("tdd"),
        group: "host",
        hooks: [],
        users: { agents: [], profiles: [], kits: [] },
        frontmatter: [],
        frontmatterError: null,
        files: { shown: 1, total: 1 },
      }),
    [`GET ${base}/list?`]: () => json(listing("", [entry("run.sh", "file")])),
    [`GET ${base}/file?path=run.sh`]: () => json(textFile("run.sh", "echo hi", "h")),
  });
  renderApp("/skills/host/tdd/run.sh?view=versions", alice);
  await shows("echo hi");
  expect(screen.queryByRole("button", { name: "History" })).toBeNull();
  expect(screen.queryByRole("listbox")).toBeNull();
});

test.each([
  ["an image", imageFile("notes.txt")],
  ["a file that isn't shown", opaqueFile("notes.txt", false)],
])("a version that is %s", async (_, file) => {
  const { state } = serve();
  state.old[22] = file;
  open("?view=versions");
  if (file.view.kind === "image")
    expect(await screen.findByRole("img", { name: "notes.txt" })).toHaveAttribute(
      "src",
      expect.stringContaining(`${VERSIONS}/notes.txt?version=22&as=raw`),
    );
  else {
    expect(
      await screen.findByText("This version can't be shown here. Download it."),
    ).toBeInTheDocument();
    // The strip's Download is the file as it is; this one is the version.
    expect(screen.getAllByRole("button", { name: "Download notes.txt" })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Download this version" })).toBeInTheDocument();
  }
});

test("a markdown version opens Rendered, with Source beside it", async () => {
  const { api } = serve();
  api.on(`GET ${FILES}/a.md?as=file`, () => json(textFile("a.md", "# Now", "h1")));
  api.on(`GET ${VERSIONS}/a.md`, () => json({ versions: VERSION_LIST }));
  api.on(`GET ${VERSIONS}/a.md?`, () => json(textFile("a.md", "# Then", "h0")));
  open("?view=versions", "a.md");
  expect(await screen.findByRole("heading", { name: "Then" })).toBeInTheDocument();
  await userEvent.click(screen.getByRole("radio", { name: "Source" }));
  await shows("# Then");
});

test.each([
  ["wide", WIDE],
  ["narrow at 200% text", PHONE / 2],
])("%s: a long name and a private Chief of Staff's are given whole", async (_, width) => {
  stubPageWidth(width);
  const { api, state } = serve();
  const long = "Wolfeschlegelsteinhausenbergerdorff ".repeat(3).trim();
  api.on("GET /api/principals", () =>
    json({
      principals: [
        { ...person("sam", long, "human") },
        { ref: COS, kind: "agent", private: { ownerLabel: "Or's Chief of Staff" } },
      ],
    }),
  );
  state.versions = [version(30, 26, { by: { ref: SAM } }), version(22, 22, { by: { ref: COS } })];
  open("?view=versions");
  const rows = await options();
  await waitFor(() => expect(rows[0]).toHaveTextContent(long));
  await waitFor(() => expect(within(rows[1] as HTMLElement).getByText("Or's Chief of Staff")));
  expect(rows[1]).not.toHaveTextContent("@");
});

test("a deleted account is named with the mark, muted, in the row and above the look", async () => {
  const { api } = serve();
  api.on("GET /api/principals", () =>
    json({
      principals: [{ ...person("sam", "Sam\u202e Stone", "human"), deleted: true as const }],
    }),
  );
  open("?view=versions&version=30");
  const rows = await options();
  await waitFor(() => expect(rows[0]).toHaveTextContent("(deleted)"));
  const name = rows[0]?.querySelector("[data-deleted-name]");
  expect(name).toHaveClass("text-muted-foreground");
  expect(name?.textContent).not.toContain("\u202e");
  const facts = await screen.findByText(/saved by .*Stone \(deleted\)/);
  expect(facts.textContent).not.toContain("\u202e");
});

test("a person who is still loading isn't drawn as an agent", async () => {
  const { api } = serve();
  api.on("GET /api/principals", () => new Promise<Response>(() => {}));
  open("?view=versions");
  const rows = await options();
  expect(rows[0]).toHaveTextContent("Now · current…");
});

test("a toast Undo keeps the text that a Discard can still bring back", async () => {
  serve();
  open("?view=versions");
  await userEvent.click(await screen.findByRole("button", { name: "Restore this version" }));
  await screen.findByText("Restored the 22 Dec, 09:22 version");
  await shows("text of 22");
  await userEvent.type(screen.getByRole("textbox", { name: "notes.txt" }), "mine ");
  await userEvent.click(screen.getByRole("button", { name: /Discard/ }));
  await screen.findAllByText(/Discarded/);
  // The toast's Undo is the older of the two on the page.
  const toast = screen.getByText("Restored the 22 Dec, 09:22 version").closest("li") as HTMLElement;
  await userEvent.click(within(toast).getByRole("button", { name: "Undo" }));
  await screen.findByRole("button", { name: /Reload/ });
  await shows("text of 22");
  const bar = screen
    .getAllByRole("button", { name: "Undo" })
    .filter((b) => !b.closest("li")) as HTMLElement[];
  expect(bar).toHaveLength(1);
  await userEvent.click(bar[0] as HTMLElement);
  await shows("mine text of 22");
});

test.each([
  ["wide", WIDE],
  ["narrow", PHONE],
])("%s: Back after a restore doesn't open the version again", async (_, width) => {
  stubPageWidth(width);
  serve();
  const { router } = open();
  await userEvent.click(await history());
  await waitFor(() => expect(selected()).toHaveFocus());
  await userEvent.keyboard("{Enter}");
  await userEvent.click(await screen.findByRole("button", { name: "Restore this version" }));
  await screen.findByText("Restored the 22 Dec, 09:22 version");
  act(() => router.history.back());
  await waitFor(() => expect(search(router)).not.toHaveProperty("version"));
  expect(screen.queryByRole("button", { name: "Restore this version" })).toBeNull();
});

test("a first earlier version that a later save adds doesn't take the focus", async () => {
  const { state } = serve();
  state.versions = VERSION_LIST.slice(0, 1);
  open("?view=versions");
  await screen.findByText("No earlier versions. Each save from now on is kept.");
  toBack().focus();
  state.versions = [version(31, 27), ...VERSION_LIST.slice(0, 1)];
  act(() => ws.onMessage?.({ type: "projects_changed", ids: ["p1"] }));
  await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(2));
  expect(toBack()).toHaveFocus();
});

test("leaving unsaved changes by Back for another file's versions opens them", async () => {
  const { api } = serve();
  api.on(`GET ${FILES}/b.txt?as=file`, () => json(textFile("b.txt", "bee", "hb")));
  api.on(`GET ${VERSIONS}/b.txt`, () => json({ versions: VERSION_LIST }));
  api.on(`GET ${VERSIONS}/b.txt?`, () => json(textFile("b.txt", "old bee", "h0")));
  vi.spyOn(window, "confirm").mockReturnValue(true);
  const { router } = open("?view=versions", "b.txt");
  await shows("old bee");
  await act(() => router.navigate({ href: "/projects/p1/notes.txt" }));
  await userEvent.type(await screen.findByRole("textbox", { name: "notes.txt" }), "xyz");
  act(() => router.history.back());
  await screen.findByRole("listbox");
  expect(search(router)).toEqual({ view: "versions" });
});

test("text typed while a restore runs stays in the editor", async () => {
  const { api, state } = serve();
  let finish = (_: Response) => {};
  api.on(`POST ${RESTORE}`, () => new Promise<Response>((done) => (finish = done)));
  open("?view=versions");
  await userEvent.click(await screen.findByRole("button", { name: "Restore this version" }));
  await userEvent.click(toBack());
  await userEvent.type(await screen.findByRole("textbox", { name: "notes.txt" }), "mine ");
  state.content = "text of 22";
  act(() => finish(json({ before: 30 })));
  await screen.findByText("Restored the 22 Dec, 09:22 version");
  await screen.findByRole("button", { name: /Reload/ });
  await shows("mine as it is");
});

test("Refresh adds a newer row and leaves the selection", async () => {
  const { state } = serve();
  open("?view=versions");
  await waitFor(() => expect(selected()).toHaveTextContent("22 Dec"));
  state.versions = [version(31, 27), ...VERSION_LIST];
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(5));
  expect(selected()).toHaveTextContent("22 Dec");
});
