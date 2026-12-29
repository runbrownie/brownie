import type { AgentSummary, Project, ProjectAgent } from "@brownie/shared";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeEach, expect, test, vi } from "vitest";
import type { WsOptions } from "@/lib/ws";
import { clearToasts, toastTimersDone } from "@/test/clear-toasts";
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
import { agentSummary, dockerRunner, hostRunner } from "@/test/session-fixtures";
import { resetAgentChanges } from "./agent-changes";

afterAll(toastTimersDone);

const ws = vi.hoisted(() => ({ onMessage: undefined as WsOptions["onMessage"] | undefined }));
vi.mock("@/lib/ws", () => ({
  connectWs: (o: WsOptions) => {
    ws.onMessage = o.onMessage;
    return { close() {}, status: () => "open", send: () => true };
  },
}));
vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));

const originalMatchMedia = window.matchMedia;
beforeEach(() => {
  localStorage.clear();
  resetAgentChanges();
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

const LONG = "a-handle-of-forty-characters-with-no-end";
const AGENTS: AgentSummary[] = ["ada", "dev", "gus", "penny", LONG].map((handle) =>
  agentSummary({
    handle,
    displayName: handle.charAt(0).toUpperCase() + handle.slice(1),
    runner: handle === "gus" ? hostRunner : dockerRunner,
  }),
);
const assigned = (handle: string, over: Partial<ProjectAgent> = {}): ProjectAgent => ({
  ref: refFor(handle),
  sessions: 0,
  spawned: 0,
  host: false,
  ...over,
});
const project = (over: Partial<Project> = {}): Project => ({
  id: "p1",
  name: "Brownie",
  folder: "brownie",
  description: "",
  agents: ["ada", "dev", "penny"].map((h) => assigned(h)),
  hostAccess: false,
  blocked: false,
  createdBy: null,
  createdAt: "2026-12-10T10:00:00.000Z",
  archived: null,
  deletion: null,
  ...over,
});

const refusal = (status: number, code: string, message: string) =>
  json({ error: { code, message } }, status);
const REPAIR =
  "The folder shared/brownie needs repair on the drive. The server log says what's wrong.";

/** The project `p1`. A change of its agents stays on its way until the test answers it. */
function serve(over: Partial<Project> = {}, routes: Record<string, Handler> = {}) {
  const state = { project: project(over) };
  const waiting = new Map<string, (r: Response | Promise<Response>) => void>();
  const change =
    (method: string, handle: string): Handler =>
    () =>
      new Promise((resolve) => waiting.set(`${method} ${handle}`, resolve));
  const changes = Object.fromEntries(
    AGENTS.flatMap(({ handle, ref }) =>
      ["PUT", "DELETE"].map((method) => [
        `${method} /api/projects/p1/agents/${ref}`,
        change(method, handle),
      ]),
    ),
  );
  const api = mockApi({
    "GET /api/projects": () => json({ projects: [], archived: [], everyone: { blocked: false } }),
    "GET /api/projects/last-changes": () => json({ changes: {} }),
    "GET /api/projects/p1": () => json(state.project),
    "GET /api/projects/p1/files?as=list": () => json(listing("", [entry("plan.md", "file")])),
    "GET /api/projects/p1/files?as=file": () => json(folderFile("")),
    "GET /api/principals": () => json({ principals: [] }),
    "GET /api/agents?": () => json({ agents: AGENTS, more: false, running: { count: 0 } }),
    ...changes,
    ...routes,
  });
  /** Answers the request `method` made for this agent. */
  const answer = async (method: "PUT" | "DELETE", handle: string, response: Response) => {
    const key = `${method} ${handle}`;
    await waitFor(() => expect(waiting.has(key)).toBe(true));
    await act(async () => {
      waiting.get(key)?.(response);
      waiting.delete(key);
    });
  };
  return {
    state,
    api,
    answer,
    /** The connection drops before the server's answer to this add arrives. */
    async lost(handle: string) {
      const key = `PUT ${handle}`;
      await waitFor(() => expect(waiting.has(key)).toBe(true));
      await act(async () => {
        waiting.get(key)?.(Promise.reject(new TypeError("Failed to fetch")));
        waiting.delete(key);
      });
    },
    /** The server removes the agent, and says so. */
    async removed(handle: string) {
      state.project = {
        ...state.project,
        agents: state.project.agents.filter((a) => a.ref !== refFor(handle)),
      };
      await answer("DELETE", handle, json(state.project));
    },
    async added(handle: string) {
      state.project = { ...state.project, agents: [...state.project.agents, assigned(handle)] };
      await answer("PUT", handle, json(state.project));
    },
    sent: () =>
      api.calls
        .filter((c) => c.url.includes("/agents/"))
        .map(
          (c) =>
            `${c.method} ${AGENTS.find((a) => c.url === `/api/projects/p1/agents/${a.ref}`)?.handle}`,
        ),
  };
}

type Mode = (typeof PANEL_MODES)[number];
const toggle = () => screen.getByRole("button", { name: "Project details", hidden: true });
const isMode = (mode: string) => waitFor(() => expect(panelMode()).toBe(mode));
const section = () =>
  within(projectPanel() as HTMLElement).getByRole("region", { name: /^Agents · \d+$/ });
const rows = () => within(section()).queryAllByRole("listitem");
const names = () => rows().map((r) => r.dataset.agent);
const row = (handle: string) =>
  rows().find((r) => r.dataset.agent === refFor(handle)) as HTMLElement;
const refs = (...handles: string[]) => handles.map(refFor);
/** The line that says which agents are still being added. */
const addingLine = () => within(section()).queryByText(/^Adding @/);
/** What the sticky block says of the adds that failed. */
const failedLine = () => {
  const lines = section().querySelectorAll<HTMLElement>("[data-failed-add]");
  expect(lines.length).toBeLessThan(2);
  return lines[0] ?? null;
};
/** Why adds failed, in the lines above the rows. */
const reasons = () =>
  [...section().querySelectorAll("[data-failed-reason]")].map((el) => el.textContent);
const cross = (handle: string) =>
  within(section()).getByRole("button", { name: `Remove @${handle} from Brownie` });
const addButton = () => within(section()).getByRole("button", { name: "Add agents" });
const option = (handle: string) => screen.getByRole("option", { name: new RegExp(`@${handle}`) });
const said = () =>
  within(section())
    .getAllByRole("status")
    .map((s) => s.textContent)
    .join("");
const toast = () => document.querySelector("[data-sonner-toast]") as HTMLElement;
const changedByOthers = () => act(() => ws.onMessage?.({ type: "projects_changed", ids: ["p1"] }));

async function visit(mode: Mode = "column") {
  layoutProjectPage(PANEL_WIDTH[mode]);
  const app = renderApp("/projects/p1", alice);
  await screen.findByRole("button", { name: "Refresh" });
  await userEvent.click(toggle());
  await isMode(mode);
  await within(section()).findAllByText(/^@ada$|^No agents yet/);
  return app;
}
const remove = (handle: string) => userEvent.click(cross(handle));
async function pick(handle: string) {
  if (!screen.queryByRole("listbox")) await userEvent.click(addButton());
  await userEvent.click(await screen.findByRole("option", { name: new RegExp(`@${handle}`) }));
}
async function closeList() {
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
}

test("a row has the agent's name and handle, and what it brings along only when there is any", async () => {
  serve({
    agents: [
      assigned("ada"),
      assigned("dev", { sessions: 2, spawned: 1 }),
      assigned("gus", { host: true, sessions: 1 }),
      assigned("penny", { spawned: 3 }),
    ],
  });
  await visit();
  expect(within(section()).getByRole("heading", { level: 3 })).toHaveTextContent("Agents · 4");
  expect(row("ada")).toHaveTextContent(/^Ada@ada$/);
  expect(row("dev")).toHaveTextContent("@dev · with 2 sessions and 1 spawned agent");
  expect(row("gus")).toHaveTextContent("@gus · with 1 session");
  expect(row("gus")).toHaveTextContent(/full access/);
  expect(row("penny")).toHaveTextContent("@penny · with 3 spawned agents");
  expect(row("penny")).not.toHaveTextContent(/full access/);
});

test("the repair line comes first, then the Host line, then the agents", async () => {
  serve({ blocked: true, hostAccess: true });
  await visit();
  const repair = within(section()).getByText(
    "The folder shared/brownie needs repair on the drive. Until then, these agents may not have access.",
  );
  const host = within(section()).getByText(
    "Some agents with access run on a Host runner. Other agents on that machine can open these files too.",
  );
  const follows = (a: Element, b: Element) =>
    Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
  expect(follows(addButton(), repair)).toBe(true);
  expect(follows(repair, host)).toBe(true);
  expect(follows(host, row("ada"))).toBe(true);
  expect(within(section()).getAllByRole("img", { name: "Warning" })).toHaveLength(2);
});

test("neither line shows on a project that is fine", async () => {
  serve();
  await visit();
  expect(section()).not.toHaveTextContent(/needs repair|Host runner/);
});

test("a project without agents says who can open the files", async () => {
  serve({ agents: [] });
  await visit();
  expect(
    within(section()).getByText(
      "No agents yet. Only people and Chiefs of Staff can open the files.",
    ),
  ).toBeInTheDocument();
  expect(rows()).toEqual([]);
});

test("How access works is closed, and holds its three lines", async () => {
  serve();
  await visit();
  const summary = within(section()).getByText("How access works");
  const details = summary.closest("details") as HTMLDetailsElement;
  expect(details.open).toBe(false);
  await userEvent.click(summary);
  expect(details.open).toBe(true);
  expect([...details.querySelectorAll("p")].map((p) => p.textContent)).toEqual([
    "People and Chiefs of Staff can open and edit every project.",
    "An assigned agent's spawned agents and sessions have the same access as it does, and follow it.",
    "An agent's manager can't open the files, unless it is assigned too. It can still read its reports' sessions.",
  ]);
});

test.each([
  ["dev", "Stops its access now. What it wrote stays."],
  ["gus", "Tells it not to open these files any more. What it wrote stays."],
])("the ✕ of @%s says what removing does", async (handle, words) => {
  serve({ agents: [assigned("ada"), assigned("dev"), assigned("gus", { host: true })] });
  await visit();
  act(() => cross(handle).focus());
  expect(await screen.findByRole("tooltip")).toHaveTextContent(words);
});

test("a row leaves only once the server has answered, with a toast whose Undo adds the agent back", async () => {
  const s = serve();
  await visit();
  await remove("dev");
  const button = within(row("dev")).getByRole("button");
  expect(button).toHaveAttribute("aria-disabled", "true");
  expect(button).toHaveAttribute("aria-busy", "true");
  expect(names()).toEqual(refs("ada", "dev", "penny"));
  expect(toast()).toBeNull();
  // Its control is held while its change runs.
  await userEvent.click(button);
  expect(s.sent()).toEqual(["DELETE dev"]);

  await s.removed("dev");
  await waitFor(() => expect(names()).toEqual(refs("ada", "penny")));
  expect(await screen.findByText("Removed @dev from Brownie")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "2 agents" })).toBeInTheDocument();

  await userEvent.click(within(toast()).getByRole("button", { name: "Undo" }));
  await waitFor(() => expect(s.sent()).toEqual(["DELETE dev", "PUT dev"]));
  expect(names()).toEqual(refs("ada", "penny"));
  await s.added("dev");
  await waitFor(() => expect(names()).toContain(refFor("dev")));
});

