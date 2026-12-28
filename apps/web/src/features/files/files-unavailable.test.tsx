import type { FileEntry, Project } from "@brownie/shared";
import { needsRepair } from "@brownie/shared";
import { EditorView } from "@codemirror/view";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { WsOptions } from "@/lib/ws";
import { clearToasts } from "@/test/clear-toasts";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { FakeXhr, file, installFakeXhr } from "@/test/fake-xhr";
import { entry, folderFile, listing, textFile } from "@/test/files-fixtures";
import { json, mockApi } from "@/test/mock-api";
import { stubPageWidth } from "@/test/page-width";
import { alice, renderApp } from "@/test/render-app";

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

const HEADING = "Can't show the files right now";
const KEEPS_TRYING =
  "Brownie can't reach this folder and keeps trying. Try again in a few minutes.";
const REFUSED = "The files here can't be reached right now. Try again in a few minutes.";
const REPAIR = needsRepair("brownie");

type Down = { status: number; code: string; message: string };
const UNREACHABLE: Down = { status: 503, code: "files_unreachable", message: REFUSED };
const BLOCKED: Down = { status: 409, code: "files_blocked", message: REPAIR };
const answer = ({ status, code, message }: Down) => json({ error: { code, message } }, status);

let visibility: DocumentVisibilityState = "visible";

