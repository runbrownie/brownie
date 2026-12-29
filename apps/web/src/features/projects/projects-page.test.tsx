import type { Project } from "@brownie/shared";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeEach, expect, test, vi } from "vitest";
import { closeSheet } from "@/features/sheets/sheet-store";
import { toastTimersDone } from "@/test/clear-toasts";
import { json, mockApi } from "@/test/mock-api";
import { alice, renderApp } from "@/test/render-app";

afterAll(toastTimersDone);

vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
vi.mock("@/lib/ws", () => ({
  connectWs: () => ({ close() {}, status: () => "open", send: () => true }),
}));

beforeEach(() => localStorage.clear());
afterEach(() => vi.unstubAllGlobals());

const EVERYONE_LINE = "Every agent and person. For what the whole team needs.";
const NONE_YET = "No projects yet. A project is a group of agents with a shared folder.";
const THIS_YEAR = new Date().getFullYear();

const agent = (ref: string) => ({ ref, sessions: 0, spawned: 0, host: false });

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

const named = (count: number) => Array.from({ length: count }, (_, i) => project(`P${i + 1}`));

function serve(projects: Project[]) {
  return mockApi({
    "GET /api/projects": () => json({ projects, archived: [], everyone: { blocked: false } }),
    "GET /api/projects/last-changes": () => json({ changes: {} }),
  });
}

/** The rows, once the projects are in. */
async function rows(count: number) {
  const list = await screen.findByRole("list", { name: "Projects" });
  await waitFor(() => expect(within(list).getAllByRole("link")).toHaveLength(count));
  return within(list).getAllByRole("link");
}

const texts = (links: HTMLElement[]) => links.map((l) => l.textContent);

test("Everyone comes first, then the projects by name, each row one link to its page", async () => {
  serve([project("mindmount"), project("Brownie"), project("atlas")]);
  renderApp("/projects", alice);
  const links = await rows(4);
  expect(links.map((l) => l.getAttribute("href"))).toEqual([
    expect.stringMatching(/^\/projects\/everyone\/?$/),
    expect.stringMatching(/^\/projects\/id-atlas\/?$/),
    expect.stringMatching(/^\/projects\/id-Brownie\/?$/),
    expect.stringMatching(/^\/projects\/id-mindmount\/?$/),
  ]);
  expect(links[0]).toHaveTextContent("Everyone");
  expect(links[0]).toHaveTextContent(EVERYONE_LINE);
  expect(screen.queryByText(NONE_YET)).toBeNull();
  // The header's alone.
  expect(screen.getAllByRole("button", { name: "New project" })).toHaveLength(1);
});

test.each([
  [
    "The product.\nMore about it.",
    [agent("a"), agent("b"), agent("c")],
    "The product.\u00a0· 3 agents",
  ],
  ["Mount layer.", [agent("a")], "Mount layer.\u00a0· 1 agent"],
  ["Mount layer.", [], "Mount layer.\u00a0· No agents"],
  ["", [agent("a"), agent("b")], "2 agents"],
])("a row's second line for %j says %j agents as %s", async (description, agents, line) => {
  serve([project("Brownie", { description, agents })]);
  renderApp("/projects", alice);
  const [, row] = await rows(2);
  expect(row?.querySelector("[data-slot=summary]")?.textContent).toBe(line);
});

test("a row and Everyone's say when the files last changed, with the year when it isn't this one", async () => {
  const api = serve([project("Brownie"), project("Atlas")]);
  let answer: (r: Response) => void = () => {};
  api.on("GET /api/projects/last-changes", () => new Promise<Response>((r) => (answer = r)));
  renderApp("/projects", alice);
  const links = await rows(3);
  const [everyone, atlas, brownie] = links;
  const places = () => links.map((l) => l.querySelector("[data-slot=last-change]"));
  const before = places();
  await waitFor(() => expect(api.calls.map((c) => c.url)).toContain("/api/projects/last-changes"));
  answer(
    json({
      changes: {
        everyone: new Date(THIS_YEAR, 11, 22, 12).toISOString(),
        "id-Brownie": new Date(2020, 0, 3, 12).toISOString(),
      },
    }),
  );
  await waitFor(() => expect(everyone).toHaveTextContent("Changed 22 Dec"));
  expect(everyone).not.toHaveTextContent(`${THIS_YEAR}`);
  expect(brownie).toHaveTextContent("Changed 3 Jan 2020");
  expect(atlas).not.toHaveTextContent("Changed");
  // The time fills the place the row already had, so nothing moves.
  for (const [i, place] of places().entries()) expect(place).toBe(before[i]);
  expect(before).not.toContain(null);
});