test("the ✕ is never offered again between the answer and the row leaving", async () => {
  const s = serve();
  await visit();
  await remove("dev");
  const button = within(row("dev")).getByRole("button");
  const states: (string | null)[] = [];
  const seen = new MutationObserver(() => {
    if (button.isConnected) states.push(button.getAttribute("aria-disabled"));
  });
  seen.observe(section(), { subtree: true, childList: true, attributes: true });
  await s.removed("dev");
  await waitFor(() => expect(names()).toEqual(refs("ada", "penny")));
  seen.disconnect();
  expect(states.filter((x) => x !== "true")).toEqual([]);
});

test.each([
  ["the next ✕", ["ada", "dev", "penny"], "dev", "penny"],
  ["the previous ✕ after the last one", ["ada", "dev"], "dev", "ada"],
  ["Add when none is left", ["ada"], "ada", null],
])("after a removal the focus goes to %s", async (_, agents, gone, next) => {
  const s = serve({ agents: agents.map((h) => assigned(h)) });
  await visit();
  await remove(gone);
  expect(within(row(gone)).getByRole("button")).toHaveFocus();
  await s.removed(gone);
  await waitFor(() => expect(next === null ? addButton() : cross(next)).toHaveFocus());
});

const tooltip = () => screen.queryByRole("tooltip");
test("the ✕ that gets the focus after a removal shows no tooltip, until the person moves to it", async () => {
  const s = serve();
  await visit();
  act(() => cross("dev").focus());
  expect(tooltip()).not.toBeNull();
  await userEvent.keyboard("{Enter}");
  await s.removed("dev");
  await waitFor(() => expect(cross("penny")).toHaveFocus());
  expect(tooltip()).toBeNull();
  await userEvent.tab({ shift: true });
  expect(cross("ada")).toHaveFocus();
  expect(tooltip()).not.toBeNull();
});