beforeEach(() => {
  stubPageWidth(1440);
  fakeMatchMedia.install(false);
  Element.prototype.scrollIntoView = vi.fn();
  localStorage.clear();
  visibility = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
});
afterEach(async () => {
  vi.useRealTimers();
  await clearToasts();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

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
  archived: null,
  deletion: null,
};

// Undo is open for the next 30 s: the toast lasts that long, so the time has to be a near one.
const UNDO = {
  at: "2026-12-20T10:00:00.000Z",
  get undoUntil() {
    return new Date(Date.now() + 30_000).toISOString();
  },
};

/** The project `p1` and Everyone. While `state.down` is set, every read and every change of their files answers it. */
function serve(
  down?: Down,
  entries: FileEntry[] = [entry("docs", "folder"), entry("plan.md", "file")],
) {
  const state = { down, entries };
  const files =
    (of: () => unknown, status = 200) =>
    () =>
      state.down ? answer(state.down) : json(of(), status);
  const at = (id: string) => {
    const api = `/api/projects/${id}`;
    return {
      [`GET ${api}/files?as=list`]: files(() => listing("", state.entries)),
      [`GET ${api}/files?as=file`]: files(() => folderFile("")),
      [`GET ${api}/files/docs?as=list`]: files(() => listing("docs", [entry("a.txt", "file")])),
      [`GET ${api}/files/docs?as=file`]: files(() => folderFile("docs")),
      [`GET ${api}/files/plan.md?as=file`]: files(() => textFile("plan.md", "one", "h1")),
      [`PUT ${api}/files/plan.md?ifMatch=h1`]: files(() => ({
        size: 9,
        modifiedAt: project.createdAt,
        hash: "h2",
      })),
      [`DELETE ${api}/files/plan.md`]: files(() => ({ undo: UNDO })),
      [`POST ${api}/undo`]: files(() => ({})),
      [`POST ${api}/folders`]: files(() => ({}), 201),
    };
  };
  const api = mockApi({
    "GET /api/projects": () => json({ projects: [], archived: [], everyone: { blocked: false } }),
    "GET /api/projects/p1": () => json(project),
    ...at("p1"),
    ...at("everyone"),
  });
  const reads = () =>
    api.calls.filter((c) => c.method === "GET" && c.url.endsWith("as=file")).length;
  return { state, api, reads };
}

const block = () => screen.findByRole("heading", { level: 2, name: HEADING });
const noBlock = () => expect(screen.queryByRole("heading", { name: HEADING })).toBeNull();
const retry = () => screen.getByRole("button", { name: "Retry" });
const row = (name: RegExp) => screen.findByRole("link", { name });
const back = () => screen.queryAllByText("The files are back.");
/** A paragraph by its whole text: the path in it is its own element. */
const line = (text: string) =>
  screen.findByText((_, el) => el?.tagName === "P" && el.textContent === text);
/** The refetch that a change made by someone else causes. */
const someoneChanged = () =>
  act(() => ws.onMessage?.({ type: "projects_changed", ids: ["p1", "everyone"] }));

test.each([
  ["/projects/p1", UNREACHABLE, KEEPS_TRYING],
  ["/projects/p1/plan.md", UNREACHABLE, KEEPS_TRYING],
  ["/projects/p1/docs", BLOCKED, REPAIR],
  ["/projects/p1", BLOCKED, REPAIR],
  ["/projects/everyone", UNREACHABLE, KEEPS_TRYING],
  ["/projects/everyone", { ...BLOCKED, message: needsRepair("everyone") }, needsRepair("everyone")],
])("%s answered $code: the block replaces the tree and the pane", async (path, down, text) => {
  serve(down);
  renderApp(path, alice);
  expect(await block()).toBeInTheDocument();
  expect(await line(text)).toBeInTheDocument();
  expect(retry()).toBeInTheDocument();
  expect(screen.queryByRole("tree")).toBeNull();
  expect(screen.queryByText("No files yet")).toBeNull();
  // The header keeps Refresh and ⋯ only.
  expect(screen.getByRole("button", { name: "Refresh" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /^Actions for/ })).toBeInTheDocument();
  for (const name of ["Upload", "New folder", "Upload files"]) {
    expect(screen.queryByRole("button", { name })).toBeNull();
  }
});

test("in a narrow header, the menu offers no Upload or New folder", async () => {
  stubPageWidth(35 * 16);
  serve(UNREACHABLE);
  renderApp("/projects/p1", alice);
  await block();
  await userEvent.click(screen.getByRole("button", { name: "Actions for Brownie" }));
  expect(screen.getAllByRole("menuitem").map((el) => el.textContent)).toEqual([
    "Edit details…",
    "Copy folder path",
    "Deleted files…",
    "Archive project",
  ]);
});

test.each([
  [{ ...UNREACHABLE, message: REPAIR }, KEEPS_TRYING],
  [{ ...BLOCKED, message: REFUSED }, REFUSED],
])("the server's code decides the state, not its text ($code)", async (down, text) => {
  serve(down);
  renderApp("/projects/p1", alice);
  await block();
  expect(await line(text)).toBeInTheDocument();
});

test("another failure keeps its own line, with the tree beside it", async () => {
  serve({ status: 500, code: "internal", message: "Broken." });
  renderApp("/projects/p1", alice);
  expect(await screen.findByText("Couldn't open it: Broken.")).toBeInTheDocument();
  expect(screen.getByRole("tree")).toBeInTheDocument();
  noBlock();
});

test("a Retry that fails says Retrying… meanwhile, then leaves the block and the focus", async () => {
  const { api } = serve(UNREACHABLE);
  renderApp("/projects/p1", alice);
  await block();
  let settle = () => {};
  api.on("GET /api/projects/p1/files?as=file", async () => {
    await new Promise<void>((r) => {
      settle = r;
    });
    return answer(UNREACHABLE);
  });
  await userEvent.click(retry());
  const pressed = await screen.findByRole("button", { name: "Retrying…" });
  expect(pressed).toHaveFocus();
  expect(await block()).toBeInTheDocument();
  await act(async () => settle());
  await waitFor(() => expect(retry()).toHaveFocus());
  expect(retry()).toBe(pressed);
  expect(await line(KEEPS_TRYING)).toBeInTheDocument();
  expect(back()).toHaveLength(0);
});

test("a Retry that works moves focus to the first row and says once that the files are back", async () => {
  const { state } = serve(UNREACHABLE);
  renderApp("/projects/p1", alice);
  await block();
  state.down = undefined;
  await userEvent.click(retry());
  await waitFor(async () => expect(await row(/^docs, folder/)).toHaveFocus());
  noBlock();
  expect(back()).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Upload" })).toBeInTheDocument();
});

test("after the files are back, opening another file doesn't say it again", async () => {
  const { state } = serve(UNREACHABLE);
  renderApp("/projects/p1", alice);
  await block();
  state.down = undefined;
  await userEvent.click(retry());
  const plan = await row(/^plan\.md, file/);
  expect(back()).toHaveLength(1);
  await userEvent.click(plan);
  await editor();
  expect(back()).toHaveLength(0);
});

test("a block followed by a server failure doesn't say the files are back", async () => {
  const { state } = serve(UNREACHABLE);
  renderApp("/projects/p1", alice);
  await block();
  state.down = { status: 500, code: "internal", message: "Broken." };
  await userEvent.click(retry());
  expect(await screen.findByText("Couldn't open it: Broken.")).toBeInTheDocument();
  expect(back()).toHaveLength(0);
});

test("a path the server answers as missing says the files are back", async () => {
  const { state } = serve(UNREACHABLE);
  renderApp("/projects/p1", alice);
  await block();
  state.down = { status: 404, code: "path_not_found", message: "Nothing here." };
  await userEvent.click(retry());
  await waitFor(() => expect(back()).toHaveLength(1));
});

test("a path read before the block doesn't say the files are back", async () => {
  const { state, api } = serve();
  const { router, queryClient } = renderApp("/projects/p1/docs", alice);
  await row(/^a\.txt, file/);
  await act(async () => router.history.push("/projects/p1"));
  await row(/^plan\.md, file/);
  state.down = UNREACHABLE;
  await act(() =>
    queryClient.refetchQueries({ predicate: (q) => !q.queryKey.includes("docs"), type: "active" }),
  );
  await block();
  // No further answer comes: what was read earlier is all there is to show.
  const silent = () => new Promise<Response>(() => {});
  api.on("GET /api/projects/p1/files?as=list", silent);
  api.on("GET /api/projects/p1/files/docs?as=list", silent);
  api.on("GET /api/projects/p1/files/docs?as=file", silent);
  await act(async () => router.history.back());
  await row(/^a\.txt, file/);
  expect(back()).toHaveLength(0);
});

test("a Retry on an empty project moves focus to its heading", async () => {
  const { state } = serve(UNREACHABLE, []);
  renderApp("/projects/p1", alice);
  await block();
  state.down = undefined;
  await userEvent.click(retry());
  await waitFor(() => expect(screen.getByRole("heading", { name: "No files yet" })).toHaveFocus());
});

test("the page checks again each minute while it is visible, and at once when it is again", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { state, reads } = serve(UNREACHABLE);
  renderApp("/projects/p1", alice);
  await block();
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  const show = (to: DocumentVisibilityState) =>
    act(async () => {
      visibility = to;
      document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
    });

  let before = reads();
  await act(() => vi.advanceTimersByTimeAsync(61_000));
  expect(reads()).toBe(before + 1);
  expect(retry()).toBeInTheDocument();

  await show("hidden");
  before = reads();
  await act(() => vi.advanceTimersByTimeAsync(180_000));
  expect(reads()).toBe(before);

  state.down = undefined;
  await show("visible");
  await waitFor(() => expect(reads()).toBe(before + 1));
  expect(await row(/^docs, folder/)).toBeInTheDocument();
  noBlock();
  expect(back()).toHaveLength(1);
  // Nothing held the focus, so nothing takes it.
  expect(document.body).toHaveFocus();

  before = reads();
  await act(() => vi.advanceTimersByTimeAsync(180_000));
  expect(reads()).toBe(before);
});

