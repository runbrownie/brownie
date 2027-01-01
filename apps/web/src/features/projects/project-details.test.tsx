import type { Project } from "@brownie/shared";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeEach, expect, test, vi } from "vitest";
import { resetDrafts } from "@/features/sheets/drafts";
import type { WsOptions } from "@/lib/ws";
import { clearToasts, toastTimersDone } from "@/test/clear-toasts";
import { endAnimation } from "@/test/end-animation";
import { entry, folderFile, listing } from "@/test/files-fixtures";
import { type Handler, json, mockApi } from "@/test/mock-api";
import {
  layoutProjectPage,
  PANEL_MODES,
  PANEL_WIDTH,
  panelMode,
  projectPanel,
} from "@/test/project-panel";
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

const FILES = "/api/projects/p1/files";
const PATCH = "PATCH /api/projects/p1";
const DESCRIPTION = "The product: web app, server and docs.";
const RENAMED = "The folder keeps its first name, so paths agents wrote down still work.";
const originalMatchMedia = window.matchMedia;

beforeEach(() => {
  // Only the clock: the dates below are this year's ("10 Dec"), whatever year the suite runs in.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 15, 12, 0));
  localStorage.clear();
  resetDrafts();
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(async () => {
  vi.useRealTimers();
  await clearToasts();
  document.documentElement.style.fontSize = "";
  // Radix can leave its modal marks on <body> when a test ends with a drawer open.
  document.body.style.pointerEvents = "";
  window.matchMedia = originalMatchMedia;
  vi.unstubAllGlobals();
});

const project = (over: Partial<Project> = {}): Project => ({
  id: "p1",
  name: "Brownie",
  folder: "brownie",
  description: DESCRIPTION,
  agents: [1, 2, 3, 4, 5, 6].map((n) => ({ ref: `a${n}`, sessions: 0, spawned: 0, host: false })),
  hostAccess: false,
  blocked: false,
  createdBy: refFor("or"),
  createdAt: "2026-12-10T10:00:00.000Z",
  archived: null,
  deletion: null,
  ...over,
});
const refusal = (status: number, code: string, message: string) => () =>
  json({ error: { code, message } }, status);

/** The project `p1`. `state` can change under the page, as another person's changes do. */
function serve(over: Partial<Project> = {}, routes: Record<string, Handler> = {}) {
  const state: { project: Project | undefined } = { project: project(over) };
  const read = (answer: () => Response) => () =>
    state.project ? answer() : refusal(404, "project_not_found", "Project not found.")();
  const api = mockApi({
    "GET /api/projects": () => json({ projects: [], archived: [], everyone: { blocked: false } }),
    "GET /api/projects/p1": read(() => json(state.project)),
    [PATCH]: (body) => {
      state.project = { ...(state.project as Project), ...(body as Partial<Project>) };
      return json(state.project);
    },
    [`GET ${FILES}?as=list`]: read(() => json(listing("", [entry("plan.md", "file")]))),
    [`GET ${FILES}?as=file`]: read(() => json(folderFile(""))),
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
  const patches = () => api.calls.filter((c) => c.method === "PATCH").map((c) => c.body);
  return { state, api, patches };
}

async function visit() {
  const app = renderApp("/projects/p1", alice);
  await screen.findByRole("heading", { level: 1, name: "Brownie" });
  await screen.findByRole("button", { name: "Refresh" });
  return app;
}

/** The page behind a drawer is out of the accessibility tree. */
const button = (name: string) => screen.getByRole("button", { name, hidden: true });
const toggle = () => button("Project details");
const heading = () => within(projectPanel() as HTMLElement).getByRole("heading", { level: 2 });
const isMode = (mode: string) => waitFor(() => expect(panelMode()).toBe(mode));
const nameField = () => screen.getByRole("textbox", { name: "Name" });
const descriptionField = () => screen.getByRole("textbox", { name: "Description Optional" });
const editButton = () => screen.getByRole("button", { name: "Edit details" });
const save = () => userEvent.click(screen.getByRole("button", { name: "Save" }));
const retype = (field: HTMLElement, value: string) =>
  fireEvent.change(field, { target: { value } });

async function openPanel(mode: (typeof PANEL_MODES)[number]) {
  await userEvent.click(toggle());
  await isMode(mode);
}
async function openForm(mode: (typeof PANEL_MODES)[number]) {
  await openPanel(mode);
  await userEvent.click(editButton());
  await waitFor(() => expect(nameField()).toHaveFocus());
}
const changedByOthers = (state: { project: Project | undefined }, next: Project | undefined) => {
  state.project = next;
  act(() => ws.onMessage?.({ type: "projects_changed", ids: ["p1"] }));
};

test.each([
  [1320, { sidebar: 16 }, "overlay"],
  [1360, { sidebar: 16 }, "column"],
  [1180, { sidebar: 3 }, "column"],
  [1440, { sidebar: 16, root: 20 }, "overlay"],
  [768, { sidebar: 3 }, "overlay"],
  [767, {}, "drawer"],
])("at %ipx with %j it opens as a %s, which opening doesn't change", async (px, opts, mode) => {
  const { settle } = layoutProjectPage(px, opts);
  serve();
  await visit();
  expect(panelMode()).toBe("closed");
  await userEvent.click(toggle());
  await isMode(mode);
  settle();
  expect(panelMode()).toBe(mode);
});

test("an overlay stays one while the window grows, until it closes", async () => {
  const { resize } = layoutProjectPage(1320);
  serve();
  await visit();
  await openPanel("overlay");
  resize(1440);
  expect(panelMode()).toBe("overlay");
  await userEvent.click(toggle());
  await isMode("closed");
  await openPanel("column");
});

test("a column that loses its room becomes an overlay, and leaves the focus where it is", async () => {
  const { resize } = layoutProjectPage(1440);
  serve();
  await visit();
  await openPanel("column");
  button("Refresh").focus();
  resize(1200);
  await isMode("overlay");
  expect(button("Refresh")).toHaveFocus();
  resize(1440);
  expect(panelMode()).toBe("overlay");
});

test("only the column remembers that it was open", async () => {
  layoutProjectPage(PANEL_WIDTH.column);
  serve();
  const first = await visit();
  await openPanel("column");
  first.unmount();

  const second = await visit();
  await isMode("column");
  expect(heading()).not.toHaveFocus();
  second.unmount();

  layoutProjectPage(PANEL_WIDTH.overlay);
  const third = await visit();
  expect(panelMode()).toBe("closed");
  third.unmount();

  layoutProjectPage(PANEL_WIDTH.column);
  await visit();
  await isMode("column");
  await userEvent.click(toggle());
  expect(panelMode()).toBe("closed");
});

test("the drawer keeps room at its bottom for the form's buttons only while the form is there", async () => {
  layoutProjectPage(PANEL_WIDTH.drawer);
  serve();
  await visit();
  await openPanel("drawer");
  const box = projectPanel()?.querySelector("[data-panel-scroll]");
  expect(box?.className).not.toContain("scroll-pb-40");
  await userEvent.click(editButton());
  await waitFor(() => expect(nameField()).toHaveFocus());
  expect(box?.className).toContain("scroll-pb-40");
});

test.each(["overlay", "drawer"] as const)("a %s isn't remembered", async (mode) => {
  layoutProjectPage(PANEL_WIDTH[mode]);
  serve();
  const first = await visit();
  await openPanel(mode);
  first.unmount();
  layoutProjectPage(PANEL_WIDTH.column);
  await visit();
  expect(panelMode()).toBe("closed");
});

test.each(
  PANEL_MODES.flatMap((mode) => [[mode, "Project details"] as const, [mode, "6 agents"] as const]),
)("a %s opened from %s takes the focus to its heading, and gives it back", async (mode, opener) => {
  layoutProjectPage(PANEL_WIDTH[mode]);
  serve();
  await visit();
  for (const name of ["Project details", "6 agents"]) {
    expect(button(name)).toHaveAttribute("aria-expanded", "false");
    expect(button(name)).toHaveAttribute("aria-controls", "project-details");
  }
  await userEvent.click(button(opener));
  await isMode(mode);
  await waitFor(() => expect(heading()).toHaveFocus());
  expect(heading()).toHaveTextContent("Project details");
  for (const name of ["Project details", "6 agents"]) {
    expect(button(name)).toHaveAttribute("aria-expanded", "true");
  }
  await userEvent.keyboard("]");
  await isMode("closed");
  // A drawer gives the focus back once it has left.
  const leaving = projectPanel();
  if (leaving) endAnimation(leaving);
  await waitFor(() => expect(button(opener)).toHaveFocus());
  expect(button(opener)).toHaveAttribute("aria-expanded", "false");
});

test("] opens it, and closing it leaves a focus outside it alone", async () => {
  layoutProjectPage(PANEL_WIDTH.column);
  serve();
  await visit();
  await userEvent.keyboard("]");
  await isMode("column");
  expect(heading()).toHaveFocus();
  button("Refresh").focus();
  await userEvent.keyboard("]");
  await isMode("closed");
  expect(button("Refresh")).toHaveFocus();
});

test.each([
  ["column", "column"],
  ["overlay", "closed"],
  ["drawer", "closed"],
] as const)("Esc in a %s leaves it %s", async (mode, after) => {
  layoutProjectPage(PANEL_WIDTH[mode]);
  serve();
  await visit();
  await openPanel(mode);
  await waitFor(() => expect(heading()).toHaveFocus());
  await userEvent.keyboard("{Escape}");
  await isMode(after);
});

test("About shows the description, the folder and who created the project", async () => {
  layoutProjectPage(PANEL_WIDTH.column);
  serve();
  await visit();
  await openPanel("column");
  const about = within(projectPanel() as HTMLElement);
  expect(about.getByRole("heading", { level: 3, name: "About" })).toBeInTheDocument();
  expect(about.getByText(DESCRIPTION)).toBeInTheDocument();
  expect(about.getByText("shared/brownie")).toBeInTheDocument();
  expect(await about.findByText("Created by Or · 10 Dec")).toBeInTheDocument();
  expect(about.queryByText(RENAMED)).toBeNull();
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  await userEvent.click(about.getByRole("button", { name: "Copy path" }));
  expect(writeText).toHaveBeenCalledWith("shared/brownie");
  expect(await about.findByRole("button", { name: "Copied" })).toBeInTheDocument();
});

test("a renamed project with no description and no known creator says so", async () => {
  layoutProjectPage(PANEL_WIDTH.column);
  serve({ name: "Brownie", folder: "cocoa", description: "", createdBy: null });
  await visit();
  await openPanel("column");
  const about = within(projectPanel() as HTMLElement);
  expect(about.getByText("No description.")).toBeInTheDocument();
  expect(about.getByText(RENAMED)).toBeInTheDocument();
  expect(about.getByText("Created 10 Dec")).toBeInTheDocument();
});

test.each([
  ["column", "Add a description", descriptionField],
  ["overlay", "Add a description", descriptionField],
  ["column", "Edit details…", nameField],
  ["overlay", "Edit details…", nameField],
] as const)("in a %s, %s opens the form with the focus in its field", async (mode, from, field) => {
  layoutProjectPage(PANEL_WIDTH[mode]);
  serve({ description: "" });
  await visit();
  if (from === "Edit details…") {
    await userEvent.click(button("Actions for Brownie"));
    await userEvent.click(await screen.findByRole("menuitem", { name: from }));
  } else await userEvent.click(button(from));
  await isMode(mode);
  await waitFor(() => expect(field()).toHaveFocus());
});

const fieldOf = (el: HTMLElement) => el.closest("[data-field]");
test("a focused field is scrolled into view with its label and its note, and again when the keyboard takes room", async () => {
  layoutProjectPage(PANEL_WIDTH.drawer);
  const viewport = new EventTarget();
  vi.stubGlobal("visualViewport", viewport);
  serve();
  await visit();
  await openPanel("drawer");
  const scroll = vi.mocked(Element.prototype.scrollIntoView);
  await userEvent.click(editButton());
  await waitFor(() => expect(nameField()).toHaveFocus());
  expect(scroll.mock.contexts.at(-1)).toBe(fieldOf(nameField()));
  await userEvent.click(descriptionField());
  expect(scroll.mock.contexts.at(-1)).toBe(fieldOf(descriptionField()));
  scroll.mockClear();
  act(() => void viewport.dispatchEvent(new Event("resize")));
  expect(scroll.mock.contexts).toEqual([fieldOf(descriptionField())]);
  scroll.mockClear();
  act(() => heading().focus());
  act(() => void viewport.dispatchEvent(new Event("resize")));
  expect(scroll).not.toHaveBeenCalled();
});

test("a drawer that opens on the form keeps the focus on its heading, so no keyboard rises", async () => {
  layoutProjectPage(PANEL_WIDTH.drawer);
  serve({ description: "" });
  await visit();
  await userEvent.click(button("Add a description"));
  await isMode("drawer");
  expect(nameField()).toBeInTheDocument();
  await waitFor(() => expect(heading()).toHaveFocus());
});

test("saving shows the result on the page, closes the form and says no more", async () => {
  layoutProjectPage(PANEL_WIDTH.column);
  const { patches } = serve();
  await visit();
  await openForm("column");
  expect(nameField()).toHaveValue("Brownie");
  expect(nameField()).toHaveAccessibleDescription("Folder shared/brownie");
  retype(nameField(), " Cocoa  launch ");
  await save();
  expect(
    await screen.findByRole("heading", { level: 1, name: "Cocoa launch" }),
  ).toBeInTheDocument();
  await waitFor(() => expect(editButton()).toHaveFocus());
  // Only what changed is sent.
  expect(patches()).toEqual([{ name: "Cocoa launch" }]);
  expect(screen.getByText(RENAMED)).toBeInTheDocument();
  expect(document.querySelector("[data-sonner-toast]")).toBeNull();
});

test("a rename to other letter case is saved, and the folder still matches", async () => {
  layoutProjectPage(PANEL_WIDTH.column);
  const { patches } = serve();
  await visit();
  await openForm("column");
  retype(nameField(), "BROWNIE");
  await save();
  expect(await screen.findByRole("heading", { level: 1, name: "BROWNIE" })).toBeInTheDocument();
  expect(patches()).toEqual([{ name: "BROWNIE" }]);
  expect(screen.queryByText(RENAMED)).toBeNull();
});

test("saving with nothing changed closes the form and asks nothing", async () => {
  layoutProjectPage(PANEL_WIDTH.column);
  const { patches } = serve();
  await visit();
  await openForm("column");
  await save();
  await waitFor(() => expect(editButton()).toHaveFocus());
  expect(patches()).toEqual([]);
});

test.each([
  ["", "Give the project a name."],
  ["🎉", "Use letters or numbers in the name."],
  ["x".repeat(41), "Use 40 characters or fewer."],
  ["Everyone", "Everyone is the folder every agent already shares."],
])("the name %j is refused on its field before it is sent", async (value, message) => {
  layoutProjectPage(PANEL_WIDTH.column);
  const { patches } = serve();
  await visit();
  await openForm("column");
  retype(nameField(), value);
  await save();
  expect(nameField()).toHaveAccessibleDescription(message);
  expect(nameField()).toHaveFocus();
  expect(patches()).toEqual([]);
});

test("a name the server refuses is explained on its field, in the server's words", async () => {
  layoutProjectPage(PANEL_WIDTH.column);
  const taken = "There's already a project called Cocoa.";
  serve({}, { [PATCH]: refusal(409, "project_name_taken", taken) });
  await visit();
  await openForm("column");
  retype(nameField(), "Cocoa");
  await save();
  await waitFor(() => expect(nameField()).toHaveAccessibleDescription(taken));
  expect(nameField()).toHaveValue("Cocoa");
  expect(nameField()).toHaveFocus();
});

test.each([
  [refusal(500, "internal", "boom"), "Couldn't save. Try again."],
  [refusal(404, "project_not_found", "Project not found."), "Couldn't save. Project not found."],
])(
  "a failed save says so in the form, which keeps what was typed (%#)",
  async (answer, message) => {
    layoutProjectPage(PANEL_WIDTH.column);
    const { api } = serve({}, { [PATCH]: answer });
    await visit();
    await openForm("column");
    retype(nameField(), "Cocoa");
    retype(descriptionField(), "New words.");
    await save();
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(nameField()).toHaveValue("Cocoa");
    expect(descriptionField()).toHaveValue("New words.");
    api.on(PATCH, () => json(project({ name: "Cocoa", description: "New words." })));
    await save();
    await waitFor(() => expect(editButton()).toBeInTheDocument());
  },
);

test.each(PANEL_MODES)("in a %s, the first Esc cancels only the form", async (mode) => {
  layoutProjectPage(PANEL_WIDTH[mode]);
  serve();
  await visit();
  await openForm(mode);
  retype(nameField(), "Cocoa");
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(editButton()).toHaveFocus());
  expect(panelMode()).toBe(mode);
  await userEvent.click(editButton());
  expect(nameField()).toHaveValue("Brownie");
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(editButton()).toHaveFocus());
  await userEvent.keyboard("{Escape}");
  await isMode(mode === "column" ? "column" : "closed");
});

test("Esc on the panel's heading cancels the form too", async () => {
  layoutProjectPage(PANEL_WIDTH.overlay);
  serve();
  await visit();
  await openForm("overlay");
  heading().focus();
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(editButton()).toHaveFocus());
  expect(panelMode()).toBe("overlay");
});

test("while a save is on its way, Esc and Cancel wait for it", async () => {
  layoutProjectPage(PANEL_WIDTH.overlay);
  let answer: (r: Response) => void = () => {};
  serve({}, { [PATCH]: () => new Promise((resolve) => (answer = resolve)) });
  await visit();
  await openForm("overlay");
  retype(nameField(), "Cocoa");
  await save();
  expect(await screen.findByRole("button", { name: "Saving…" })).toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(nameField()).toHaveValue("Cocoa");
  expect(panelMode()).toBe("overlay");
  answer(refusal(500, "internal", "boom")());
  expect(await screen.findByText("Couldn't save. Try again.")).toBeInTheDocument();
});

test("a rename by someone else keeps what was typed, and isn't undone by a save", async () => {
  layoutProjectPage(PANEL_WIDTH.column);
  const { state, patches } = serve();
  await visit();
  await openForm("column");
  retype(descriptionField(), "New words.");
  changedByOthers(state, project({ name: "Website" }));
  expect(await screen.findByRole("heading", { level: 1, name: "Website" })).toBeInTheDocument();
  expect(descriptionField()).toHaveValue("New words.");
  expect(nameField()).toHaveValue("Website");
  await save();
  await waitFor(() => expect(patches()).toEqual([{ description: "New words." }]));
});

test("a name typed while someone else renames the project stays as typed", async () => {
  layoutProjectPage(PANEL_WIDTH.column);
  const { state } = serve();
  await visit();
  await openForm("column");
  retype(nameField(), "Cocoa");
  changedByOthers(state, project({ name: "Website" }));
  expect(await screen.findByRole("heading", { level: 1, name: "Website" })).toBeInTheDocument();
  expect(nameField()).toHaveValue("Cocoa");
});

test("what was typed is there again when the panel comes back, moves or the page is visited again", async () => {
  const { resize } = layoutProjectPage(1440);
  serve();
  const app = await visit();
  await openForm("column");
  retype(nameField(), "Cocoa");
  await userEvent.click(toggle());
  expect(panelMode()).toBe("closed");
  await openPanel("column");
  expect(nameField()).toHaveValue("Cocoa");
  resize(1200);
  await isMode("overlay");
  expect(nameField()).toHaveValue("Cocoa");
  app.unmount();
  await visit();
  await userEvent.click(toggle());
  await waitFor(() => expect(nameField()).toHaveValue("Cocoa"));
});

test("what was typed stays with its project when the page is left or another project is opened", async () => {
  layoutProjectPage(PANEL_WIDTH.column);
  const other = project({ id: "p2", name: "Website", folder: "website", description: "" });
  const files = "/api/projects/p2/files";
  const { patches } = serve(
    {},
    {
      "GET /api/projects/p2": () => json(other),
      [`GET ${files}?as=list`]: () => json(listing("", [])),
      [`GET ${files}?as=file`]: () => json(folderFile("")),
    },
  );
  const { router } = await visit();
  await openForm("column");
  retype(nameField(), "Cocoa");
  const go = async (to: string, title: string) => {
    await act(() => router.navigate({ to }));
    expect(await screen.findByRole("heading", { level: 1, name: title })).toBeInTheDocument();
  };

  await go("/projects/p2", "Website");
  await isMode("column");
  expect(screen.queryByRole("textbox", { name: "Name" })).toBeNull();
  await userEvent.click(editButton());
  expect(nameField()).toHaveValue("Website");

  await go("/projects", "Projects");
  await go("/projects/p1", "Brownie");
  await isMode("column");
  expect(nameField()).toHaveValue("Cocoa");
  expect(patches()).toEqual([]);
});

test("Esc in the files closes an overlay, and its form keeps what was typed", async () => {
  layoutProjectPage(PANEL_WIDTH.overlay);
  serve();
  await visit();
  await openForm("overlay");
  retype(nameField(), "Cocoa");
  button("Refresh").focus();
  await userEvent.keyboard("{Escape}");
  await isMode("closed");
  expect(button("Refresh")).toHaveFocus();
  await openPanel("overlay");
  expect(nameField()).toHaveValue("Cocoa");
});

test("a save that fails after the panel was closed is a toast, and the form still has what was typed", async () => {
  layoutProjectPage(PANEL_WIDTH.column);
  let answer: (r: Response) => void = () => {};
  serve({}, { [PATCH]: () => new Promise((resolve) => (answer = resolve)) });
  await visit();
  await openForm("column");
  retype(nameField(), "Cocoa");
  await save();
  await userEvent.click(toggle());
  answer(refusal(500, "internal", "boom")());
  expect(
    await screen.findByText("Couldn't save the details of Brownie. Try again."),
  ).toBeInTheDocument();
  await openPanel("column");
  expect(nameField()).toHaveValue("Cocoa");
});

test.each([
  [409, "project_name_taken", "There's already a project called Cocoa."],
  [404, "project_not_found", "Project not found."],
])(
  "the toast for a save the server refuses gives its reason, without Try again (%i)",
  async (status, code, reason) => {
    layoutProjectPage(PANEL_WIDTH.column);
    const { held: patch, routes } = held();
    serve({}, routes);
    await visit();
    await openForm("column");
    retype(nameField(), "Cocoa");
    await save();
    await userEvent.click(toggle());
    patch.answer(refusal(status, code, reason)());
    expect(
      await screen.findByText(`Couldn't save the details of Brownie. ${reason}`),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Try again/)).toBeNull();
  },
);