test.each(["the mouse", "the keyboard"])(
  "the ✕ that gets the focus back after an Undo with %s shows no tooltip, until the person moves to it",
  async (how) => {
    const s = serve();
    await visit();
    act(() => cross("dev").focus());
    await userEvent.keyboard("{Enter}");
    await s.removed("dev");
    await screen.findByText("Removed @dev from Brownie");
    await waitFor(() => expect(cross("penny")).toHaveFocus());
    const undo = within(toast()).getByRole("button", { name: "Undo" });
    if (how === "the mouse") await userEvent.click(undo);
    else {
      act(() => undo.focus());
      await userEvent.keyboard("{Enter}");
    }
    await waitFor(() => expect(s.sent()).toContain("PUT dev"));
    await s.added("dev");
    await waitFor(() => expect(toast()).toBeNull());
    await waitFor(() => expect(cross("penny")).toHaveFocus());
    expect(tooltip()).toBeNull();
    await userEvent.tab();
    await userEvent.tab({ shift: true });
    expect(cross("penny")).toHaveFocus();
    expect(tooltip()).not.toBeNull();
  },
);

test("on touch, a focused ✕ shows no tooltip", async () => {
  serve();
  await visit();
  const media = window.matchMedia;
  window.matchMedia = ((query: string) =>
    query.includes("pointer: coarse")
      ? { ...media(query), matches: true }
      : media(query)) as typeof window.matchMedia;
  act(() => cross("dev").focus());
  expect(cross("dev")).toHaveFocus();
  expect(tooltip()).toBeNull();
});

test.each([
  ["ada", "gus", ["dev", "gus", "penny", LONG], "gus"],
  ["gus", "ada", ["ada", "dev", "penny", LONG], "penny"],
])(
  "overlapping removals answered @%s first, then @%s, leave the right rows, and the focus on the ✕ after the row that had it",
  async (first, second, between, focused) => {
    const s = serve({ agents: ["ada", "dev", "gus", "penny", LONG].map((h) => assigned(h)) });
    await visit();
    await remove("ada");
    await remove("gus");
    await s.removed(first);
    await waitFor(() => expect(names()).toEqual(refs(...between)));
    expect(cross(focused)).toHaveFocus();
    expect(cross(second)).toHaveAttribute("aria-busy", "true");
    await s.removed(second);
    await waitFor(() => expect(names()).toEqual(refs("dev", "penny", LONG)));
    expect(cross("penny")).toHaveFocus();
  },
);

test("the ✕ is held until the agent's handle is known", async () => {
  let answerAgents: (r: Response) => void = () => {};
  const s = serve(
    {},
    { "GET /api/agents?": () => new Promise((resolve) => (answerAgents = resolve)) },
  );
  layoutProjectPage(PANEL_WIDTH.column);
  renderApp("/projects/p1", alice);
  await screen.findByRole("button", { name: "Refresh" });
  await userEvent.click(toggle());
  await waitFor(() => expect(names()).toEqual(refs("ada", "dev", "penny")));
  const button = within(row("dev")).getByRole("button");
  expect(button).toHaveAttribute("aria-disabled", "true");
  await userEvent.click(button);
  expect(s.sent()).toEqual([]);

  await act(async () => answerAgents(json({ agents: AGENTS, more: false, running: { count: 0 } })));
  await waitFor(() => expect(cross("dev")).toHaveAttribute("aria-disabled", "false"));
  await remove("dev");
  await s.removed("dev");
  expect(await screen.findByText("Removed @dev from Brownie")).toBeInTheDocument();
});

test("a removal leaves the focus where the person moved it", async () => {
  const s = serve();
  await visit();
  await remove("dev");
  act(() => toggle().focus());
  await s.removed("dev");
  await waitFor(() => expect(names()).toEqual(refs("ada", "penny")));
  expect(toggle()).toHaveFocus();
});

const FAILED_REMOVALS = [
  [503, "project_drive_failed", "Couldn't remove @dev. Try again."],
  [409, "project_blocked", `Couldn't remove @dev, so it may still have access. ${REPAIR}`],
  [409, "project_blocked", `Couldn't remove @dev. ${REPAIR}`],
] as const;

test.each(FAILED_REMOVALS)(
  "a removal the server refuses keeps the row, with the server's words in it (%i %s)",
  async (status, code, message) => {
    const s = serve();
    await visit();
    await remove("dev");
    await s.answer("DELETE", "dev", refusal(status, code, message));
    expect(await within(row("dev")).findByRole("alert")).toHaveTextContent(message);
    expect(cross("dev")).toHaveAttribute("aria-disabled", "false");
    expect(cross("dev")).toHaveFocus();
    expect(toast()).toBeNull();
    // Another try takes the message away.
    await remove("dev");
    expect(within(row("dev")).getByRole("alert")).toBeEmptyDOMElement();
    await s.removed("dev");
    await waitFor(() => expect(names()).toEqual(refs("ada", "penny")));
  },
);

test.each([
  [refusal(404, "agent_not_found", "No agent has this ref."), "No agent has this ref."],
  [refusal(500, "internal", "boom"), "Try again."],
])("another failed removal says what failed, then why: %#", async (response, reason) => {
  const s = serve();
  await visit();
  await remove("dev");
  await s.answer("DELETE", "dev", response);
  expect(await within(row("dev")).findByRole("alert")).toHaveTextContent(
    `Couldn't remove @dev. ${reason}`,
  );
});

const LEAVE = [
  ["the panel was closed", async () => userEvent.click(toggle())],
  [
    "the page was left",
    async (router: ReturnType<typeof renderApp>["router"]) => {
      await act(() => router.navigate({ to: "/projects" }));
    },
  ],
] as const;

test.each(LEAVE)("a removal that lands after %s is a toast with Undo", async (_, leave) => {
  const s = serve();
  const { router } = await visit();
  await remove("dev");
  await leave(router);
  await s.removed("dev");
  expect(await screen.findByText("Removed @dev from Brownie")).toBeInTheDocument();
  await userEvent.click(within(toast()).getByRole("button", { name: "Undo" }));
  await waitFor(() => expect(s.sent()).toEqual(["DELETE dev", "PUT dev"]));
});