test("files dropped on the block are not taken", async () => {
  installFakeXhr();
  serve(UNREACHABLE);
  renderApp("/projects/p1", alice);
  const heading = await block();
  const dataTransfer = { types: ["Files"], files: [file("a.txt")], dropEffect: "copy" };
  // Prevented, so the browser doesn't open the file in the page's place.
  expect(fireEvent.dragOver(heading, { dataTransfer })).toBe(false);
  expect(fireEvent.drop(heading, { dataTransfer })).toBe(false);
  expect(FakeXhr.all).toHaveLength(0);
});

test.each([
  ["the listing", async () => row(/^plan\.md, file/)],
  [
    "the tree",
    async () =>
      within(await screen.findByRole("tree")).findByRole("treeitem", { name: /plan\.md/ }),
  ],
])("focus in %s goes to the block's heading", async (_where, target) => {
  const { state } = serve();
  renderApp("/projects/p1", alice);
  const el = await target();
  act(() => el.focus());
  state.down = UNREACHABLE;
  someoneChanged();
  expect(await block()).toHaveFocus();
});

test("focus in the header stays there when the block comes and when it goes", async () => {
  const { state } = serve();
  renderApp("/projects/p1", alice);
  await row(/^plan\.md, file/);
  const menu = screen.getByRole("button", { name: "Actions for Brownie" });
  act(() => menu.focus());
  state.down = BLOCKED;
  someoneChanged();
  await block();
  expect(menu).toHaveFocus();
  state.down = undefined;
  someoneChanged();
  await row(/^plan\.md, file/);
  expect(menu).toHaveFocus();
});