test("a save that lands after the panel was closed leaves no form behind", async () => {
  layoutProjectPage(PANEL_WIDTH.column);
  let answer: (r: Response) => void = () => {};
  const { state } = serve({}, { [PATCH]: () => new Promise((resolve) => (answer = resolve)) });
  await visit();
  await openForm("column");
  retype(nameField(), "Cocoa");
  await save();
  await userEvent.click(toggle());
  state.project = project({ name: "Cocoa" });
  answer(json(state.project));
  expect(await screen.findByRole("heading", { level: 1, name: "Cocoa" })).toBeInTheDocument();
  await openPanel("column");
  expect(editButton()).toBeInTheDocument();
});

test("a project deleted while its panel is open takes the panel along", async () => {
  layoutProjectPage(PANEL_WIDTH.column);
  const { state } = serve();
  await visit();
  await openPanel("column");
  changedByOthers(state, undefined);
  expect(
    await screen.findByRole("heading", { name: "This project was deleted." }),
  ).toBeInTheDocument();
  expect(panelMode()).toBe("closed");
});

/** A PATCH that stays on its way until `answer` is called. */
function held() {
  const held = { answer: (_: Response) => {} };
  const route: Handler = () => new Promise((resolve) => (held.answer = resolve));
  return { held, routes: { [PATCH]: route } };
}