test.each(LEAVE)("a removal that fails after %s is a toast that stays", async (_, leave) => {
  const s = serve();
  const { router } = await visit();
  await remove("dev");
  await leave(router);
  await s.answer("DELETE", "dev", refusal(...FAILED_REMOVALS[1]));
  expect(await screen.findByText(FAILED_REMOVALS[1][2])).toBeInTheDocument();
  expect(within(toast()).getByRole("button", { name: "Close" })).toBeInTheDocument();
});

test("a removal that fails once its row is gone is a toast that stays", async () => {
  const s = serve();
  await visit();
  await remove("dev");
  s.state.project = project({ agents: [assigned("ada"), assigned("penny")] });
  changedByOthers();
  await waitFor(() => expect(names()).toEqual(refs("ada", "penny")));
  await s.answer("DELETE", "dev", refusal(...FAILED_REMOVALS[0]));
  expect(await screen.findByText("Couldn't remove @dev. Try again.")).toBeInTheDocument();
  expect(within(toast()).getByRole("button", { name: "Close" })).toBeInTheDocument();
});

test("a removal still shows on its way when the page is opened again", async () => {
  const s = serve();
  const { router } = await visit();
  await remove("dev");
  await act(() => router.navigate({ to: "/projects" }));
  await act(() => router.navigate({ to: "/projects/$id/$", params: { id: "p1", _splat: "" } }));
  // The column remembers that it was open.
  await isMode("column");
  expect(within(row("dev")).getByRole("button")).toHaveAttribute("aria-disabled", "true");
  await s.answer("DELETE", "dev", refusal(...FAILED_REMOVALS[0]));
  expect(await within(row("dev")).findByRole("alert")).toHaveTextContent(FAILED_REMOVALS[0][2]);
});

test("two removals can overlap, and an older answer brings no row back", async () => {
  const s = serve();
  await visit();
  await remove("ada");
  await remove("dev");
  expect(s.sent()).toEqual(["DELETE ada", "DELETE dev"]);
  // The server removed @ada first: its answer still has @dev, and arrives last.
  const first = json(project({ agents: [assigned("dev"), assigned("penny")] }));
  s.state.project = project({ agents: [assigned("penny")] });
  await s.answer("DELETE", "dev", json(s.state.project));
  await waitFor(() => expect(names()).not.toContain(refFor("dev")));
  await s.answer("DELETE", "ada", first);
  await waitFor(() => expect(names()).toEqual(refs("penny")));
  expect(await screen.findByText("Removed @ada from Brownie")).toBeInTheDocument();
  expect(screen.getByText("Removed @dev from Brownie")).toBeInTheDocument();
});

test("a change by others during a removal keeps the row on its way, and an older list never brings it back", async () => {
  const reads: ((r: Response) => void)[] = [];
  const s = serve();
  await visit();
  await remove("dev");
  s.api.on("GET /api/projects/p1", () => new Promise((resolve) => reads.push(resolve)));
  changedByOthers();
  await waitFor(() => expect(reads).toHaveLength(1));
  await act(async () => reads[0]?.(json(project({ name: "Cocoa" }))));
  expect(await screen.findByRole("heading", { level: 1, name: "Cocoa" })).toBeInTheDocument();
  expect(within(row("dev")).getByRole("button")).toHaveAttribute("aria-disabled", "true");

  // Another read is on its way when the removal lands.
  s.state.project = project({ name: "Cocoa" });
  changedByOthers();
  await waitFor(() => expect(reads).toHaveLength(2));
  await s.removed("dev");
  await waitFor(() => expect(names()).toEqual(refs("ada", "penny")));
  await act(async () => reads[1]?.(json(project({ name: "Cocoa" }))));
  expect(names()).toEqual(refs("ada", "penny"));
  expect(await screen.findByText("Removed @dev from Cocoa")).toBeInTheDocument();
});

test("a change that takes 10 s shows its time", async () => {
  serve();
  await visit();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  fireEvent.click(cross("dev"));
  act(() => void vi.advanceTimersByTime(9_000));
  expect(row("dev")).not.toHaveTextContent(/\ds/);
  act(() => void vi.advanceTimersByTime(1_000));
  expect(row("dev")).toHaveTextContent("10s");
});

test("a picked agent is being added until the server answers, and only then Added", async () => {
  const s = serve();
  await visit();
  await pick("gus");
  expect(option("gus")).toHaveTextContent("Adding…");
  expect(option("gus")).toHaveAttribute("aria-disabled", "true");
  expect(option("gus")).not.toHaveTextContent("Added");
  expect(said()).toBe("");
  expect(names()).not.toContain(refFor("gus"));

  await s.added("gus");
  await waitFor(() => expect(option("gus")).toHaveTextContent("Added"));
  expect(option("gus")).not.toHaveTextContent("Adding…");
  expect(said()).toBe("Added Gus");
  expect(names()).toContain(refFor("gus"));
  expect(toast()).toBeNull();
});

/** Others assign @long while the add of @gus is on its way, and what is read by then has both. */
async function readWithTheAdd(s: ReturnType<typeof serve>) {
  s.state.project = project({ agents: [...project().agents, assigned("gus"), assigned(LONG)] });
  changedByOthers();
  await waitFor(() => expect(names()).toContain(refFor(LONG)));
}
const heading = () => within(section()).getByRole("heading", { level: 3, hidden: true });
const countButton = (text: string) => screen.queryByRole("button", { name: text, hidden: true });

test("an agent that is read while its add is on its way has no row and isn't counted before the answer", async () => {
  const s = serve();
  await visit();
  await pick("gus");
  await readWithTheAdd(s);
  expect(names()).toEqual(refs("ada", "dev", "penny", LONG));
  expect(heading()).toHaveTextContent("Agents · 4");
  expect(countButton("4 agents")).toBeInTheDocument();
  expect(option("gus")).toHaveTextContent("Adding…");
  expect(option("gus")).not.toHaveTextContent("Added");

  await s.answer("PUT", "gus", json(s.state.project));
  await waitFor(() => expect(option("gus")).toHaveTextContent("Added"));
  expect(names()).toContain(refFor("gus"));
  expect(heading()).toHaveTextContent("Agents · 5");
  expect(countButton("5 agents")).toBeInTheDocument();
});