const openMenu = async (name: string) =>
  userEvent.click(await screen.findByRole("button", { name: `Actions for ${name}` }));

test.each([
  [UNREACHABLE, REFUSED],
  [BLOCKED, REPAIR],
])(
  "a refused delete says what failed and why in a toast, then the block shows ($code)",
  async (down, why) => {
    const { state } = serve();
    renderApp("/projects/p1", alice);
    await openMenu("plan.md");
    state.down = down;
    await userEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    expect(await screen.findByText(`Couldn't delete plan.md. ${why}`)).toBeInTheDocument();
    expect(await block()).toBeInTheDocument();
  },
);

test("a refused Undo of a delete says what couldn't be restored, then the block shows", async () => {
  const { state } = serve();
  renderApp("/projects/p1", alice);
  await openMenu("plan.md");
  await userEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
  const undo = await screen.findByRole("button", { name: "Undo" });
  state.down = UNREACHABLE;
  await userEvent.click(undo);
  expect(await screen.findByText(`Couldn't restore plan.md. ${REFUSED}`)).toBeInTheDocument();
  expect(await block()).toBeInTheDocument();
});

test("a refused new folder says so under its name, which stays with the block", async () => {
  const { state } = serve();
  renderApp("/projects/p1", alice);
  await row(/^plan\.md, file/);
  await userEvent.click(screen.getByRole("button", { name: "New folder" }));
  await userEvent.type(await screen.findByRole("textbox", { name: "Folder name" }), "specs");
  state.down = BLOCKED;
  await userEvent.keyboard("{Enter}");
  await block();
  expect(await line(`Couldn't create the folder. ${REPAIR}`)).toBeInTheDocument();
  const input = screen.getByRole("textbox", { name: "Folder name" });
  expect(input).toHaveValue("specs");
  expect(input).toHaveFocus();
  state.down = undefined;
  await userEvent.keyboard("{Enter}");
  await waitFor(() => expect(screen.queryByRole("textbox", { name: "Folder name" })).toBeNull());
  expect(await row(/^plan\.md, file/)).toBeInTheDocument();
  noBlock();
});

const folderName = () => screen.queryByRole("textbox", { name: "Folder name" });
const newFolder = async () => {
  await userEvent.click(await screen.findByRole("button", { name: "New folder" }));
  return screen.findByRole("textbox", { name: "Folder name" });
};

test("pressing New folder while its row is open keeps the typed name", async () => {
  serve();
  renderApp("/projects/p1", alice);
  await userEvent.type(await newFolder(), "specs");
  await userEvent.click(screen.getByRole("button", { name: "New folder" }));
  expect(folderName()).toHaveValue("specs");
  expect(folderName()).toHaveFocus();
});

test("the new folder's row takes no focus from elsewhere when the block comes or goes", async () => {
  const { state, api } = serve();
  api.on("POST /api/projects/p1/folders", () =>
    answer({ status: 400, code: "name_refused", message: "Refused." }),
  );
  renderApp("/projects/p1", alice);
  await userEvent.type(await newFolder(), "specs{Enter}");
  await screen.findByRole("alert");
  const menu = screen.getByRole("button", { name: "Actions for Brownie" });
  act(() => menu.focus());
  state.down = UNREACHABLE;
  someoneChanged();
  await block();
  expect(folderName()).toHaveValue("specs");
  expect(menu).toHaveFocus();
  state.down = undefined;
  someoneChanged();
  await row(/^plan\.md, file/);
  expect(folderName()).toHaveValue("specs");
  expect(menu).toHaveFocus();
});

