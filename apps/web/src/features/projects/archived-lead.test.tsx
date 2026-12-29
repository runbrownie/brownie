import type { FileEntry, Project } from "@brownie/shared";
import { EditorView } from "@codemirror/view";
import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeEach, expect, test, vi } from "vitest";
import { TOASTER_LABEL } from "@/components/ui/toaster";
import { resetArchive } from "@/features/projects/archive";
import { resetDeletes } from "@/features/projects/deletes";
import { resetDrafts } from "@/features/sheets/drafts";
import type { WsOptions } from "@/lib/ws";
import { clearToasts, toastTimersDone } from "@/test/clear-toasts";
import { mintLinks } from "@/test/fake-links";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { file, installFakeXhr, lastXhr } from "@/test/fake-xhr";
import { entry, folderFile, imageFile, listing, textFile } from "@/test/files-fixtures";
import { type Handler, json, mockApi } from "@/test/mock-api";
import { stubPageWidth } from "@/test/page-width";
import { refFor } from "@/test/refs";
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

const PAGE = 1440;
beforeEach(() => {
  stubPageWidth(PAGE);
  fakeMatchMedia.install(false);
  Element.prototype.scrollIntoView = vi.fn();
  localStorage.clear();
  resetDrafts();
});
afterEach(async () => {
  // A frame still asked for on the fake clock would never come, nor any after it.
  if (vi.isFakeTimers()) await act(() => vi.advanceTimersByTimeAsync(100));
  vi.useRealTimers();
  act(() => {
    resetArchive();
    resetDeletes();
  });
  await clearToasts();
  document.documentElement.style.fontSize = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const P1 = "/api/projects/p1";
const FILES = `${P1}/files`;
const NOTE = "This project is archived. Restore it to change its files.";
const DEC_20 = new Date(new Date().getFullYear(), 11, 20, 14, 2).toISOString();
const agents = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ ref: `a${i}`, sessions: 0, spawned: 0, host: false }));

const project = (over: Partial<Project> = {}): Project => ({
  id: "p1",
  name: "Brownie",
  folder: "brownie",
  description: "The product.",
  agents: agents(6),
  hostAccess: false,
  blocked: false,
  createdBy: null,
  createdAt: "2026-12-10T10:00:00.000Z",
  archived: null,
  deletion: null,
  ...over,
});
const ARCHIVED = { archived: { at: DEC_20, by: refFor("or") } };
const RUNNING = {
  ...ARCHIVED,
  deletion: { state: "running" as const, startedAt: DEC_20, by: null },
};
const STOPPED = { ...ARCHIVED, deletion: { state: "stopped" as const } };

const refusal = (status: number, code: string, message: string) =>
  json({ error: { code, message } }, status);
const PARTLY = "Brownie was partly deleted, so it can't be restored. Delete it again to finish.";
const DELETING = "Brownie is already being deleted.";
/** What refuses a project whose delete has started. */
const closed = (deletion: NonNullable<Project["deletion"]>) =>
  deletion.state === "running"
    ? refusal(409, "project_deleting", DELETING)
    : refusal(409, "project_partly_deleted", PARTLY);

/** The project `p1`, as a server that holds these rules has it. */
function serve(
  over: Partial<Project> = {},
  {
    entries = [entry("plan.txt", "file"), entry("logo.png", "file")],
    routes = {},
  }: { entries?: FileEntry[]; routes?: Record<string, Handler> } = {},
) {
  const state = { project: project(over) as Project | undefined, text: "the plan" };
  const read = (answer: () => Response) => () =>
    !state.project
      ? refusal(404, "project_not_found", "Project not found.")
      : state.project.deletion
        ? closed(state.project.deletion)
        : answer();
  const change = (answer: () => Response) => () =>
    state.project?.archived && !state.project.deletion
      ? refusal(409, "project_archived", NOTE)
      : read(answer)();
  const to = (archived: Project["archived"]) => () => {
    state.project = { ...(state.project as Project), archived };
    return json(state.project);
  };
  const api = mockApi({
    "GET /api/projects": () => json({ projects: [], archived: [], everyone: { blocked: false } }),
    [`GET ${P1}`]: () =>
      state.project ? json(state.project) : refusal(404, "project_not_found", "Project not found."),
    [`POST ${P1}/archive`]: to(ARCHIVED.archived),
    [`POST ${P1}/restore`]: to(null),
    [`GET ${FILES}?as=list`]: read(() => json(listing("", entries))),
    [`GET ${FILES}?as=file`]: read(() => json(folderFile(""))),
    [`GET ${FILES}/plan.txt?as=file`]: read(() => json(textFile("plan.txt", state.text, "h1"))),
    [`GET ${FILES}/logo.png?as=file`]: read(() => json(imageFile("logo.png"))),
    [`PUT ${FILES}/plan.txt?`]: change(() => json({ hash: "h2", size: 1, modifiedAt: DEC_20 })),
    [`DELETE ${FILES}/plan.txt`]: change(() => json({ undo: null })),
    [`POST ${P1}/folders`]: change(() => json({})),
    "POST /api/links": mintLinks(),
    "GET /api/agents?": () => json({ agents: [], more: false, running: { count: 0 } }),
    "GET /api/principals": () =>
      json({
        principals: [
          {
            id: "u-or",
            ref: refFor("or"),
            kind: "human",
            handle: "orlevi",
            name: "Or",
            state: "live",
            avatar: null,
          },
        ],
      }),
    ...routes,
  });
  /** Somebody else's change arrives. */
  const others = async (next: Partial<Project> | undefined) => {
    state.project = next && project(next);
    await act(async () => ws.onMessage?.({ type: "projects_changed", ids: ["p1"] }));
  };
  const fileCalls = () => api.calls.filter((c) => c.url.startsWith(FILES)).length;
  return { state, api, others, fileCalls };
}

