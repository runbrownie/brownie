import type { FileEntry, Project } from "@brownie/shared";
import { EditorView } from "@codemirror/view";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeEach, expect, onTestFinished, test, vi } from "vitest";
import type { WsOptions } from "@/lib/ws";
import { toastTimersDone } from "@/test/clear-toasts";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { installFakeXhr, lastXhr } from "@/test/fake-xhr";
import { entry, folderFile, listing, textFile } from "@/test/files-fixtures";
import { json, mockApi } from "@/test/mock-api";
import { stubPageWidth } from "@/test/page-width";
import { alice, renderApp } from "@/test/render-app";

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
const DESCRIPTION = "The product: web app, server and docs.";

beforeEach(() => {
  stubPageWidth(1440);
  fakeMatchMedia.install(false);
  Element.prototype.scrollIntoView = vi.fn();
  localStorage.clear();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const agent = (n: number) => ({ ref: `a${n}`, sessions: 0, spawned: 0, host: false });

const project = (over: Partial<Project> = {}): Project => ({
  id: "p1",
  name: "Brownie",
  folder: "brownie",
  description: DESCRIPTION,
  agents: [1, 2, 3, 4, 5, 6].map(agent),
  hostAccess: false,
  blocked: false,
  createdBy: null,
  createdAt: "2026-12-10T10:00:00.000Z",
  archived: null,
  deletion: null,
  ...over,
});

const notFound = () =>
  json({ error: { code: "project_not_found", message: "Project not found." } }, 404);

/** The project `p1` with its folder. `state` can change under the page, as another person's changes do. */
function serve(over: Partial<Project> = {}, entries: FileEntry[] = [entry("plan.md", "file")]) {
  const state = { project: project(over) as Project | undefined, entries };
  const read = (answer: () => Response) => () => (state.project ? answer() : notFound());
  const api = mockApi({
    "GET /api/projects": () => json({ projects: [], archived: [], everyone: { blocked: false } }),
    "GET /api/projects/p1": () => (state.project ? json(state.project) : notFound()),
    [`GET ${FILES}?as=list`]: read(() => json(listing("", state.entries))),
    [`GET ${FILES}?as=file`]: read(() => json(folderFile(""))),
    [`GET ${FILES}/plan.md?as=file`]: read(() => json(textFile("plan.md", "# Plan", "h1"))),
    "GET /api/projects/everyone/files?as=list": () => json(listing("", state.entries)),
    "GET /api/projects/everyone/files?as=file": () => json(folderFile("")),
  });
  return { state, api };
}

const title = (name: string) => screen.findByRole("heading", { level: 1, name });
const openMenu = async (name: string) =>
  userEvent.click(await screen.findByRole("button", { name: `Actions for ${name}` }));
const menuItems = () => screen.getAllByRole("menuitem").map((el) => el.textContent);
/** A line whose text is split by inline code: matched on the whole paragraph. */
const line = (text: string) =>
  screen.findByText((_, el) => el?.tagName === "P" && el.textContent === text);

function clipboard() {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  return writeText;
}

test("a project's page is headed by its name, over a lead row and its files", async () => {
  serve();
  renderApp("/projects/p1", alice);
  expect(await title("Brownie")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "← Projects" })).toHaveAttribute("href", "/projects");
  expect(screen.getByText(DESCRIPTION)).toHaveAttribute("title", DESCRIPTION);
  for (const name of [
    "Upload",
    "New folder",
    "Refresh",
    "Project details",
    "6 agents",
    "Actions for Brownie",
  ]) {
    expect(await screen.findByRole("button", { name })).toBeInTheDocument();
  }
  expect((await screen.findAllByText("plan.md")).length).toBeGreaterThan(0);
  await openMenu("Brownie");
  expect(menuItems()).toEqual([
    "Edit details…",
    "Copy folder path",
    "Deleted files…",
    "Archive project",
  ]);
});

test.each([
  [
    "/projects/p1",
    "Brownie",
    "shared/brownie",
    ["Edit details…", "Copy folder path", "Deleted files…", "Archive project"],
  ],
  ["/projects/everyone", "Everyone", "shared/everyone", ["Copy folder path", "Deleted files…"]],
])("%s: Copy folder path copies the folder's path", async (path, name, folder, items) => {
  serve();
  renderApp(path, alice);
  await openMenu(name);
  expect(menuItems()).toEqual(items);
  const writeText = clipboard();
  await userEvent.click(screen.getByRole("menuitem", { name: "Copy folder path" }));
  expect(writeText).toHaveBeenCalledWith(folder);
  expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
});