/** The focus is lost to <body>, as after a press on something that takes none. */
const loseFocus = () => act(() => (document.activeElement as HTMLElement | null)?.blur());

test.each(["overlay", "drawer"] as const)(
  "in a %s, an Esc that only cancels a composition keeps the form and what was typed",
  async (mode) => {
    layoutProjectPage(PANEL_WIDTH[mode]);
    serve();
    await visit();
    await openForm(mode);
    retype(nameField(), "Cocoa");
    fireEvent.keyDown(nameField(), { key: "Escape", isComposing: true });
    expect(panelMode()).toBe(mode);
    expect(nameField()).toHaveValue("Cocoa");
  },
);

test("Esc after a press in the files, with the focus nowhere, closes an overlay and keeps what was typed", async () => {
  layoutProjectPage(PANEL_WIDTH.overlay);
  serve();
  await visit();
  await openForm("overlay");
  retype(nameField(), "Cocoa");
  await userEvent.click(document.querySelector("h1") as HTMLElement);
  loseFocus();
  expect(document.body).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await isMode("closed");
  await openPanel("overlay");
  expect(nameField()).toHaveValue("Cocoa");
});

test("Esc after a press on the panel's text, with the focus nowhere, cancels only the form", async () => {
  layoutProjectPage(PANEL_WIDTH.overlay);
  serve();
  await visit();
  await openForm("overlay");
  retype(nameField(), "Cocoa");
  await userEvent.click(within(projectPanel() as HTMLElement).getByText("About"));
  loseFocus();
  expect(document.body).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(editButton()).toHaveFocus());
  expect(panelMode()).toBe("overlay");
});