const uploadAll = async (...names: string[]) => {
  await screen.findByRole("button", { name: "Upload" });
  await userEvent.upload(
    screen.getByLabelText("Upload files"),
    names.map((n) => file(n)),
  );
};
const refuse = (xhr: FakeXhr | undefined, d: Down) =>
  act(() => xhr?.respond(d.status, { error: { code: d.code, message: d.message } }));

test("one refused upload is named, and stays with the block until dismissed", async () => {
  installFakeXhr();
  const { state } = serve();
  renderApp("/projects/p1", alice);
  await uploadAll("notes.txt");
  state.down = UNREACHABLE;
  refuse(FakeXhr.all[0], UNREACHABLE);
  await block();
  expect(await line(`Couldn't upload notes.txt. ${REFUSED}`)).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(screen.queryByRole("list", { name: "Uploads" })).toBeNull();
});

test("files dropped together and refused share one row; one with a taken name keeps its own", async () => {
  installFakeXhr();
  serve();
  renderApp("/projects/p1", alice);
  await uploadAll("a.txt", "b.txt", "c.txt", "plan.md");
  // Refused, but reachable again by the time the page looks: the rows stay in the listing.
  for (const xhr of FakeXhr.all.slice(0, 3)) refuse(xhr, UNREACHABLE);
  refuse(FakeXhr.all[3], { status: 409, code: "exists", message: "plan.md exists." });
  const uploads = await screen.findByRole("list", { name: "Uploads" });
  const [taken, shared, ...more] = within(uploads)
    .getAllByRole("listitem")
    .sort(
      (a, b) => Number(/^Couldn't/.test(a.textContent)) - Number(/^Couldn't/.test(b.textContent)),
    );
  expect(more).toEqual([]);
  expect(taken).toHaveTextContent("plan.md exists");
  expect(
    within(shared as HTMLElement)
      .getAllByRole("button")
      .map((b) => b.textContent),
  ).toEqual(["Dismiss"]);
  expect(await line(`Couldn't upload 3 files. ${REFUSED}`)).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(within(uploads).getAllByRole("listitem")).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Keep both" })).toBeInTheDocument();
});

const editor = () =>
  waitFor(() => {
    const el = screen.getByRole("textbox", { name: "plan.md" });
    expect(EditorView.findFromDOM(el)).not.toBeNull();
    return el;
  });
const text = () =>
  EditorView.findFromDOM(screen.getByRole("textbox", { name: "plan.md" }))?.state.doc.toString();

/** The open file with edits, then its files go. */
async function draftThen(down: Down) {
  const served = serve();
  renderApp("/projects/p1/plan.md", alice);
  await userEvent.type(await editor(), "draft");
  const typed = text();
  expect(typed).toContain("draft");
  served.state.down = down;
  // The page looks by itself when its tab is shown again.
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
  });
  return { ...served, typed };
}