test("an add that fails after its agent was read leaves no row, until a new read has the agent", async () => {
  const reads: ((r: Response) => void)[] = [];
  const s = serve();
  await visit();
  await pick("gus");
  await readWithTheAdd(s);
  const withGus = s.state.project;
  s.api.on("GET /api/projects/p1", () => new Promise((resolve) => reads.push(resolve)));
  // Another read is on its way when the add fails.
  changedByOthers();
  await waitFor(() => expect(reads).toHaveLength(1));
  await s.answer("PUT", "gus", refusal(...FAILED_ADD));
  await waitFor(() => expect(option("gus")).toHaveAccessibleDescription(FAILED_ADD[2]));
  await waitFor(() => expect(reads).toHaveLength(2));
  await act(async () => reads[0]?.(json(withGus)));
  expect(option("gus")).not.toHaveTextContent("Added");
  expect(option("gus")).toHaveAccessibleDescription(FAILED_ADD[2]);
  expect(names()).toEqual(refs("ada", "dev", "penny", LONG));
  expect(countButton("4 agents")).toBeInTheDocument();

  // The server couldn't take it back.
  await act(async () => reads[1]?.(json(withGus)));
  await waitFor(() => expect(names()).toContain(refFor("gus")));
  expect(countButton("5 agents")).toBeInTheDocument();
});

test.each([
  ["Adding", "PUT", "gus"],
  ["Removing", "DELETE", "dev"],
] as const)(
  "%s an agent after somebody archived the project says so, and turns the page",
  async (_, method, handle) => {
    const { state, answer } = serve();
    await visit();
    await (method === "PUT" ? pick : remove)(handle);
    state.project = project({ archived: { at: "2026-12-20T10:00:00.000Z", by: null } });
    await answer(method, handle, refusal(404, "project_not_found", "Project not found."));
    expect(await screen.findByRole("button", { name: "Restore" })).toBeInTheDocument();
    const why = "This project was archived.";
    if (method === "PUT") {
      expect(failedLine()).toHaveAttribute("title", `Couldn't add @gus. ${why}`);
      expect(reasons()).toEqual([why]);
    } else expect(row("dev")).toHaveTextContent(`Couldn't remove @dev. ${why}`);
  },
);

test("an add whose answer is lost shows as added when the project has the agent", async () => {
  const s = serve();
  await visit();
  await pick("gus");
  await closeList();
  s.state.project = project({ agents: [...project().agents, assigned("gus")] });
  await s.lost("gus");
  await waitFor(() => expect(names()).toEqual(refs("ada", "dev", "penny", "gus")));
  expect(heading()).toHaveTextContent("Agents · 4");
  expect(said()).toBe("Added Gus");
  expect(section().querySelector("[data-failed-add]")).toBeNull();
  expect(toast()).toBeNull();
});

test("an add whose answer is lost has failed when the project doesn't have the agent", async () => {
  const s = serve();
  await visit();
  await pick("gus");
  await closeList();
  await s.lost("gus");
  await waitFor(() =>
    expect(section().querySelector("[data-failed-add]")).toHaveTextContent(
      "Couldn't add @gus. Try again.",
    ),
  );
  expect(names()).toEqual(refs("ada", "dev", "penny"));
});

test("an add whose answer is lost keeps the agent that was read, when the project can't be read again", async () => {
  const s = serve();
  await visit();
  await pick("gus");
  await readWithTheAdd(s);
  await closeList();
  expect(names()).not.toContain(refFor("gus"));
  s.api.on("GET /api/projects/p1", () => Promise.reject(new TypeError("Failed to fetch")));
  await s.lost("gus");
  await waitFor(() => expect(names()).toContain(refFor("gus")));
  expect(heading()).toHaveTextContent("Agents · 5");
});