test.each([
  [
    "/projects/p1",
    "Brownie",
    35,
    [
      "Upload",
      "New folder",
      "Edit details…",
      "Copy folder path",
      "Deleted files…",
      "Archive project",
    ],
    false,
  ],
  [
    "/projects/p1",
    "Brownie",
    37,
    ["Edit details…", "Copy folder path", "Deleted files…", "Archive project"],
    true,
  ],
  [
    "/projects/everyone",
    "Everyone",
    35,
    ["Upload", "New folder", "Copy folder path", "Deleted files…"],
    false,
  ],
  ["/projects/everyone", "Everyone", 37, ["Copy folder path", "Deleted files…"], true],
])("%s (%s) in a header of %irem: the menu holds %j", async (path, name, rem, items, buttons) => {
  stubPageWidth(rem * 16);
  serve();
  renderApp(path, alice);
  await title(name);
  await screen.findByRole("button", { name: `Actions for ${name}` });
  for (const button of ["Upload", "New folder"]) {
    expect(screen.queryByRole("button", { name: button }) !== null).toBe(buttons);
  }
  expect(screen.getByRole("button", { name: "Refresh" })).toBeInTheDocument();
  await openMenu(name);
  expect(menuItems()).toEqual(items);
});

/** A 390px phone with 200% text: the header's content width. */
const TINY_HEADER = 10.2 * 16;

test.each([
  [
    "/projects/p1",
    "Brownie",
    [
      "Refresh",
      "Upload",
      "New folder",
      "Project details",
      "Edit details…",
      "Copy folder path",
      "Deleted files…",
      "Archive project",
    ],
  ],
  [
    "/projects/everyone",
    "Everyone",
    ["Refresh", "Upload", "New folder", "Copy folder path", "Deleted files…"],
  ],
])("%s in a header under 12rem has Refresh first in its menu", async (path, name, items) => {
  stubPageWidth(TINY_HEADER);
  serve();
  renderApp(path, alice);
  await title(name);
  await screen.findByRole("button", { name: `Actions for ${name}` });
  expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();
  await openMenu(name);
  expect(menuItems()).toEqual(items);
});

test.each([
  [15, false],
  [17, true],
])("in a header of %irem, Project details has its own button: %s", async (rem, own) => {
  stubPageWidth(rem * 16);
  serve();
  renderApp("/projects/p1", alice);
  await openMenu("Brownie");
  expect(menuItems().includes("Project details")).toBe(!own);
  await userEvent.keyboard("{Escape}");
  expect(screen.queryByRole("button", { name: "Project details" }) !== null).toBe(own);
});

const detailsHeading = () => screen.queryByRole("heading", { name: "Project details" });
test("in a header under 16rem, the menu opens and closes the details panel, and ⋯ gets the focus back", async () => {
  stubPageWidth(TINY_HEADER);
  serve();
  renderApp("/projects/p1", alice);
  const pick = async () => {
    await openMenu("Brownie");
    await userEvent.click(screen.getByRole("menuitem", { name: "Project details" }));
  };
  await pick();
  await waitFor(() => expect(detailsHeading()).toHaveFocus());
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(detailsHeading()).toBeNull());
  const menu = () => screen.getByRole("button", { name: "Actions for Brownie" });
  await waitFor(() => expect(menu()).toHaveFocus());
  await pick();
  await waitFor(() => expect(detailsHeading()).toHaveFocus());
  await pick();
  await waitFor(() => expect(detailsHeading()).toBeNull());
  await waitFor(() => expect(menu()).toHaveFocus());
});

test("in a header under 16rem, ] still toggles the details panel, and ⋯ gets the focus", async () => {
  stubPageWidth(TINY_HEADER);
  serve();
  renderApp("/projects/p1", alice);
  await screen.findByRole("button", { name: "Actions for Brownie" });
  await userEvent.keyboard("]");
  await waitFor(() => expect(detailsHeading()).toHaveFocus());
  await userEvent.keyboard("]");
  await waitFor(() => expect(detailsHeading()).toBeNull());
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Actions for Brownie" })).toHaveFocus(),
  );
});