test.each([
  [UNREACHABLE, KEEPS_TRYING, REFUSED],
  [BLOCKED, REPAIR, REPAIR],
])(
  "a draft stays under a notice, and a refused save keeps it ($code)",
  async (down, notice, why) => {
    const { typed } = await draftThen(down);
    // Before any save.
    const said = await line(notice);
    const name = screen.getByRole("heading", { level: 2, name: "plan.md" });
    expect(said.compareDocumentPosition(name) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    noBlock();
    expect(await within(screen.getByRole("tree")).findByText("Couldn't load")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Upload" })).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    const bar = screen.getByRole("region", { name: "Save" });
    await waitFor(() =>
      expect(within(bar).getByRole("alert")).toHaveTextContent(`Couldn't save. ${why}`),
    );
    expect(text()).toBe(typed);
    noBlock();
  },
);

/** The page looks at its files again, as when its tab is shown again. */
const look = () =>
  act(async () => {
    document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
  });
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const saveBar = () => screen.getByRole("region", { name: "Save" });
const undoButton = () => within(saveBar()).getByRole("button", { name: "Undo" });

/** Presses a button, and the pointer moves off the save bar. */
const clickAway = async (name: string) => {
  await userEvent.click(await screen.findByRole("button", { name }));
  fireEvent.pointerLeave(saveBar());
};

/** A draft discarded while the files can't be shown: its line is in the save bar. */
async function discardedWhile(down: Down) {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const served = await draftThen(down);
  await line(KEEPS_TRYING);
  await clickAway("Discard");
  expect(saveBar()).toHaveTextContent("Discarded · Undo");
  noBlock();
  return served;
}

test("after Discard the block waits for the line to leave, then takes the editor's focus", async () => {
  await discardedWhile(UNREACHABLE);
  expect(screen.getByRole("textbox", { name: "plan.md" })).toHaveFocus();
  await wait(2_000);
  noBlock();
  expect(undoButton()).toBeInTheDocument();
  await wait(3_000);
  expect(await block()).toHaveFocus();
  expect(screen.queryByRole("textbox", { name: "plan.md" })).toBeNull();
});

test.each([
  [
    "the pointer is over it",
    () => fireEvent.pointerEnter(saveBar()),
    () => fireEvent.pointerLeave(saveBar()),
  ],
  // The window loses focus: Undo hears a blur and stays the page's focused element.
  ["Undo has focus", () => act(() => undoButton().focus()), () => fireEvent.blur(undoButton())],
])("the page stays while the Discarded line does: %s", async (_why, hold, release) => {
  await discardedWhile(UNREACHABLE);
  hold();
  await wait(30_000);
  noBlock();
  expect(undoButton()).toBeInTheDocument();
  release();
  await wait(5_000);
  expect(await block()).toHaveFocus();
});

test("Undo of a Discard brings the draft back, and the block stays away", async () => {
  const { typed } = await discardedWhile(UNREACHABLE);
  expect(text()).not.toBe(typed);
  await userEvent.click(undoButton());
  expect(text()).toBe(typed);
  await wait(10_000);
  noBlock();
  expect(text()).toBe(typed);
  expect(saveBar()).toHaveTextContent("Unsaved changes");
});

test("files that come back while the Discarded line is there: no block, and nothing said", async () => {
  const { state } = await discardedWhile(UNREACHABLE);
  state.down = undefined;
  await look();
  await waitFor(() => expect(screen.queryByText(KEEPS_TRYING)).toBeNull());
  await wait(10_000);
  noBlock();
  expect(screen.getByRole("textbox", { name: "plan.md" })).toBeInTheDocument();
  expect(back()).toHaveLength(0);
});

test("files that go after the Discarded line has left: the block takes over at once", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { state } = serve();
  renderApp("/projects/p1/plan.md", alice);
  await userEvent.type(await editor(), "draft");
  await clickAway("Discard");
  await wait(5_000);
  expect(screen.queryByRole("region", { name: "Save" })).toBeNull();
  state.down = UNREACHABLE;
  await look();
  expect(await block()).toBeInTheDocument();
});

test("a second file's discarded draft keeps its Undo after the first one's line has left", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { state, api } = serve();
  api.on("GET /api/projects/p1/files/other.md?as=file", () =>
    state.down ? answer(state.down) : json(textFile("other.md", "two", "h9")),
  );
  const { router } = renderApp("/projects/p1/other.md", alice);
  const open = async (name: string) => {
    await act(async () => router.history.push(`/projects/p1/${name}`));
    await waitFor(() => {
      const el = screen.getByRole("textbox", { name });
      expect(EditorView.findFromDOM(el)).not.toBeNull();
    });
    return screen.getByRole("textbox", { name });
  };
  await open("other.md");
  await userEvent.type(await open("plan.md"), "draft");
  await clickAway("Discard");
  await wait(5_000);
  expect(screen.queryByRole("region", { name: "Save" })).toBeNull();
  await userEvent.type(await open("other.md"), "draft");
  state.down = UNREACHABLE;
  await look();
  await line(KEEPS_TRYING);
  await clickAway("Discard");
  expect(saveBar()).toHaveTextContent("Discarded · Undo");
  noBlock();
  expect(undoButton()).toBeInTheDocument();
});

