import type { AgentSummary, Project, Projects } from "@brownie/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { projectsKey } from "@/features/projects/api";
import { AgentDetails } from "@/features/session/agent-details";
import { useStopCrons } from "@/features/session/stop-crons";
import { sessionQueryOptions } from "@/lib/session";
import { json, mockApi } from "@/test/mock-api";
import { refFor } from "@/test/refs";
import { alice } from "@/test/render-app";
import { agentSummary } from "@/test/session-fixtures";

afterEach(() => vi.unstubAllGlobals());

const project = (name: string, agents: string[], over: Partial<Project> = {}): Project => ({
  id: name,
  name,
  folder: name.toLowerCase(),
  description: "",
  agents: agents.map((h) => ({ ref: refFor(h), sessions: 0, spawned: 0, host: false })),
  hostAccess: false,
  blocked: false,
  createdBy: null,
  createdAt: "2026-12-10T10:00:00.000Z",
  archived: null,
  deletion: null,
  ...over,
});
const listOf = (...projects: Project[]): Projects => ({
  projects,
  archived: [],
  everyone: { blocked: false },
});
/** `n` projects of @dev, named so that the list's order is their number's. */
const many = (n: number) =>
  listOf(
    ...Array.from({ length: n }, (_, i) => project(`p${String(i + 1).padStart(2, "0")}`, ["dev"])),
  );

const under = (a: AgentSummary) => ({
  reportsTo: { kind: "agent" as const, ref: a.ref, handle: a.handle },
});
const dev = agentSummary({ handle: "dev" });
const session = agentSummary({ handle: "dev-x", kind: "session", ...under(dev) });
const spawned = agentSummary({ handle: "scout", kind: "ephemeral", ...under(session) });

function Harness({ agent }: { agent: AgentSummary }) {
  return <AgentDetails agent={agent} stop={useStopCrons(agent)} />;
}