test.each([
  ["the field that had it", false],
  ["where the person moved it", true],
])("after a save that fails, the focus is on %s", async (_, moved) => {
  layoutProjectPage(PANEL_WIDTH.column);
  const { held: patch, routes } = held();
  serve({}, routes);
  await visit();
  await openForm("column");
  await userEvent.type(nameField(), "s{Enter}");
  // A browser takes the focus off a field that is disabled; jsdom leaves it there.
  act(() => heading().focus());
  loseFocus();
  if (moved) act(() => button("Refresh").focus());
  patch.answer(refusal(500, "internal", "boom")());
  expect(await screen.findByText("Couldn't save. Try again.")).toBeInTheDocument();
  expect(moved ? button("Refresh") : nameField()).toHaveFocus();
});

test.each([
  ["closed and opened again", false],
  ["moved to an overlay", true],
])("a panel %s while its save is on its way still shows it saving", async (_, moves) => {
  const { resize } = layoutProjectPage(1440);
  const { held: patch, routes } = held();
  const { state, patches } = serve({}, routes);
  await visit();
  await openForm("column");
  retype(nameField(), "Cocoa");
  await save();
  if (moves) {
    resize(1200);
    await isMode("overlay");
  } else {
    await userEvent.click(toggle());
    await openPanel("column");
  }
  expect(screen.getByRole("button", { name: "Saving…" })).toBeInTheDocument();
  expect(nameField()).toBeDisabled();
  await userEvent.click(screen.getByRole("button", { name: "Saving…" }));
  expect(patches()).toHaveLength(1);
  state.project = project({ name: "Cocoa" });
  patch.answer(json(state.project));
  await waitFor(() => expect(editButton()).toBeInTheDocument());
});