test.each(["generated", "credential"] as const)(
  "a file that turns %s under the Discarded line doesn't hold back a later block",
  async (readOnly) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { state, api } = serve();
    renderApp("/projects/p1/plan.md", alice);
    await userEvent.type(await editor(), "draft");
    api.on("GET /api/projects/p1/files/plan.md?as=file", () =>
      state.down ? answer(state.down) : json({ ...textFile("plan.md", "one", "h1"), readOnly }),
    );
    await clickAway("Discard");
    await look();
    await waitFor(() => expect(screen.queryByRole("region", { name: "Save" })).toBeNull());
    state.down = UNREACHABLE;
    await look();
    expect(await block()).toBeInTheDocument();
  },
);

test("a Reload's Undo keeps the page too, until its line leaves", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { state, api } = serve();
  renderApp("/projects/p1/plan.md", alice);
  await userEvent.type(await editor(), "draft");
  api.on("GET /api/projects/p1/files/plan.md?as=file", () =>
    state.down ? answer(state.down) : json(textFile("plan.md", "two", "h2")),
  );
  await look();
  await clickAway("Reload");
  await waitFor(() => expect(saveBar()).toHaveTextContent("Reloaded from disk · Undo"));
  state.down = UNREACHABLE;
  await look();
  await line(KEEPS_TRYING);
  noBlock();
  await wait(5_000);
  expect(await block()).toBeInTheDocument();
});

test("once the files are back, the draft saves, and the notice and the tree's failure go", async () => {
  const { state } = await draftThen(UNREACHABLE);
  await line(KEEPS_TRYING);
  state.down = undefined;
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(screen.queryByText(KEEPS_TRYING)).toBeNull());
  expect(await screen.findByText("Saved.")).toBeInTheDocument();
  const tree = screen.getByRole("tree");
  expect(await within(tree).findByRole("treeitem", { name: /plan\.md/ })).toBeInTheDocument();
  expect(within(tree).queryByText("Couldn't load")).toBeNull();
  noBlock();
});

test.each([UNREACHABLE, BLOCKED])(
  "once the files are back, the bar no longer says the save was refused, and the draft is kept ($code)",
  async (down) => {
    const { state, typed } = await draftThen(down);
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(within(saveBar()).getByRole("alert")).toHaveTextContent(/^Couldn't save\./),
    );
    state.down = undefined;
    await look();
    await waitFor(() => expect(within(saveBar()).getByRole("alert")).toBeEmptyDOMElement());
    expect(saveBar()).toHaveTextContent("Unsaved changes");
    expect(text()).toBe(typed);
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText("Saved.")).toBeInTheDocument();
  },
);

test("a save that failed for another reason stays said when the files come back", async () => {
  const { state, api } = await draftThen(UNREACHABLE);
  await line(KEEPS_TRYING);
  api.on(`PUT /api/projects/p1/files/plan.md?ifMatch=h1`, () =>
    json({ error: { code: "internal", message: "Something broke." } }, 500),
  );
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  expect(await within(saveBar()).findByText("Something broke.")).toBeInTheDocument();
  state.down = undefined;
  await look();
  await waitFor(() => expect(screen.queryByText(KEEPS_TRYING)).toBeNull());
  expect(within(saveBar()).getByText("Something broke.")).toBeInTheDocument();
});

test("a folder that can't be listed makes the page look again, so the block shows", async () => {
  const { state } = serve();
  renderApp("/projects/p1/plan.md", alice);
  const tree = await screen.findByRole("tree");
  const docs = await within(tree).findByRole("treeitem", { name: "docs" });
  await editor();
  act(() => docs.focus());
  state.down = UNREACHABLE;
  await userEvent.keyboard("{ArrowRight}");
  expect(await block()).toHaveFocus();
});

test("a tree Retry that works beside a draft takes the notice away", async () => {
  const { state } = await draftThen(UNREACHABLE);
  await line(KEEPS_TRYING);
  const tree = screen.getByRole("tree");
  await within(tree).findByText("Couldn't load");
  state.down = undefined;
  await userEvent.click(within(tree).getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(screen.queryByText(KEEPS_TRYING)).toBeNull());
});