const open = async (path = "") => {
  const app = renderApp(`/projects/p1${path}`, alice);
  await screen.findByRole("heading", { level: 1, name: "Brownie" });
  return app;
};
const button = (name: string) => screen.queryByRole("button", { name });
/** An element's text as it is read out: without the time that has passed. */
const spoken = (el: Element) => {
  const copy = el.cloneNode(true) as Element;
  for (const quiet of copy.querySelectorAll("[aria-hidden=true]")) quiet.remove();
  return copy.textContent;
};
const line = (text: string) =>
  screen.findByText((_, el) => el?.tagName === "P" && spoken(el) === text);
const noLine = (text: string) =>
  screen.queryByText((_, el) => el?.tagName === "P" && el.textContent === text);
const restore = () => screen.findByRole("button", { name: "Restore" });
const menuItems = async () => {
  await userEvent.click(await screen.findByRole("button", { name: "Actions for Brownie" }));
  return screen.getAllByRole("menuitem").map((el) => el.textContent);
};
const toast = (text: string) =>
  within(screen.getByRole("region", { name: new RegExp(TOASTER_LABEL) })).findByText(text);
const editor = (name = "plan.txt") =>
  waitFor(() => {
    const el = screen.getByRole("textbox", { name });
    expect(EditorView.findFromDOM(el)).not.toBeNull();
    return el;
  });
const isReadOnly = () =>
  waitFor(() =>
    expect(screen.getByRole("textbox", { name: "plan.txt" })).toHaveAttribute(
      "aria-readonly",
      "true",
    ),
  );
const text = () =>
  EditorView.findFromDOM(screen.getByRole("textbox", { name: "plan.txt" }))?.state.doc.toString();
/** The page with the file open and an unsaved "draft" in it. */
async function drafted(over: Parameters<typeof serve>[0] = {}) {
  const server = serve(over);
  await open("/plan.txt");
  await userEvent.type(await editor(), "draft");
  await screen.findByRole("button", { name: "Save changes" });
  expect(text()).toContain("draft");
  return server;
}

const LEFT_OVER = "The files stay, read-only.";
test.each([
  [6, `Archived 20 Dec, 14:02 by Or. Its 6 agents can't open the files now. ${LEFT_OVER}`],
  [1, `Archived 20 Dec, 14:02 by Or. Its agent can't open the files now. ${LEFT_OVER}`],
  [0, `Archived 20 Dec, 14:02 by Or. ${LEFT_OVER}`],
])(
  "an archived project with %i agents has a notice in place of its lead row",
  async (n, notice) => {
    serve({ ...ARCHIVED, agents: agents(n) });
    await open();
    expect(await line(notice)).toBeInTheDocument();
    expect(await restore()).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "← Projects" })).toHaveAttribute("href", "/projects");
    expect(screen.queryByText("The product.")).toBeNull();
    expect(button("6 agents")).toBeNull();
  },
);

test.each([
  ["nobody known", null, "Archived 20 Dec, 14:02."],
  [
    "somebody else's Chief of Staff",
    refFor("cos"),
    "Archived 20 Dec, 14:02 by Or's Chief of Staff.",
  ],
])("archived by %s", async (_, by, start) => {
  serve(
    { archived: { at: DEC_20, by }, agents: [] },
    {
      routes: {
        "GET /api/principals": () =>
          json({
            principals: [
              { ref: refFor("cos"), kind: "agent", private: { ownerLabel: "Or's Chief of Staff" } },
            ],
          }),
      },
    },
  );
  await open();
  expect(await line(`${start} ${LEFT_OVER}`)).toBeInTheDocument();
});

test("on a 390px phone with 200% text, the notice is whole and Restore is there", async () => {
  document.documentElement.style.fontSize = "32px";
  stubPageWidth(390 - 32);
  serve(ARCHIVED);
  await open();
  expect(
    await line(`Archived 20 Dec, 14:02 by Or. Its 6 agents can't open the files now. ${LEFT_OVER}`),
  ).toBeInTheDocument();
  expect(await restore()).toBeInTheDocument();
});