test.each([
  ["closed and opened again", false],
  ["moved to an overlay", true],
])(
  "a save that fails after the panel was %s says so on the form, not in a toast",
  async (_, moves) => {
    const { resize } = layoutProjectPage(1440);
    const { held: patch, routes } = held();
    serve({}, routes);
    await visit();
    await openForm("column");
    retype(nameField(), "Cocoa");
    await save();
    if (moves) {
      resize(1200);
      await isMode("overlay");
    } else {
      await userEvent.click(toggle());
      await openPanel("column");
    }
    patch.answer(refusal(500, "internal", "boom")());
    expect(await screen.findByText("Couldn't save. Try again.")).toBeInTheDocument();
    expect(screen.queryByText(/Couldn't save the details/)).toBeNull();
    expect(nameField()).toHaveValue("Cocoa");
    expect(nameField()).toBeEnabled();
  },
);

test.each([
  ["lands", () => json(project({ name: "Cocoa" }))],
  ["fails", refusal(500, "internal", "boom")],
])("a save that %s after a sign-out carries nothing over", async (_, answer) => {
  layoutProjectPage(PANEL_WIDTH.column);
  const { held: patch, routes } = held();
  const { state } = serve({}, routes);
  await visit();
  await openForm("column");
  retype(nameField(), "Cocoa");
  await save();
  await userEvent.click(toggle());
  act(() => resetDrafts());
  await openPanel("column");
  // The server has the new name: only the late answer could bring it to this page.
  state.project = project({ name: "Cocoa" });
  patch.answer(answer());
  // The form stops saving once the answer has been dealt with.
  expect(await screen.findByRole("button", { name: "Save" })).toBeInTheDocument();
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Brownie");
  expect(nameField()).toHaveValue("Brownie");
  expect(document.querySelector("[data-sonner-toast]")).toBeNull();
  expect(screen.queryByText("Couldn't save. Try again.")).toBeNull();
});