function setup(
  o: {
    agent?: AgentSummary;
    agents?: AgentSummary[];
    projects?: Projects | (() => Response | Promise<Response>);
    /** Nobody signed in as a person, who alone may configure. */
    notAPerson?: boolean;
  } = {},
) {
  const agent = o.agent ?? dev;
  const given = o.projects ?? listOf(project("Brownie", ["dev"]));
  const state = { projects: typeof given === "function" ? listOf() : given };
  const api = mockApi({
    "GET /api/projects": typeof given === "function" ? given : () => json(state.projects),
    "GET /api/agents?": () => json({ agents: o.agents ?? [dev, session, spawned], running: 0 }),
  });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(sessionQueryOptions.queryKey, o.notAPerson ? null : alice);
  qc.setQueryData(["agents", "exclude"], o.agents ?? [dev, session, spawned]);
  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <Harness agent={agent} />
        </TooltipProvider>
      </QueryClientProvider>
    ),
  });
  const stub = (path: string) =>
    createRoute({ getParentRoute: () => root, path, component: () => null });
  const router = createRouter({
    routeTree: root.addChildren([
      stub("/projects/$id/$"),
      stub("/agents/$ref/chat"),
      stub("/agents/$ref/config"),
      stub("/agents/$ref/usage"),
      stub("/agents/$ref/sessions"),
      stub("/agents/$ref/browser"),
    ]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  render(<RouterProvider router={router} />);
  return { api, qc, state };
}

const heading = () => screen.queryByRole("heading", { name: "Projects" });
const section = async () =>
  (await screen.findByRole("heading", { name: "Projects" })).parentElement as HTMLElement;
const rows = (el: HTMLElement) => within(el).queryAllByRole("listitem");
/** The panel is drawn and nothing is being read any more. */
async function settled(qc: QueryClient) {
  await screen.findByRole("heading", { name: "Agent details" });
  await waitFor(() => expect(qc.isFetching()).toBe(0));
}

test("directly after Org: a link row per project of the agent, in the list's order", async () => {
  setup({
    projects: listOf(
      project("Brownie", ["dev"]),
      project("Other", ["gus"]),
      project("mindmount", ["gus", "dev"]),
    ),
  });
  const s = await section();
  expect(rows(s).map((r) => r.textContent)).toEqual(["Brownie", "mindmount"]);
  const link = within(s).getByRole("link", { name: "Brownie" });
  expect(link.getAttribute("href")).toBe("/projects/Brownie");
  expect(link.querySelector("svg")?.getAttribute("class")).toContain("size-3.5");
  expect(s.previousElementSibling?.querySelector("h3")?.textContent).toBe("Org");
});

test("on touch each row is 40px, with no gap between rows", async () => {
  setup();
  const link = await screen.findByRole("link", { name: "Brownie" });
  expect(link).toHaveClass("pointer-coarse:min-h-10");
  expect(link.closest("ul")).toHaveClass("pointer-coarse:gap-0");
});

test("a 40-character name is one line, cut at its end, with the whole name in its title", async () => {
  const name = "An-unbroken-project-name-of-forty-chars!";
  setup({ projects: listOf(project(name, ["dev"])) });
  const text = within(await section()).getByTitle(name);
  expect(name).toHaveLength(40);
  expect(text.className).toContain("truncate");
  expect(text.className).toContain("min-w-0");
  expect(text.closest("li")?.className).toContain("min-w-0");
});

test("a name's hidden characters are shown", async () => {
  setup({ projects: listOf(project("a\u202Eb", ["dev"])) });
  const text = within(await section()).getByTitle("a⟨U+202E⟩b");
  expect(text.textContent).toBe("a⟨U+202E⟩b");
});

test("ten projects are all listed, with nothing after them", async () => {
  setup({ projects: many(10) });
  const s = await section();
  expect(rows(s)).toHaveLength(10);
  expect(within(s).queryByText(/more/)).toBeNull();
});

test("of eleven, ten are listed and 'and 1 more' opens Configure's Identity", async () => {
  setup({ projects: many(11) });
  const s = await section();
  expect(rows(s)).toHaveLength(10);
  expect(within(s).queryByRole("link", { name: "p11" })).toBeNull();
  const more = within(s).getByRole("link", { name: "and 1 more" });
  expect(more).toHaveClass("pointer-coarse:min-h-12");
  expect(more.getAttribute("href")).toBe(`/agents/${dev.ref}/config?section=identity`);
});

test("for someone who can't configure the agent, 'and 1 more' is plain text", async () => {
  setup({ projects: many(11), notAPerson: true });
  const s = await section();
  expect(within(s).getByText("and 1 more").closest("a")).toBeNull();
});

test.each([
  ["a session", session],
  ["an agent spawned by a session", spawned],
])("%s: one row, 'Same as @dev', linking to that agent", async (_case, agent) => {
  setup({ agent, projects: listOf(project("Brownie", ["dev"]), project("mindmount", ["dev"])) });
  const s = await section();
  const link = within(s).getByRole("link", { name: "@dev" });
  expect(link.getAttribute("href")).toBe(`/agents/${dev.ref}/chat`);
  expect(link.parentElement?.textContent).toBe("Same as @dev");
  expect(within(s).getAllByRole("link")).toHaveLength(1);
});

const chief = agentSummary({ handle: "cos", chiefOfStaff: true });
const ended = "2026-12-20T10:00:00.000Z";

test.each<[string, AgentSummary, AgentSummary[]?]>([
  ["an agent without projects", agentSummary({ handle: "gus" })],
  ["a Chief of Staff", chief, [chief]],
  [
    "a Chief of Staff's session",
    agentSummary({ handle: "s", kind: "session", ...under(chief) }),
    [chief],
  ],
  [
    "what a Chief of Staff spawned",
    agentSummary({ handle: "w", kind: "ephemeral", ...under(chief) }),
    [chief],
  ],
  [
    "a terminated agent",
    agentSummary({ handle: "dev", status: "terminated", terminatedAt: ended }),
  ],
  ["an archived agent", agentSummary({ handle: "dev", archivedAt: ended })],
  ["an ended session", { ...session, archivedAt: ended }],
  ["a spawned agent whose parent isn't in the list", spawned, [dev, spawned]],
])("no section for %s", async (_case, agent, agents) => {
  const { qc } = setup({
    agent,
    agents,
    // The Chief of Staff is listed on it, so only its kind hides the section.
    projects: listOf(project("Brownie", ["dev", "cos"])),
  });
  await settled(qc);
  expect(heading()).toBeNull();
});

test("no section for a session whose agent has no project", async () => {
  const { qc } = setup({ agent: session, projects: listOf(project("Brownie", ["gus"])) });
  await settled(qc);
  expect(heading()).toBeNull();
});

test("no section while the list loads", async () => {
  setup({ projects: () => new Promise<Response>(() => {}) });
  await screen.findByRole("heading", { name: "Org" });
  expect(heading()).toBeNull();
});

test("no section when the list can't be loaded", async () => {
  const { qc } = setup({
    projects: () => json({ error: { code: "internal", message: "no" } }, 500),
  });
  await settled(qc);
  expect(heading()).toBeNull();
});

test("a list that can no longer be read keeps the rows it had", async () => {
  const { api, qc } = setup();
  await section();
  api.on("GET /api/projects", () => json({ error: { code: "internal", message: "no" } }, 500));
  await act(() => qc.invalidateQueries({ queryKey: projectsKey }));
  await waitFor(() => expect(qc.getQueryState(projectsKey)?.status).toBe("error"));
  expect(rows(await section())).toHaveLength(1);
});

// `projects_changed` refetches everything under the projects' key.
test("a removal elsewhere takes the row away, and the last one takes the section", async () => {
  const { qc, state } = setup({
    projects: listOf(project("Brownie", ["dev"]), project("mindmount", ["dev"])),
  });
  expect(rows(await section())).toHaveLength(2);
  state.projects = listOf(project("Brownie", []), project("mindmount", ["dev"]));
  await act(() => qc.invalidateQueries({ queryKey: projectsKey }));
  await waitFor(async () => expect(rows(await section())).toHaveLength(1));
  state.projects = listOf(project("Brownie", []), project("mindmount", []));
  await act(() => qc.invalidateQueries({ queryKey: projectsKey }));
  await waitFor(() => expect(heading()).toBeNull());
});
