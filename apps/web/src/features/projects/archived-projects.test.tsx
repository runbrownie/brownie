import type { Project } from "@brownie/shared";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeEach, expect, test, vi } from "vitest";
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

const NONE_YET = "No projects yet. A project is a group of agents with a shared folder.";
const THIS_YEAR = new Date().getFullYear();
const DEC_20 = new Date(THIS_YEAR, 11, 20, 12).toISOString();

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
  project(name, { archived: { at: DEC_20, by: null }, ...over });
const olds = (count: number) => Array.from({ length: count }, (_, i) => old(`Old${i + 1}`));

function serve(projects: Project[], archived: Project[]) {
  return mockApi({
    "GET /api/projects": () => json({ projects, archived, everyone: { blocked: false } }),
    "GET /api/projects/last-changes": () => json({ changes: {} }),
  });
}

const group = (count: number) => screen.findByRole("list", { name: `Archived · ${count}` });
const links = (list: HTMLElement) => within(list).queryAllByRole("link");
const names = (list: HTMLElement) => links(list).map((l) => l.querySelector("bdi")?.textContent);

test("with nothing archived there is no Archived group", async () => {
  serve([project("Brownie")], []);
  renderApp("/projects", alice);
  await screen.findByRole("link", { name: /^Brownie/ });
  expect(screen.queryByText(/^Archived/)).toBeNull();
});

test("an archived project is under Archived, with its day and its agents in place of its description", async () => {
  serve([project("Brownie")], [old("Launch", { description: "Launch plan.", agents: agents(6) })]);
  renderApp("/projects", alice);
  const list = await group(1);
  const [row] = links(list);
  expect(row).toHaveAttribute("href", expect.stringMatching(/^\/projects\/id-Launch\/?$/));
  expect(row?.querySelector("[data-slot=summary]")?.textContent).toBe(
    "Archived 20 Dec\u00a0· 6 agents",
  );
  expect(row).not.toHaveTextContent("Launch plan.");
  // No time slot: empty, it would wrap to a blank line on a narrow screen.
  expect(row?.querySelector("[data-slot=last-change]")).toBeNull();
  expect(names(screen.getByRole("list", { name: "Projects" }))).not.toContain("Launch");
});

test("five rows show in the order the server sent them, with no button for more", async () => {
  serve([], olds(5).reverse());
  renderApp("/projects", alice);
  expect(names(await group(5))).toEqual(["Old5", "Old4", "Old3", "Old2", "Old1"]);
  expect(screen.queryByRole("button", { name: /^Show all/ })).toBeNull();
});

test("from the sixth, Show all shows the rest", async () => {
  serve([], olds(6));
  renderApp("/projects", alice);
  const list = await group(6);
  expect(links(list)).toHaveLength(5);
  await userEvent.click(screen.getByRole("button", { name: "Show all 6" }));
  expect(links(list)).toHaveLength(6);
  // The first of those it brought.
  expect(links(list)[5]).toHaveFocus();
  expect(screen.queryByRole("button", { name: /^Show all/ })).toBeNull();
});

test("with projects only in Archived, no line says there are none", async () => {
  serve([], olds(1));
  renderApp("/projects", alice);
  await group(1);
  expect(screen.queryByText(NONE_YET)).toBeNull();
});

test("archived projects count towards the search, which filters both groups and drops an empty one", async () => {
  serve(
    [project("Mobile"), project("Atlas")],
    [...olds(5), old("Mob tools", { description: "Kept." })],
  );
  renderApp("/projects", alice);
  await group(6);
  const search = screen.getByRole("searchbox", { name: "Search projects" });
  await userEvent.type(search, "mob");
  await waitFor(async () => expect(names(await group(1))).toEqual(["Mob tools"]));
  expect(names(screen.getByRole("list", { name: "Projects" }))).toEqual(["Everyone", "Mobile"]);

  await userEvent.clear(search);
  await userEvent.type(search, "atl");
  expect(screen.queryByText(/^Archived/)).toBeNull();

  await userEvent.clear(search);
  await userEvent.type(search, "kept");
  expect(names(await group(1))).toEqual(["Mob tools"]);
  expect(screen.queryByText(/^No projects match/)).toBeNull();

  await userEvent.clear(search);
  await userEvent.type(search, "zzz");
  expect(screen.getByText("No projects match “zzz”.")).toBeInTheDocument();
  expect(screen.queryByText(/^Archived/)).toBeNull();
});

test("a long name is there whole, and an archived name shows its hidden characters", async () => {
  const long = "abcdefghij".repeat(4);
  serve([], [old(long), old("web\u202Egpj")]);
  renderApp("/projects", alice);
  const list = await group(2);
  expect(within(list).getByTitle(long)).toHaveTextContent(long);
  expect(names(list)[1]).toBe("web⟨U+202E⟩gpj");
});