/** A page whose width can change under it. */
function resizablePage(start: number) {
  let px = start;
  const observed = new Map<Element, () => void>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private cb: ResizeObserverCallback) {}
      observe(target: Element) {
        const tell = () =>
          this.cb([{ target, contentRect: { width: px } } as ResizeObserverEntry], this as never);
        observed.set(target, tell);
        tell();
      }
      unobserve() {}
      disconnect() {}
    },
  );
  return (next: number) => {
    px = next;
    act(() => {
      for (const [el, tell] of observed) if (el.isConnected) tell();
    });
  };
}

/** From now on the file listing stays on its way until `answer` is called. */
function holdListing(api: ReturnType<typeof serve>["api"]) {
  const held = { answer: () => {}, asked: 0 };
  api.on(`GET ${FILES}?as=list`, () => {
    held.asked++;
    return new Promise<Response>((resolve) => {
      held.answer = () => resolve(json(listing("", [entry("plan.md", "file")])));
    });
  });
  return held;
}

const refreshItem = (name: string) => screen.getByRole("menuitem", { name });

test("the menu's Refresh reads the files again, and says so until they answer", async () => {
  stubPageWidth(TINY_HEADER);
  const { api } = serve();
  renderApp("/projects/p1", alice);
  await screen.findAllByText("plan.md");
  const held = holdListing(api);
  await openMenu("Brownie");
  await userEvent.click(refreshItem("Refresh"));
  await waitFor(() => expect(held.asked).toBe(1));
  await openMenu("Brownie");
  expect(refreshItem("Refreshing…")).toHaveAttribute("aria-disabled", "true");
  await act(async () => held.answer());
  await waitFor(() => expect(refreshItem("Refresh")).not.toHaveAttribute("aria-disabled"));
});