test("an Undo whose answer is lost says nothing when the project has the agent", async () => {
  const s = serve();
  await visit();
  await remove("dev");
  await s.removed("dev");
  await screen.findByText("Removed @dev from Brownie");
  await userEvent.click(within(toast()).getByRole("button", { name: "Undo" }));
  s.state.project = project();
  await s.lost("dev");
  await waitFor(() => expect(names()).toEqual(refs("ada", "dev", "penny")));
  expect(screen.queryByText(/^Couldn't add/)).toBeNull();
});

test("the list of projects doesn't count an agent whose add is on its way, or failed", async () => {
  const reads: ((r: Response) => void)[] = [];
  const s = serve();
  const { router } = await visit();
  await pick("gus");
  await userEvent.keyboard("{Escape}");
  s.state.project = project({ agents: [...project().agents, assigned("gus")] });
  s.api.on("GET /api/projects", () =>
    json({ projects: [s.state.project], archived: [], everyone: { blocked: false } }),
  );
  await act(() => router.navigate({ to: "/projects" }));
  const list = await screen.findByRole("list", { name: "Projects" });
  await waitFor(() => expect(list).toHaveTextContent(/Brownie.*3 agents/));
  s.api.on("GET /api/projects", () => new Promise((resolve) => reads.push(resolve)));
  await s.answer("PUT", "gus", refusal(...FAILED_ADD));
  await waitFor(() => expect(reads).toHaveLength(1));
  expect(list).toHaveTextContent(/Brownie.*3 agents/);
});

test("agents can be added one after another without waiting", async () => {
  const s = serve({ agents: [assigned("ada")] });
  await visit();
  await pick("dev");
  await pick("gus");
  expect(s.sent()).toEqual(["PUT dev", "PUT gus"]);
  // Answers in the other order, each as the project was then.
  await s.answer(
    "PUT",
    "gus",
    json(project({ agents: ["ada", "dev", "gus"].map((h) => assigned(h)) })),
  );
  s.state.project = project({ agents: ["ada", "dev", "gus"].map((h) => assigned(h)) });
  await s.answer("PUT", "dev", json(project({ agents: ["ada", "dev"].map((h) => assigned(h)) })));
  await waitFor(() => expect(names()).toEqual(refs("ada", "dev", "gus")));
});

const FAILED_ADD = [503, "project_drive_failed", "Couldn't add @gus. Try again."] as const;

test("a failed add shows on its option while the list is open, and picking it again retries", async () => {
  const s = serve();
  await visit();
  await pick("gus");
  await s.answer("PUT", "gus", refusal(...FAILED_ADD));
  await waitFor(() => expect(option("gus")).toHaveAccessibleDescription(FAILED_ADD[2]));
  expect(said()).toBe(FAILED_ADD[2]);
  expect(section().querySelector("[data-failed-add]")).toBeNull();
  expect(names()).not.toContain(refFor("gus"));
  await pick("gus");
  expect(s.sent()).toEqual(["PUT gus", "PUT gus"]);
  expect(said()).toBe("");
  await s.added("gus");
  await waitFor(() => expect(said()).toBe("Added Gus"));
});

test("an earlier failure stays on its option while others are added", async () => {
  const s = serve();
  await visit();
  await pick("gus");
  await s.answer("PUT", "gus", refusal(...FAILED_ADD));
  await waitFor(() => expect(option("gus")).toHaveAccessibleDescription(FAILED_ADD[2]));
  await pick(LONG);
  expect(option("gus")).toHaveAccessibleDescription(FAILED_ADD[2]);
});

test("a failed add is in the sticky block once the list is closed, until the next add", async () => {
  const s = serve();
  await visit();
  await pick("gus");
  await s.answer("PUT", "gus", refusal(...FAILED_ADD));
  await waitFor(() => expect(said()).toBe(FAILED_ADD[2]));
  expect(failedLine()).toBeNull();
  await closeList();
  expect(panelMode()).toBe("column");
  const line = failedLine() as HTMLElement;
  expect(line).toHaveTextContent(/^Couldn't add @gus\. Try again\.$/);
  expect(line).toHaveAttribute("title", FAILED_ADD[2]);
  expect(line.closest(".sticky")).toContainElement(heading());
  // Nothing in it is cut: what doesn't fit wraps.
  expect(line.querySelector(".truncate")).toBeNull();
  expect(within(line).queryByRole("status")).toBeNull();
  expect(reasons()).toEqual([]);
  expect(said()).toBe(FAILED_ADD[2]);
  await pick(LONG);
  await closeList();
  expect(failedLine()).toBeNull();
});

test("the reason an add failed is in full above the rows, and the sticky line says only what failed", async () => {
  const s = serve();
  await visit();
  await pick("gus");
  await closeList();
  await s.answer("PUT", "gus", refusal(409, "project_blocked", `Couldn't add @gus. ${REPAIR}`));
  await waitFor(() => expect(failedLine()).toHaveTextContent(/^Couldn't add @gus\.$/));
  expect(failedLine()).toHaveAttribute("title", `Couldn't add @gus. ${REPAIR}`);
  expect(reasons()).toEqual([REPAIR]);
  const reason = within(section()).getByText(REPAIR);
  expect(reason.closest(".sticky, .truncate")).toBeNull();
  expect(said()).toBe(`Couldn't add @gus. ${REPAIR}`);
  await pick(LONG);
  await closeList();
  expect(failedLine()).toBeNull();
  expect(reasons()).toEqual([]);
});

const ARCHIVED = "@gus is archived. Restore it first.";
test("a reason that doesn't say what failed is shown the same way", async () => {
  const s = serve();
  await visit();
  await pick("gus");
  await closeList();
  await s.answer("PUT", "gus", refusal(409, "agent_archived", ARCHIVED));
  await waitFor(() => expect(failedLine()).toHaveTextContent(/^Couldn't add @gus\.$/));
  expect(reasons()).toEqual([ARCHIVED]);
  expect(said()).toBe(`Couldn't add @gus. ${ARCHIVED}`);
});

test("several failed adds fold into one line, whose title names them all", async () => {
  const s = serve({ agents: [] });
  await visit();
  for (const handle of ["dev", "penny", "gus"]) await pick(handle);
  await closeList();
  for (const handle of ["dev", "penny", "gus"]) {
    await s.answer("PUT", handle, refusal(500, "internal", "boom"));
  }
  await waitFor(() =>
    expect(failedLine()).toHaveTextContent(/^Couldn't add @dev and 2 more\. Try again\.$/),
  );
  expect(failedLine()).toHaveAttribute(
    "title",
    "Couldn't add @dev. Try again. Couldn't add @penny. Try again. Couldn't add @gus. Try again.",
  );
  expect(reasons()).toEqual([]);
});

const KIND = "Only persistent agents can be assigned.";
test("with several failed adds every reason is there, with the agent it belongs to", async () => {
  const s = serve({ agents: [] });
  await visit();
  for (const handle of ["dev", "penny", "gus", LONG]) await pick(handle);
  await closeList();
  await s.answer("PUT", "dev", refusal(409, "project_blocked", `Couldn't add @dev. ${REPAIR}`));
  await s.answer("PUT", "penny", refusal(500, "internal", "boom"));
  await s.answer("PUT", "gus", refusal(409, "agent_archived", ARCHIVED));
  await s.answer("PUT", LONG, refusal(422, "project_agent_kind", KIND));
  await waitFor(() => expect(failedLine()).toHaveTextContent(/^Couldn't add @dev and 3 more\.$/));
  // One that begins with its agent doesn't name it twice.
  expect(reasons()).toEqual([`@dev: ${REPAIR}`, ARCHIVED, `@${LONG}: ${KIND}`]);
});

test.each(PANEL_MODES)(
  "closing the list in a %s scrolls to an add that is on its way, and nothing scrolls after that",
  async (mode) => {
    const s = serve();
    await visit(mode);
    const scroll = vi.mocked(Element.prototype.scrollIntoView);
    await pick("gus");
    await pick(LONG);
    scroll.mockClear();
    await closeList();
    const to = () => scroll.mock.contexts.filter((el) => section().contains(el as Node));
    expect(to()).toHaveLength(1);
    expect(to()[0]).toContainElement(addingLine());
    expect(scroll).toHaveBeenCalledWith({ block: "nearest" });
    await s.answer("PUT", "gus", refusal(409, "project_blocked", `Couldn't add @gus. ${REPAIR}`));
    await waitFor(() => expect(reasons()).toEqual([REPAIR]));
    await s.added(LONG);
    await waitFor(() => expect(names()).toContain(refFor(LONG)));
    expect(to()).toHaveLength(1);
  },
);

test.each(PANEL_MODES)(
  "in a %s, what is scrolled to stays clear of the sticky block, which has a line under it while content is under it",
  async (mode) => {
    const s = serve();
    await visit(mode);
    const block = section().querySelector(".sticky") as HTMLElement;
    const box = block.closest("[data-panel-scroll]") as HTMLElement;
    let scrolled = 0;
    section().getBoundingClientRect = () => new DOMRect(0, 100 - scrolled, 320, 400);
    block.getBoundingClientRect = () => new DOMRect(0, 100, 320, failedLine() ? 62 : 40);
    fireEvent.scroll(box);
    expect(box.style.scrollPaddingTop).toBe("40px");
    // The section, and what is in the block itself, may be at the very top.
    expect(getComputedStyle(section()).getPropertyValue("--own-block")).toBe("-40px");
    expect(block).toHaveClass("border-transparent");
    scrolled = 30;
    fireEvent.scroll(box);
    expect(block).not.toHaveClass("border-transparent");
    await pick("gus");
    await closeList();
    await s.answer("PUT", "gus", refusal(...FAILED_ADD));
    await waitFor(() => expect(failedLine()).not.toBeNull());
    expect(box.style.scrollPaddingTop).toBe("62px");
    scrolled = 0;
    fireEvent.scroll(box);
    expect(block).toHaveClass("border-transparent");
  },
);

test("closing the list scrolls to a reason, else to the sticky line, and nowhere when nothing is left to tell", async () => {
  const s = serve();
  await visit();
  const scroll = vi.mocked(Element.prototype.scrollIntoView);
  const to = () => scroll.mock.contexts.filter((el) => section().contains(el as Node));
  await pick("gus");
  await s.answer("PUT", "gus", refusal(409, "project_blocked", `Couldn't add @gus. ${REPAIR}`));
  await waitFor(() => expect(said()).toContain(REPAIR));
  scroll.mockClear();
  await closeList();
  expect(to()).toHaveLength(1);
  expect(to()[0]).toHaveTextContent(REPAIR);

  await pick("gus");
  await s.answer("PUT", "gus", refusal(...FAILED_ADD));
  await waitFor(() => expect(said()).toBe(FAILED_ADD[2]));
  scroll.mockClear();
  await closeList();
  expect(to()).toEqual([failedLine()]);

  await pick("gus");
  await s.added("gus");
  await waitFor(() => expect(said()).toBe("Added Gus"));
  scroll.mockClear();
  await closeList();
  expect(to()).toEqual([]);
});

test.each(LEAVE)("a failed add after %s is a toast that stays", async (_, leave) => {
  const s = serve();
  const { router } = await visit();
  await pick("gus");
  await userEvent.keyboard("{Escape}");
  await leave(router);
  await s.answer("PUT", "gus", refusal(...FAILED_ADD));
  expect(await screen.findByText(FAILED_ADD[2])).toBeInTheDocument();
  expect(within(toast()).getByRole("button", { name: "Close" })).toBeInTheDocument();
});

test.each([
  ["last", ["dev", "gus"]],
  ["first", ["gus", "dev"]],
])(
  "of two overlapping adds the second fails, answered %s: only the first has a row",
  async (_, order) => {
    const s = serve({ agents: [assigned("ada")] });
    await visit();
    await pick("dev");
    await pick("gus");
    await closeList();
    for (const handle of order) {
      if (handle === "dev") await s.added("dev");
      else await s.answer("PUT", "gus", refusal(...FAILED_ADD));
    }
    await waitFor(() => expect(names()).toEqual(refs("ada", "dev")));
    await waitFor(() =>
      expect(section().querySelector("[data-failed-add]")).toHaveTextContent(FAILED_ADD[2]),
    );
    expect(section().querySelectorAll("[data-failed-add]")).toHaveLength(1);
    expect(heading()).toHaveTextContent("Agents · 2");
    expect(addingLine()).toBeNull();
  },
);

test("an agent still being added is a line under the heading once the list is closed, until its row is there", async () => {
  const s = serve();
  await visit();
  await pick("gus");
  expect(addingLine()).toBeNull();
  await closeList();
  expect(addingLine()).toHaveTextContent("Adding @gus…");
  expect(names()).not.toContain(refFor("gus"));
  await s.added("gus");
  await waitFor(() => expect(names()).toContain(refFor("gus")));
  expect(addingLine()).toBeNull();
});

test("several agents being added share one line, which keeps those still on their way", async () => {
  const s = serve({ agents: [] });
  await visit();
  for (const handle of ["dev", "penny", "gus", "ada", LONG]) await pick(handle);
  await closeList();
  expect(addingLine()).toHaveTextContent("Adding @dev, @penny and 3 more…");
  for (const handle of ["dev", "gus", "ada"]) await s.added(handle);
  await waitFor(() => expect(addingLine()).toHaveTextContent(`Adding @penny and @${LONG}…`));
});

test("the failure of an add takes the place of the line that says it is on its way", async () => {
  const s = serve();
  await visit();
  await pick("gus");
  await closeList();
  expect(addingLine()).toHaveTextContent("Adding @gus…");
  await s.answer("PUT", "gus", refusal(...FAILED_ADD));
  await waitFor(() =>
    expect(section().querySelector("[data-failed-add]")).toHaveTextContent(FAILED_ADD[2]),
  );
  expect(addingLine()).toBeNull();
});

test("an Undo on its way says that the agent is being added", async () => {
  const s = serve();
  await visit();
  await remove("dev");
  await s.removed("dev");
  await screen.findByText("Removed @dev from Brownie");
  await userEvent.click(within(toast()).getByRole("button", { name: "Undo" }));
  await waitFor(() => expect(addingLine()).toHaveTextContent("Adding @dev…"));
  await s.added("dev");
  await waitFor(() => expect(names()).toContain(refFor("dev")));
  expect(addingLine()).toBeNull();
});

test("an add that takes 10 s shows its time under the heading, and only its words are announced", async () => {
  serve();
  await visit();
  await userEvent.click(addButton());
  const gus = await screen.findByRole("option", { name: /@gus/ });
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  fireEvent.click(gus);
  fireEvent.keyDown(document.activeElement as Element, { key: "Escape" });
  expect(addingLine()).toHaveTextContent("Adding @gus…");
  const announced: string[] = [];
  const heard = new MutationObserver(() => announced.push(said()));
  for (const region of within(section()).getAllByRole("status")) {
    heard.observe(region, { subtree: true, childList: true, characterData: true });
  }
  act(() => void vi.advanceTimersByTime(9_000));
  expect(section()).not.toHaveTextContent(/\ds/);
  act(() => void vi.advanceTimersByTime(1_000));
  expect(section()).toHaveTextContent(/Adding @gus….*10s/);
  act(() => void vi.advanceTimersByTime(1_000));
  expect(section()).toHaveTextContent(/Adding @gus….*11s/);
  await act(async () => {});
  heard.disconnect();
  expect(announced).toEqual([]);
  expect(said()).toBe("Adding @gus…");
});

test.each(LEAVE)("an add on its way still shows when %s and opened again", async (_, leave) => {
  serve();
  const { router } = await visit();
  await pick("gus");
  await closeList();
  await leave(router);
  if (router.state.location.pathname === "/projects") {
    await act(() => router.navigate({ to: "/projects/$id/$", params: { id: "p1", _splat: "" } }));
  } else {
    await isMode("closed");
    await userEvent.click(toggle());
  }
  await isMode("column");
  expect(addingLine()).toHaveTextContent("Adding @gus…");
});

test("a failed Undo says that the agent couldn't be added", async () => {
  const s = serve();
  await visit();
  await remove("dev");
  await s.removed("dev");
  await screen.findByText("Removed @dev from Brownie");
  await userEvent.click(within(toast()).getByRole("button", { name: "Undo" }));
  await s.answer("PUT", "dev", refusal(500, "internal", "boom"));
  const text = await screen.findByText("Couldn't add @dev. Try again.");
  const failed = text.closest("[data-sonner-toast]") as HTMLElement;
  expect(within(failed).getByRole("button", { name: "Close" })).toBeInTheDocument();
  expect(names()).toEqual(refs("ada", "penny"));
});

test("an Undo pressed while the agent is being removed again says that it couldn't be added", async () => {
  const s = serve();
  await visit();
  await remove("dev");
  await s.removed("dev");
  const undo = within(
    (await screen.findByText("Removed @dev from Brownie")).closest(
      "[data-sonner-toast]",
    ) as HTMLElement,
  ).getByRole("button", { name: "Undo" });
  // Others add it again, and it is removed once more.
  s.state.project = project();
  changedByOthers();
  await waitFor(() => expect(names()).toContain(refFor("dev")));
  await remove("dev");
  await userEvent.click(undo);
  const text = await screen.findByText("Couldn't add @dev. Try again.");
  const failed = text.closest("[data-sonner-toast]") as HTMLElement;
  expect(within(failed).getByRole("button", { name: "Close" })).toBeInTheDocument();
  expect(s.sent()).toEqual(["DELETE dev", "DELETE dev"]);
  // The removal goes on.
  expect(cross("dev")).toHaveAttribute("aria-busy", "true");
});

test("a failed Undo keeps the row of an agent that others had added by then", async () => {
  const s = serve();
  await visit();
  await remove("dev");
  await s.removed("dev");
  await screen.findByText("Removed @dev from Brownie");
  s.state.project = project();
  changedByOthers();
  await waitFor(() => expect(names()).toContain(refFor("dev")));
  s.api.on("GET /api/projects/p1", () => new Promise(() => {}));
  await userEvent.click(within(toast()).getByRole("button", { name: "Undo" }));
  await waitFor(() => expect(s.sent()).toEqual(["DELETE dev", "PUT dev"]));
  expect(names()).toEqual(refs("ada", "dev", "penny"));
  await s.answer("PUT", "dev", refusal(500, "internal", "boom"));
  await screen.findByText("Couldn't add @dev. Try again.");
  expect(names()).toEqual(refs("ada", "dev", "penny"));
});

test.each([
  ["lands after", false],
  ["landed before", true],
])("an add that %s the panel closed isn't said when it opens again", async (_, before) => {
  const s = serve();
  await visit();
  await pick("gus");
  await userEvent.keyboard("{Escape}");
  if (before) {
    await s.added("gus");
    await waitFor(() => expect(said()).toBe("Added Gus"));
  }
  await userEvent.click(toggle());
  await isMode("closed");
  if (!before) await s.added("gus");
  await screen.findByRole("button", { name: "4 agents" });
  await userEvent.click(toggle());
  await isMode("column");
  expect(names()).toContain(refFor("gus"));
  expect(said()).toBe("");
});

test("an add that lands after the page was left isn't said on return", async () => {
  const s = serve();
  const { router } = await visit();
  await pick("gus");
  await userEvent.keyboard("{Escape}");
  await act(() => router.navigate({ to: "/projects" }));
  await s.added("gus");
  await act(() => router.navigate({ to: "/projects/$id/$", params: { id: "p1", _splat: "" } }));
  await isMode("column");
  await waitFor(() => expect(names()).toContain(refFor("gus")));
  expect(said()).toBe("");
});

test.each([
  ["lands", () => json(project({ agents: [] }))],
  ["fails", () => refusal(...FAILED_REMOVALS[0])],
])("a removal that %s after a sign-out tells nobody", async (_, response) => {
  const s = serve();
  await visit();
  await remove("dev");
  act(() => resetAgentChanges());
  await s.answer("DELETE", "dev", response());
  await waitFor(() => expect(cross("dev")).toHaveAttribute("aria-disabled", "false"));
  expect(toast()).toBeNull();
  expect(within(row("dev")).getByRole("alert")).toBeEmptyDOMElement();
});

test("a 40-character handle breaks anywhere, in its row and in its messages", async () => {
  const s = serve({ agents: [assigned("ada"), assigned(LONG)] });
  await visit("drawer");
  expect(
    within(row(LONG)).getByText(`@${LONG}`).closest("[class*='overflow-wrap:anywhere']"),
  ).not.toBeNull();
  await remove(LONG);
  const message = `Couldn't remove @${LONG}. Try again.`;
  await s.answer("DELETE", LONG, refusal(503, "project_drive_failed", message));
  const text = await within(row(LONG)).findByText(message);
  expect(text.closest("[class*='overflow-wrap:anywhere']")).not.toBeNull();
});

/** The New project toast's link, and the one an action row in a chat has. */
const LINKS = ["/projects/p1/?details=agents", "/projects/p1?details=agents"];
test.each(PANEL_MODES.flatMap((mode) => LINKS.map((link) => [link, mode] as const)))(
  "%s opens a %s on Agents once, and leaves the address",
  async (link, mode) => {
    layoutProjectPage(PANEL_WIDTH[mode]);
    serve();
    const { router } = renderApp("/projects", alice);
    await screen.findByRole("heading", { level: 1, name: "Projects" });
    act(() => router.history.push(link));
    await isMode(mode);
    await waitFor(() =>
      expect(within(section()).getByRole("heading", { name: "Agents · 3" })).toHaveFocus(),
    );
    await waitFor(() => expect(router.state.location.searchStr).toBe(""));
    expect(router.state.location.pathname).toMatch(/^\/projects\/p1\/?$/);

    act(() => router.history.back());
    await waitFor(() => expect(router.state.location.pathname).toBe("/projects"));
    act(() => router.history.forward());
    await screen.findByRole("heading", { level: 1, name: "Brownie", hidden: true });
    await waitFor(() => expect(router.state.status).toBe("idle"));
    // Only the column remembers that it was open; nothing asks for the Agents again.
    await isMode(mode === "column" ? "column" : "closed");
    expect(document.activeElement?.textContent).not.toBe("Agents · 3");
  },
);

test("the link opens the panel on a project's page that is already shown", async () => {
  serve();
  layoutProjectPage(PANEL_WIDTH.column);
  const { router } = renderApp("/projects/p1", alice);
  await screen.findByRole("button", { name: "Refresh" });
  for (let time = 0; time < 2; time++) {
    act(() => router.history.push(LINKS[0] as string));
    await isMode("column");
    await waitFor(() => expect(within(section()).getByRole("heading", { level: 3 })).toHaveFocus());
    await waitFor(() => expect(router.state.location.searchStr).toBe(""));
    await userEvent.click(toggle());
    await isMode("closed");
  }
});