test.each([
  ["never answers", () => new Promise<Response>(() => {})],
  ["fails", () => json({ error: { code: "boom", message: "boom" } }, 500)],
])(
  "when the last changes request %s, the rows show with the place for it empty",
  async (_, answer) => {
    const api = serve([project("Brownie")]);
    api.on("GET /api/projects/last-changes", answer);
    renderApp("/projects", alice);
    const links = await rows(2);
    await waitFor(() =>
      expect(api.calls.map((c) => c.url)).toContain("/api/projects/last-changes"),
    );
    expect(links.map((l) => l.querySelector("[data-slot=last-change]")?.textContent)).toEqual([
      "",
      "",
    ]);
    expect(screen.queryByText("Couldn't load projects")).toBeNull();
  },
);

test("7 projects have no search", async () => {
  serve(named(7));
  renderApp("/projects", alice);
  await rows(8);
  expect(screen.queryByRole("searchbox")).toBeNull();
});

test("from 8 projects, search filters by name and description as you type, and Esc clears it", async () => {
  serve([...named(6), project("Mobile"), project("Atlas", { description: "Maps.\nFor mobile." })]);
  renderApp("/projects", alice);
  await rows(9);
  const search = screen.getByRole("searchbox", { name: "Search projects" });
  await userEvent.type(search, "MOBIL");
  expect(texts(await rows(3))).toEqual([
    expect.stringContaining("Everyone"),
    expect.stringContaining("Atlas"),
    expect.stringContaining("Mobile"),
  ]);
  expect(search).toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  expect(search).toHaveValue("");
  await rows(9);
});

test("a search that matches no project keeps Everyone and says so", async () => {
  serve(named(8));
  renderApp("/projects", alice);
  await rows(9);
  await userEvent.type(screen.getByRole("searchbox"), "mob");
  expect(texts(await rows(1))).toEqual([expect.stringContaining("Everyone")]);
  expect(screen.getByText("No projects match “mob”.")).toBeInTheDocument();
  expect(screen.getByRole("searchbox")).toHaveValue("mob");
});

test("with no projects, a line after Everyone says what a project is", async () => {
  serve([]);
  renderApp("/projects", alice);
  expect(await screen.findByText(NONE_YET)).toBeInTheDocument();
  await rows(1);
});

test.each([
  ["header's", 0],
  ["empty list's", 1],
])("the %s New project button opens the sheet", async (_, at) => {
  const api = serve([]);
  api.on("GET /api/agents?", () => json({ agents: [], more: false, running: { count: 0 } }));
  renderApp("/projects", alice);
  await screen.findByText(NONE_YET);
  const button = screen.getAllByRole("button", { name: "New project" })[at] as HTMLElement;
  await userEvent.click(button);
  expect(await screen.findByRole("dialog", { name: "New project" })).toBeInTheDocument();
  act(() => closeSheet());
});

test("while the projects load, Everyone shows and no line says there are none", async () => {
  const api = serve([]);
  api.on("GET /api/projects", () => new Promise<Response>(() => {}));
  renderApp("/projects", alice);
  await rows(1);
  expect(screen.getByTestId("projects-loading")).toBeInTheDocument();
  expect(screen.queryByText(NONE_YET)).toBeNull();
});

test("a failed load says so, and Retry loads the projects", async () => {
  const api = serve([project("Brownie")]);
  api.on("GET /api/projects", () => json({ error: { code: "boom", message: "boom" } }, 500));
  renderApp("/projects", alice);
  expect(await screen.findByText("Couldn't load projects")).toBeInTheDocument();
  await rows(1);
  expect(screen.queryByText(NONE_YET)).toBeNull();
  api.on("GET /api/projects", () =>
    json({ projects: [project("Brownie")], archived: [], everyone: { blocked: false } }),
  );
  await userEvent.click(screen.getByRole("button", { name: "Retry" }));
  await rows(2);
  expect(screen.queryByText("Couldn't load projects")).toBeNull();
});

test("the list says nothing about files that can't be reached or need repair", async () => {
  const api = serve([]);
  api.on("GET /api/projects", () =>
    json({
      projects: [project("Brownie", { blocked: true })],
      archived: [],
      everyone: { blocked: true },
    }),
  );
  renderApp("/projects", alice);
  await rows(2);
  expect(document.body).not.toHaveTextContent(/repair|reach|access/i);
});

test("a long name is there whole, and in the row's tooltip", async () => {
  const name = "abcdefghij".repeat(4);
  serve([project(name)]);
  renderApp("/projects", alice);
  const [, row] = await rows(2);
  expect(within(row as HTMLElement).getByTitle(name)).toHaveTextContent(name);
});

test("a direction-changing character in a name or description shows as a visible token", async () => {
  serve([project("web\u202Egpj", { description: "one\u2066two" })]);
  renderApp("/projects", alice);
  const [, row] = await rows(2);
  expect(row).toHaveTextContent("web⟨U+202E⟩gpj");
  expect(row).toHaveTextContent("one⟨U+2066⟩two");
  expect(row?.textContent).not.toMatch(/[\u202E\u2066]/);
});