test("a refresh on its way is still shown when the header narrows, and when it widens again", async () => {
  const resize = resizablePage(40 * 16);
  const { api } = serve();
  renderApp("/projects/p1", alice);
  await screen.findAllByText("plan.md");
  const held = holdListing(api);
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(held.asked).toBe(1));
  resize(TINY_HEADER);
  await openMenu("Brownie");
  expect(refreshItem("Refreshing…")).toHaveAttribute("aria-disabled", "true");
  await userEvent.keyboard("{Escape}");
  resize(40 * 16);
  expect(screen.getByRole("button", { name: "Refreshing…" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  await act(async () => held.answer());
  expect(await screen.findByRole("button", { name: "Refresh" })).toBeInTheDocument();
});

test("in a narrow header, the menu's New folder opens the name row with the focus in it", async () => {
  stubPageWidth(35 * 16);
  serve();
  renderApp("/projects/p1", alice);
  await openMenu("Brownie");
  await userEvent.click(screen.getByRole("menuitem", { name: "New folder" }));
  await waitFor(() => expect(screen.getByRole("textbox", { name: "Folder name" })).toHaveFocus());
});

test("in a narrow header, the menu's Upload opens the file picker", async () => {
  stubPageWidth(35 * 16);
  serve();
  renderApp("/projects/p1", alice);
  await openMenu("Brownie");
  const picker = screen.getByLabelText("Upload files");
  const picked = vi.fn();
  picker.addEventListener("click", picked);
  await userEvent.click(screen.getByRole("menuitem", { name: "Upload" }));
  expect(picked).toHaveBeenCalled();
});

test.each([
  [false, "Drop files here"],
  [true, "Upload files"],
])("an empty project says how to add files (touch: %s)", async (coarse, how) => {
  fakeMatchMedia.install(false, { coarse });
  serve({}, []);
  renderApp("/projects/p1", alice);
  expect(await screen.findByRole("heading", { name: "No files yet" })).toBeInTheDocument();
  expect(
    await line(
      `${how}, or ask an agent in this project to add them. Agents find this folder at shared/brownie.`,
    ),
  ).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Upload files" })).toBeInTheDocument();
});

test("an unknown id says the project isn't found, with the way back", async () => {
  const { state } = serve();
  state.project = undefined;
  renderApp("/projects/p1", alice);
  expect(await screen.findByRole("heading", { name: "Project not found." })).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Back to projects" })).toHaveAttribute(
    "href",
    "/projects",
  );
  expect(screen.queryByText(/renamed or deleted/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Upload" })).toBeNull();
});

test("a project deleted while its page is open says so, and offers no changes", async () => {
  const { state } = serve();
  renderApp("/projects/p1", alice);
  await title("Brownie");
  await screen.findByRole("button", { name: "Upload" });
  state.project = undefined;
  act(() => ws.onMessage?.({ type: "projects_changed", ids: ["p1"] }));
  expect(
    await screen.findByRole("heading", { name: "This project was deleted." }),
  ).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Back to projects" })).toBeInTheDocument();
  for (const name of ["Upload", "New folder", "Actions for Brownie"]) {
    expect(screen.queryByRole("button", { name })).toBeNull();
  }
  expect(screen.queryByRole("link", { name: "← Projects" })).toBeNull();
});

test("a project that fails to load says so, and Retry loads it", async () => {
  const { api } = serve();
  api.on("GET /api/projects/p1", () => json({ error: { code: "internal", message: "no" } }, 500));
  renderApp("/projects/p1", alice);
  expect(await screen.findByText("Couldn't load this project")).toBeInTheDocument();
  expect(screen.queryByText("Project not found.")).toBeNull();
  expect(screen.queryByText("No files yet")).toBeNull();
  api.on("GET /api/projects/p1", () => json(project()));
  await userEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await title("Brownie")).toBeInTheDocument();
});

test("a rename by someone else keeps the open file's draft and the running upload", async () => {
  installFakeXhr();
  vi.spyOn(window, "confirm").mockReturnValue(true);
  const { state } = serve();
  renderApp("/projects/p1", alice);
  await screen.findByRole("button", { name: "Upload" });
  await screen.findAllByText("plan.md");
  await userEvent.upload(
    screen.getByLabelText("Upload files"),
    new File(["x"], "report.pdf", { type: "application/pdf" }),
  );
  const xhr = lastXhr();
  const tree = await screen.findByRole("tree");
  await userEvent.click(within(tree).getByRole("treeitem", { name: /plan\.md/ }));
  const editor = await waitFor(() => {
    const el = screen.getByRole("textbox", { name: "plan.md" });
    expect(EditorView.findFromDOM(el)).not.toBeNull();
    return el;
  });
  await userEvent.type(editor, "draft");
  const text = () =>
    EditorView.findFromDOM(screen.getByRole("textbox", { name: "plan.md" }))?.state.doc.toString();
  const typed = text();
  expect(typed).toContain("draft");

  state.project = project({ name: "Website" });
  act(() => ws.onMessage?.({ type: "projects_changed", ids: ["p1"] }));

  expect(await title("Website")).toBeInTheDocument();
  const crumbs = screen.getByRole("navigation", { name: "Path" });
  expect(within(crumbs).getByRole("link", { name: "Website" })).toBeInTheDocument();
  await waitFor(() => expect(document.title).toBe("plan.md · Website · Brownie"));
  expect(text()).toBe(typed);
  expect(screen.getByRole("button", { name: "Save changes" })).toBeInTheDocument();
  expect(xhr.aborted).toBe(false);
  await userEvent.click(within(crumbs).getByRole("link", { name: "Website" }));
  expect(await screen.findByRole("progressbar", { name: "Uploading report.pdf" })).toBeVisible();
  state.entries = [...state.entries, entry("report.pdf", "file")];
  act(() => xhr.respond(201, { path: "report.pdf", size: 1, modifiedAt: project().createdAt }));
  expect(await screen.findByRole("link", { name: /^report\.pdf/ })).toBeInTheDocument();
});

test.each([
  [6, "6 agents"],
  [1, "1 agent"],
  [0, "No agents"],
])("%i agents read %s, and open the details panel", async (n, label) => {
  serve({ agents: Array.from({ length: n }, (_, i) => agent(i)) });
  renderApp("/projects/p1", alice);
  await userEvent.click(await screen.findByRole("button", { name: label }));
  expect(await screen.findByRole("heading", { name: "Project details" })).toBeInTheDocument();
});

/** The lead row's content width on a 390px phone. */
const PHONE_ROW = 390 - 2 * 16;

test.each([
  ["16px", true],
  ["32px", false],
])("on a 390px phone with %s text, the lead row's description shows: %s", async (size, shown) => {
  document.documentElement.style.fontSize = size;
  onTestFinished(() => {
    document.documentElement.style.fontSize = "";
  });
  stubPageWidth(PHONE_ROW);
  serve();
  renderApp("/projects/p1", alice);
  expect(await screen.findByRole("button", { name: "6 agents" })).toBeInTheDocument();
  expect(screen.queryByText(DESCRIPTION) !== null).toBe(shown);
});

test("on a 390px phone, a project without a description offers to add one", async () => {
  stubPageWidth(PHONE_ROW);
  serve({ description: "" });
  renderApp("/projects/p1", alice);
  expect(await screen.findByRole("button", { name: "Add a description" })).toBeInTheDocument();
});