test("by keyboard, Projects comes first and then Restore", async () => {
  serve(ARCHIVED);
  await open();
  const button = await restore();
  screen.getByRole("link", { name: "← Projects" }).focus();
  await userEvent.tab();
  expect(button).toHaveFocus();
});

test("an archived project's text is read-only, with a note, a download and no delete", async () => {
  serve(ARCHIVED);
  await open("/plan.txt");
  await isReadOnly();
  expect(await line(NOTE)).toBeInTheDocument();
  expect(button("Download plan.txt")).toBeInTheDocument();
  for (const name of ["Delete plan.txt", "Save changes", "Upload", "New folder"])
    expect(button(name)).toBeNull();
});

test("an archived project's image has the note, and no delete", async () => {
  serve(ARCHIVED);
  await open("/logo.png");
  expect(await line(NOTE)).toBeInTheDocument();
  expect(button("Download logo.png")).toBeInTheDocument();
  expect(button("Delete logo.png")).toBeNull();
});

test("an archived project's folder offers no changes, and a dropped file isn't taken", async () => {
  const Xhr = installFakeXhr();
  serve(ARCHIVED);
  await open();
  const row = await screen.findByRole("link", { name: /^plan\.txt/ });
  for (const name of ["Upload", "New folder", "Actions for plan.txt"])
    expect(button(name)).toBeNull();
  const drop = createEvent.drop(row, {
    dataTransfer: { types: ["Files"], files: [file("a.txt")] },
  });
  fireEvent(row, drop);
  // The browser would open it instead of the page.
  expect(drop.defaultPrevented).toBe(true);
  expect(Xhr.all).toEqual([]);
});

test("an archived project without files says that it is archived, and has no buttons", async () => {
  serve(ARCHIVED, { entries: [] });
  await open();
  expect(await line(NOTE)).toBeInTheDocument();
  expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent(/^No files$/);
  expect(button("Upload files")).toBeNull();
});

test.each([
  ["a live", {}, ["Edit details…", "Copy folder path", "Deleted files…", "Archive project"]],
  ["an archived", ARCHIVED, ["Copy folder path", "Deleted files…", "Restore", "Delete project…"]],
  ["a half deleted", STOPPED, ["Copy folder path", "Delete project…"]],
])("%s project's menu", async (_, over, items) => {
  serve(over);
  await open();
  expect(await menuItems()).toEqual(items);
});

test("a project that is being deleted has no menu, but for what a header has no room for", async () => {
  serve(RUNNING);
  await open();
  await line("Deleting…");
  expect(button("Actions for Brownie")).toBeNull();
  cleanup();
  stubPageWidth(10 * 16);
  await open();
  expect(await menuItems()).toEqual(["Project details"]);
});

test("in a header with no room, an archived project's menu has Refresh first and Delete project… last", async () => {
  stubPageWidth(10 * 16);
  serve(ARCHIVED);
  await open();
  expect(await menuItems()).toEqual([
    "Refresh",
    "Project details",
    "Copy folder path",
    "Deleted files…",
    "Restore",
    "Delete project…",
  ]);
});

test.each([1, 6])("the panel of an archived project with %i agents is read-only", async (n) => {
  serve({ ...ARCHIVED, agents: agents(n), blocked: true });
  await open();
  await userEvent.click(await screen.findByRole("button", { name: "Project details" }));
  const panel = await screen.findByRole("complementary", { name: "Project details" });
  expect(within(panel).getByText("Will have access again when it's restored.")).toBeInTheDocument();
  expect(
    within(within(panel).getByRole("list", { name: "Agents" })).queryAllByRole("button"),
  ).toEqual([]);
  for (const name of ["Edit details", "Add agents"])
    expect(within(panel).queryByRole("button", { name })).toBeNull();
  expect(within(panel).queryByText(/may not have access/)).toBeNull();
});

test.each([
  ["archived without agents", { ...ARCHIVED, agents: [] }],
  ["half deleted", STOPPED],
])("the panel of a project that is %s promises no access", async (_, over) => {
  serve(over);
  await open();
  await userEvent.click(await screen.findByRole("button", { name: "Project details" }));
  const panel = await screen.findByRole("complementary", { name: "Project details" });
  expect(within(panel).queryByText(/Will have access again/)).toBeNull();
  expect(within(panel).queryByText(/can open the files/)).toBeNull();
});

/** Holds the answer of a route until it is let go. */
function holdAnswer(api: ReturnType<typeof serve>["api"], key: string, answer: () => Response) {
  let go = () => {};
  api.on(key, () => new Promise((resolve) => (go = () => resolve(answer()))));
  return () => act(async () => go());
}

test("Archive project waits for the server, then the page is the archived one", async () => {
  const { api, state } = serve();
  await open();
  const answer = holdAnswer(api, `POST ${P1}/archive`, () => {
    state.project = project(ARCHIVED);
    return json(state.project);
  });
  await menuItems();
  await userEvent.click(screen.getByRole("menuitem", { name: "Archive project" }));
  expect(await screen.findByText("Archiving…")).toBeInTheDocument();
  expect(button("Upload")).toBeInTheDocument();
  await menuItems();
  expect(screen.getByRole("menuitem", { name: "Archive project" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  await userEvent.keyboard("{Escape}");
  await answer();
  expect(
    await line(`Archived 20 Dec, 14:02 by Or. Its 6 agents can't open the files now. ${LEFT_OVER}`),
  ).toBeInTheDocument();
  expect(await toast("Archived Brownie. Its 6 agents can't open it now.")).toBeInTheDocument();
});

test("an archive that fails leaves the page live, and the focus on its menu", async () => {
  const { api } = serve();
  api.on(`POST ${P1}/archive`, () =>
    refusal(503, "project_drive_failed", "Couldn't archive Brownie. Try again."),
  );
  await open();
  await menuItems();
  await userEvent.click(screen.getByRole("menuitem", { name: "Archive project" }));
  expect(await toast("Couldn't archive Brownie. Try again.")).toBeInTheDocument();
  expect(button("6 agents")).toBeInTheDocument();
  expect(screen.queryByText("Archiving…")).toBeNull();
  expect(button("Actions for Brownie")).toHaveFocus();
});

test.each(["the notice", "the menu"])(
  "Restore in %s keeps the open file, which can be edited then, and focuses the agents button",
  async (where) => {
    const { api, state } = serve(ARCHIVED);
    const { router } = await open("/plan.txt");
    await isReadOnly();
    const answer = holdAnswer(api, `POST ${P1}/restore`, () => {
      state.project = project();
      return json(state.project);
    });
    if (where === "the notice") await userEvent.click(await restore());
    else {
      await menuItems();
      await userEvent.click(screen.getByRole("menuitem", { name: "Restore" }));
    }
    const pending = await screen.findByRole("button", { name: "Restoring…" });
    expect(pending).toHaveAttribute("aria-disabled", "true");
    await isReadOnly();
    await answer();
    await waitFor(() => expect(button("6 agents")).toHaveFocus());
    expect(router.state.location.pathname).toBe("/projects/p1/plan.txt");
    expect(noLine(NOTE)).toBeNull();
    await userEvent.type(await editor(), "more");
    expect(await screen.findByRole("button", { name: "Save changes" })).toBeInTheDocument();
  },
);

test("a restore whose answer comes late leaves the focus where the person has moved it", async () => {
  const { api, state } = serve(ARCHIVED);
  await open();
  const answer = holdAnswer(api, `POST ${P1}/restore`, () => {
    state.project = project();
    return json(state.project);
  });
  await userEvent.click(await restore());
  const refresh = screen.getByRole("button", { name: "Refresh" });
  refresh.focus();
  await answer();
  expect(await screen.findByRole("button", { name: "6 agents" })).toBeInTheDocument();
  expect(refresh).toHaveFocus();
});

test("a restore that fails says why, and Restore is offered again", async () => {
  const { api } = serve(ARCHIVED);
  api.on(`POST ${P1}/restore`, () =>
    refusal(503, "project_drive_failed", "Couldn't restore Brownie. Try again."),
  );
  await open();
  await userEvent.click(await restore());
  expect(await toast("Couldn't restore Brownie. Try again.")).toBeInTheDocument();
  expect(await restore()).not.toHaveAttribute("aria-disabled");
  expect(await restore()).toHaveFocus();
});

const REFUSED = "Couldn't save. This project was archived.";
test("a save refused after somebody archived the project keeps the text, until it is discarded", async () => {
  vi.spyOn(window, "confirm").mockReturnValue(true);
  const { state } = await drafted();
  const typed = text();
  state.project = project(ARCHIVED);
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  expect(await screen.findByText(REFUSED)).toBeInTheDocument();
  // The refusal alone tells the page.
  expect(await restore()).toBeInTheDocument();
  expect(text()).toBe(typed);
  expect(screen.getByText(REFUSED)).toBeInTheDocument();
  expect(screen.queryByText(/changed on disk/)).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Discard" }));
  await userEvent.click(await screen.findByRole("button", { name: "Undo" }));
  expect(text()).toBe(typed);
});

test("a text discarded in an archived project leaves the file read-only", async () => {
  const { others } = await drafted();
  await others(ARCHIVED);
  await restore();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  fireEvent.click(screen.getByRole("button", { name: "Discard" }));
  await screen.findByText("Discarded", { exact: false });
  act(() => (document.activeElement as HTMLElement | null)?.blur());
  await act(() => vi.advanceTimersByTimeAsync(5000));
  await isReadOnly();
  expect(text()).toBe("the plan");
});

test("after a restore, a text that was refused is unsaved again and can be saved", async () => {
  const { state, others } = await drafted();
  state.project = project(ARCHIVED);
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await screen.findByText(REFUSED);
  await restore();
  await others({});
  expect(await screen.findByText("Unsaved changes")).toBeInTheDocument();
  expect(screen.queryByText(REFUSED)).toBeNull();
  await userEvent.type(await editor(), "more");
  expect(text()).toContain("draft");
  expect(text()).toContain("more");
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  expect(await screen.findByText("Saved.")).toBeInTheDocument();
});

/** The open text takes no key, no paste and no cut, shows no caret, and can be selected. */
async function cannotBeTypedIn(typed: string | undefined) {
  const el = await editor();
  await userEvent.type(el, "more{Enter}{Backspace}{Delete}");
  await userEvent.keyboard("{Tab}{Control>}z{/Control}");
  await userEvent.click(el);
  await userEvent.paste("pasted");
  await userEvent.keyboard("{Control>}a{/Control}");
  await userEvent.cut();
  expect(text()).toBe(typed);
  const view = EditorView.findFromDOM(el) as EditorView;
  expect(view.state.selection.main.empty).toBe(false);
  const caret = view.dom.querySelector(".cm-cursorLayer") as Element;
  expect(getComputedStyle(caret).display).toBe("none");
}

const LOST = "This project was deleted.";
test.each([
  ["archived", ARCHIVED, NOTE],
  ["being deleted", RUNNING, "Deleting…"],
  ["partly deleted", STOPPED, PARTLY],
  ["deleted", undefined, LOST],
])(
  "a text kept in a project that is %s can be read and discarded, not changed or saved",
  async (_, over, why) => {
    const { others, api } = await drafted();
    const typed = text();
    await others(over);
    await isReadOnly();
    await cannotBeTypedIn(typed);
    const save = screen.getByRole("button", { name: "Save changes" });
    expect(save).toHaveAttribute("aria-disabled", "true");
    expect(save).toHaveAccessibleDescription(why);
    await userEvent.click(save);
    (await editor()).focus();
    await userEvent.keyboard("{Control>}s{/Control}");
    expect(api.calls.filter((c) => c.method === "PUT")).toEqual([]);
    expect(text()).toBe(typed);
    expect(button("Discard")).not.toHaveAttribute("aria-disabled");
  },
);

/** Sends this person's own delete and closes its dialog. The server answers once it is let go. */
async function sendOwnDelete(api: ReturnType<typeof serve>["api"], answer: () => Response) {
  api.on(`GET ${P1}/file-count`, () => json({ files: 2, more: false }));
  const go = holdAnswer(api, `POST ${P1}/delete`, answer);
  await menuItems();
  await userEvent.click(screen.getByRole("menuitem", { name: "Delete project…" }));
  await userEvent.type(
    await screen.findByRole("textbox", { name: "Type “Brownie” to confirm." }),
    "Brownie{Enter}",
  );
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  return go;
}
const DRIVE_FAILED = () =>
  refusal(503, "project_drive_failed", "Couldn't delete Brownie. Try again.");

test("a person's own delete shows the page as somebody else's does, from the moment it is sent", async () => {
  const { api, fileCalls } = serve(ARCHIVED);
  await open();
  await screen.findByRole("link", { name: /^plan\.txt/ });
  const answer = await sendOwnDelete(api, DRIVE_FAILED);
  expect(await line("Its files are being deleted.")).toBeInTheDocument();
  expect(await line("Deleting…")).toBeInTheDocument();
  for (const name of ["Restore", "Refresh", "Actions for Brownie"]) expect(button(name)).toBeNull();
  expect(screen.queryByRole("tree")).toBeNull();
  expect(screen.queryByRole("link", { name: /^plan\.txt/ })).toBeNull();
  const asked = fileCalls();
  await answer();
  // It didn't start: the files are back.
  expect(await screen.findByRole("link", { name: /^plan\.txt/ })).toBeInTheDocument();
  expect(fileCalls()).toBeGreaterThan(asked);
  expect(noLine("Its files are being deleted.")).toBeNull();
  expect(button("Refresh")).toBeInTheDocument();
});

test("a text kept while a person's own delete is sent can't be changed, and stays when it fails", async () => {
  const { api, others } = await drafted();
  const typed = text();
  await others(ARCHIVED);
  await restore();
  const answer = await sendOwnDelete(api, DRIVE_FAILED);
  expect(await line("Deleting…")).toBeInTheDocument();
  await cannotBeTypedIn(typed);
  expect(screen.getByRole("button", { name: "Save changes" })).toHaveAccessibleDescription(
    "Deleting…",
  );
  await answer();
  await restore();
  expect(text()).toBe(typed);
  await others({});
  await screen.findByRole("button", { name: "6 agents" });
  await userEvent.type(await editor(), "more");
  expect(text()).toContain("draft");
  expect(text()).toContain("more");
});

test("the notice of a delete that stopped is in the failure's style", async () => {
  serve(STOPPED);
  await open();
  const failure = (await line(PARTLY)).querySelector(".text-destructive");
  expect(failure).toHaveTextContent(PARTLY);
  expect(failure?.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
});

test("a text stays through an archive, a delete that runs, one that stopped and the project's end", async () => {
  const { others, fileCalls } = await drafted();
  const typed = text();
  await others(ARCHIVED);
  await restore();
  expect(text()).toBe(typed);
  await others(RUNNING);
  expect(await line("Deleting…")).toBeInTheDocument();
  expect(screen.queryByRole("tree")).toBeNull();
  expect(text()).toBe(typed);
  const asked = fileCalls();
  await others(STOPPED);
  expect(
    await line("Brownie was partly deleted, so it can't be restored. Delete it again to finish."),
  ).toBeInTheDocument();
  expect(text()).toBe(typed);
  await others(undefined);
  expect(await screen.findByText("This project was deleted.")).toBeInTheDocument();
  expect(text()).toBe(typed);
  expect(screen.queryByText(/Couldn't check the file/)).toBeNull();
  expect(fileCalls()).toBe(asked);
});

test("a person's own delete asks before it leaves a page with unsaved text, which can stay", async () => {
  const leave = vi.spyOn(window, "confirm").mockReturnValue(false);
  const { api, state, others } = await drafted();
  const typed = text();
  await others(ARCHIVED);
  await restore();
  api.on(`GET ${P1}/file-count`, () => json({ files: 2, more: false }));
  api.on(`POST ${P1}/delete`, () => {
    state.project = project(RUNNING);
    return json(state.project, 202);
  });
  await menuItems();
  await userEvent.click(screen.getByRole("menuitem", { name: "Delete project…" }));
  await userEvent.type(
    await screen.findByRole("textbox", { name: "Type “Brownie” to confirm." }),
    "Brownie{Enter}",
  );
  await waitFor(() => expect(state.project?.deletion).toEqual(RUNNING.deletion));
  await others(undefined);
  expect(await toast("Deleted Brownie")).toBeInTheDocument();
  expect(leave).toHaveBeenCalledTimes(1);
  expect(await line("This project was deleted.")).toBeInTheDocument();
  expect(text()).toBe(typed);
});

/** The page's own requests for files, a save not among them. */
const reads = (api: ReturnType<typeof serve>["api"]) =>
  api.calls.filter((c) => c.method === "GET" && c.url.startsWith(FILES)).length;

test.each([
  ["being deleted", RUNNING, DELETING, "Deleting…"],
  ["partly deleted", STOPPED, PARTLY, PARTLY],
  ["deleted", undefined, "This project was deleted.", "This project was deleted."],
])(
  "a save in a project that is %s fails with the reason, keeps the text and turns the page",
  async (_, over, why, notice) => {
    const { state, api } = await drafted();
    const typed = text();
    state.project = over && project(over);
    const asked = reads(api);
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText(`Couldn't save. ${why}`)).toBeInTheDocument();
    expect(await line(notice)).toBeInTheDocument();
    expect(text()).toBe(typed);
    expect(screen.queryByText(/deleted on disk/)).toBeNull();
    // The project is read first: with its files gone or going, none is asked for.
    expect(reads(api)).toBe(asked);
  },
);

test("a save refused in an archived project reads the project before the file", async () => {
  const { state, api } = await drafted();
  state.project = project(ARCHIVED);
  const answer = holdAnswer(api, `GET ${P1}`, () => json(state.project));
  const asked = reads(api);
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await screen.findByText(REFUSED);
  expect(reads(api)).toBe(asked);
  await answer();
  await restore();
  await waitFor(() => expect(reads(api)).toBeGreaterThan(asked));
});

test.each([
  ["runs", RUNNING],
  ["stopped", STOPPED],
])("an unsaved Markdown text asks for no image once a delete %s", async (_, over) => {
  const { others, api } = serve(
    {},
    {
      entries: [entry("notes.md", "file")],
      routes: {
        [`GET ${FILES}/notes.md?as=file`]: () =>
          json(textFile("notes.md", "![Logo](logo.png)", "h1")),
      },
    },
  );
  await open("/notes.md");
  await userEvent.type(await editor("notes.md"), "draft");
  await userEvent.click(screen.getByRole("radio", { name: "Rendered" }));
  expect(await screen.findByRole("img", { name: "Logo" })).toBeInTheDocument();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  await others(over);
  await waitFor(() => expect(screen.queryByRole("tree")).toBeNull());
  expect(screen.getByRole("radio", { name: "Rendered" })).toBeChecked();
  expect(screen.queryByRole("img", { name: "Logo" })).toBeNull();
  const signed = () =>
    api.calls.filter((c) => c.url === "/api/links" && JSON.stringify(c.body).includes("logo.png"))
      .length;
  const asked = signed();
  // Longer than a link lives.
  await act(() => vi.advanceTimersByTimeAsync(120_000));
  expect(signed()).toBe(asked);
});

test("after a restore, an editor without edits shows the file as it is on disk", async () => {
  const { state, others } = serve();
  await open("/plan.txt");
  await editor();
  expect(text()).toBe("the plan");
  state.text = "the new plan";
  await others(ARCHIVED);
  await isReadOnly();
  await waitFor(() => expect(text()).toBe("the new plan"));
  await others({});
  await screen.findByRole("button", { name: "6 agents" });
  await waitFor(() =>
    expect(screen.getByRole("textbox", { name: "plan.txt" })).not.toHaveAttribute("aria-readonly"),
  );
  await editor();
  expect(text()).toBe("the new plan");
  expect(screen.queryByText(/Changed on disk/)).toBeNull();
});

test("a visit to a project that is being deleted asks for no files, though the page was open before", async () => {
  const { others, fileCalls } = serve();
  const { router } = await open("/plan.txt");
  await editor();
  await act(() => router.navigate({ to: "/projects" }));
  await screen.findByRole("heading", { level: 1, name: "Projects" });
  await others(RUNNING);
  const asked = fileCalls();
  await act(() =>
    router.navigate({ to: "/projects/$id/$", params: { id: "p1", _splat: "plan.txt" } }),
  );
  expect(await line("Deleting…")).toBeInTheDocument();
  expect(fileCalls()).toBe(asked);
});

test.each([
  ["changed", "h9", "This file changed on disk since you opened it.", ["Reload"]],
  ["deleted", null, "This file was deleted on disk.", []],
])(
  "a held conflict with a %s file offers nothing that writes once the project is archived",
  async (_, currentHash, message, offered) => {
    const { others, api } = await drafted();
    api.on(`PUT ${FILES}/plan.txt?`, () =>
      json({ error: { code: "conflict", message: "Changed.", currentHash } }, 409),
    );
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await screen.findByText(message);
    await others(ARCHIVED);
    await restore();
    const block = screen.getByText(message).closest("[role=alert]") as HTMLElement;
    expect(
      within(block)
        .queryAllByRole("button")
        .map((el) => el.textContent),
    ).toEqual(offered);
    expect(within(block).queryByText(/Overwrite|Recreate/)).toBeNull();
  },
);

test("an upload whose name is taken can only be skipped once the project is archived", async () => {
  installFakeXhr();
  const { others } = serve();
  await open();
  await screen.findByRole("link", { name: /^plan\.txt/ });
  await userEvent.upload(screen.getByLabelText("Upload files"), file("plan.txt"));
  await screen.findByRole("progressbar", { name: "Uploading plan.txt" });
  await act(async () =>
    lastXhr().respond(409, { error: { code: "exists", message: "plan.txt exists." } }),
  );
  expect(await screen.findByRole("button", { name: "Replace" })).toBeInTheDocument();
  await others(ARCHIVED);
  await restore();
  expect(button("Replace")).toBeNull();
  expect(button("Keep both")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Skip" }));
  expect(screen.queryByText("plan.txt exists")).toBeNull();
});

test("an upload refused because the project is being deleted says so, and asks for no file", async () => {
  installFakeXhr();
  const { state, api } = serve();
  await open();
  await screen.findByRole("link", { name: /^plan\.txt/ });
  await userEvent.upload(screen.getByLabelText("Upload files"), file("plan.md"));
  await screen.findByRole("progressbar", { name: "Uploading plan.md" });
  state.project = project(RUNNING);
  const asked = reads(api);
  await act(async () =>
    lastXhr().respond(409, { error: { code: "project_deleting", message: DELETING } }),
  );
  expect(await line("Deleting…")).toBeInTheDocument();
  expect(await line(`Couldn't upload plan.md. ${DELETING}`)).toBeInTheDocument();
  expect(reads(api)).toBe(asked);
});

test("while a restore takes long, its time shows beside the words", async () => {
  const { api } = serve(ARCHIVED);
  api.on(`POST ${P1}/restore`, () => new Promise(() => {}));
  await open();
  const button = await restore();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  fireEvent.click(button);
  await screen.findByRole("button", { name: "Restoring…" });
  await act(() => vi.advanceTimersByTimeAsync(11_000));
  expect(screen.getByRole("button", { name: "Restoring…" })).toHaveTextContent(/^Restoring… 1\ds$/);
});

test.each([
  ["runs", RUNNING, "Deleting…", "Its files are being deleted."],
  [
    "stopped",
    STOPPED,
    "Brownie was partly deleted, so it can't be restored. Delete it again to finish.",
    null,
  ],
])("a project whose delete %s asks for no files", async (_, over, notice, body) => {
  const { fileCalls, others } = serve(over);
  await open("/plan.txt");
  expect(await line(notice)).toBeInTheDocument();
  if (body) expect(await line(body)).toBeInTheDocument();
  for (const name of ["Restore", "Refresh", "Upload"]) expect(button(name)).toBeNull();
  expect(screen.queryByRole("tree")).toBeNull();
  await others(over);
  expect(fileCalls()).toBe(0);
});

test("a project deleted while its page is open says so, with the way back", async () => {
  const { others } = serve(RUNNING);
  await open();
  await line("Deleting…");
  await others(undefined);
  expect(
    await screen.findByRole("heading", { name: "This project was deleted." }),
  ).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Back to projects" })).toHaveAttribute(
    "href",
    "/projects",
  );
  expect(screen.queryByText("Deleting…")).toBeNull();
});

test.each(["an upload", "a drop"])(
  "%s refused after somebody archived the project says so, and stays on the archived page",
  async (how) => {
    installFakeXhr();
    const { state } = serve();
    await open();
    const row = await screen.findByRole("link", { name: /^plan\.txt/ });
    const added = file("plan.md");
    if (how === "an upload") await userEvent.upload(screen.getByLabelText("Upload files"), added);
    else fireEvent.drop(row, { dataTransfer: { types: ["Files"], files: [added] } });
    await screen.findByRole("progressbar", { name: "Uploading plan.md" });
    state.project = project(ARCHIVED);
    await act(async () =>
      lastXhr().respond(409, { error: { code: "project_archived", message: NOTE } }),
    );
    await restore();
    expect(await line(`Couldn't upload plan.md. ${NOTE}`)).toBeInTheDocument();
  },
);

test("a new folder refused after somebody archived the project keeps its name and says why", async () => {
  const { state } = serve();
  await open();
  await userEvent.click(await screen.findByRole("button", { name: "New folder" }));
  await userEvent.type(await screen.findByRole("textbox", { name: "Folder name" }), "specs");
  state.project = project(ARCHIVED);
  await userEvent.keyboard("{Enter}");
  await restore();
  expect(await line(`Couldn't create the folder. ${NOTE}`)).toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "Folder name" })).toHaveValue("specs");
});

test("a delete refused after somebody archived the project says what failed and why", async () => {
  const { state } = serve();
  await open("/plan.txt");
  const remove = await screen.findByRole("button", { name: "Delete plan.txt" });
  state.project = project(ARCHIVED);
  await userEvent.click(remove);
  expect(await toast(`Couldn't delete plan.txt. ${NOTE}`)).toBeInTheDocument();
  expect(await restore()).toBeInTheDocument();
});

test("a text typed in Project details stays when somebody archives the project, and a save says why it can't", async () => {
  const { others, api } = serve();
  api.on(`PATCH ${P1}`, () => refusal(404, "project_not_found", "Project not found."));
  await open();
  await userEvent.click(await screen.findByRole("button", { name: "Project details" }));
  await userEvent.click(await screen.findByRole("button", { name: "Edit details" }));
  const name = await screen.findByRole("textbox", { name: "Name" });
  fireEvent.change(name, { target: { value: "Website" } });
  await others(ARCHIVED);
  await restore();
  expect(name).toBeInTheDocument();
  expect(name).toHaveValue("Website");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByText(REFUSED)).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("textbox", { name: "Name" })).toBeNull();
  expect(screen.getByRole("heading", { name: "Project details" })).toHaveFocus();
});

test("a save of Project details refused because of an archive turns the page", async () => {
  const { state, api } = serve();
  api.on(`PATCH ${P1}`, () => refusal(404, "project_not_found", "Project not found."));
  await open();
  await userEvent.click(await screen.findByRole("button", { name: "Project details" }));
  await userEvent.click(await screen.findByRole("button", { name: "Edit details" }));
  const name = await screen.findByRole("textbox", { name: "Name" });
  fireEvent.change(name, { target: { value: "Website" } });
  state.project = project(ARCHIVED);
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(await restore()).toBeInTheDocument();
  expect(await screen.findByText(REFUSED)).toBeInTheDocument();
  expect(name).toHaveValue("Website");
});

test("an untouched Project details form closes when somebody archives the project, and stays closed", async () => {
  const { others } = serve();
  await open();
  await userEvent.click(await screen.findByRole("button", { name: "Project details" }));
  await userEvent.click(await screen.findByRole("button", { name: "Edit details" }));
  await screen.findByRole("textbox", { name: "Name" });
  await others(ARCHIVED);
  await restore();
  expect(screen.queryByRole("textbox", { name: "Name" })).toBeNull();
  await others({});
  expect(await screen.findByRole("button", { name: "Edit details" })).toBeInTheDocument();
});
