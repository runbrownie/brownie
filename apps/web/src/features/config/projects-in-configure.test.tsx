import {
  type AgentConfigResponse,
  type AgentSummary,
  type ConfigureAgentBody,
  type ConfigureAgentResponse,
  IDENTITY_NOT_SAVED,
  type Project,
  REST_NOT_SAVED,
} from "@brownie/shared";
import { act, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { clearDraft } from "@/features/sheets/drafts";
import { closeSheet, openSheet } from "@/features/sheets/sheet-store";
import { clearToasts } from "@/test/clear-toasts";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { type Handler, json, type MockApi, mockApi } from "@/test/mock-api";
import { refFor } from "@/test/refs";
import { alice, renderApp } from "@/test/render-app";
import {
  agentSummary,
  detail,
  dockerRunner,
  hostRunner,
  runnersBody,
} from "@/test/session-fixtures";
import { useConfigDirty } from "./dirty-store";

vi.mock("@/components/code-editor/code-editor", () =>
  Promise.reject(new Error("Failed to fetch dynamically imported module")),
);
vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
const ws = vi.hoisted(() => ({ onMessage: undefined as ((m: unknown) => void) | undefined }));
vi.mock("@/lib/ws", () => ({
  connectWs: (opts: { onMessage?: (m: unknown) => void }) => {
    ws.onMessage = opts.onMessage;
    return { close() {}, status: () => "open", send: () => true };
  },
}));

const DEV = refFor("dev");
const YAML = "runner: this-machine-docker\nmodel: sonnet\n";
const file = (content: string | null, hash: string | null) => ({ content, hash });
const project = (id: string, refs: string[] = [], over: Partial<Project> = {}): Project => ({
  id,
  name: id[0]?.toUpperCase() + id.slice(1),
  folder: id,
  description: "",
  agents: refs.map((ref) => ({ ref, sessions: 0, spawned: 0, host: false })),
  hostAccess: false,
  blocked: false,
  createdBy: null,
  createdAt: "2026-12-10T10:00:00.000Z",
  archived: null,
  deletion: null,
  ...over,
});

let agent: Partial<AgentSummary>;
let agents: AgentSummary[];
let config: AgentConfigResponse;
/** What the server has. */
let projects: Project[];
let put: Handler;
let api: MockApi;

/** The server's store takes the change, as a save does. */
function store({ projects: change }: ConfigureAgentBody) {
  const changed: Project[] = [];
  projects = projects.map((p) => {
    const add = change?.add.includes(p.id);
    if (!add && !change?.remove.includes(p.id)) return p;
    const others = p.agents.filter((a) => a.ref !== DEV);
    const next = {
      ...p,
      agents: add ? [...others, { ref: DEV, sessions: 0, spawned: 0, host: false }] : others,
    };
    changed.push(next);
    return next;
  });
  return changed;
}
/** Saves everything it is sent, and answers with it. */
const saveAll = (body: ConfigureAgentBody, over: Partial<ConfigureAgentResponse> = {}) => {
  const changed = store(body);
  if (body.files) {
    const files = { ...config.files };
    for (const [f, c] of Object.entries(body.files))
      if (c) files[f as keyof typeof files] = file(c.content, "h2");
    config = { ...config, files };
  }
  if (body.identity) {
    const { version: _v, reportsTo: _r, ...values } = body.identity;
    config = {
      ...config,
      identity: {
        values: { ...config.identity.values, ...(values as object) },
        version: "v2",
      },
    };
    agent = { ...agent, ...(values as object), ref: DEV };
  }
  return {
    agent: agentSummary({ ...agent, ref: DEV }),
    ...(body.files ? { files: config.files } : {}),
    ...(body.identity ? { identity: config.identity } : {}),
    ...(body.projects ? { projects: changed } : {}),
    saved: {
      projects: body.projects !== undefined,
      identity: body.identity !== undefined,
      files: body.files !== undefined,
    },
    restart: { self: false, reports: 0 },
    ...over,
  } satisfies ConfigureAgentResponse;
};
const refusal = (status: number, code: string, message: string) => () =>
  json({ error: { code, message } }, status);

beforeEach(() => {
  localStorage.clear();
  fakeMatchMedia.install(false);
  clearDraft("new-project");
  agent = {
    ref: DEV,
    handle: "dev",
    displayName: "Dev",
    status: "hibernated",
    runner: dockerRunner,
  };
  agents = [];
  config = {
    host: { sysbox: "present", defaultImage: "ghcr.io/runbrownie/brownie/base:main" },
    files: {
      "agent.yaml": file(YAML, "h1"),
      "persona.md": file("", "h1"),
      "settings.json": file(null, null),
      "mcp.json": file(null, null),
      "codex.toml": file(null, null),
      "antigravity.json": file(null, null),
    },
    issues: [],
    identity: {
      values: {
        displayName: "Dev",
        handle: "dev",
        description: "",
        reportsTo: { kind: "human", ref: refFor("or"), handle: "or" },
        color: null,
      },
      version: "v1",
    },
    effective: null,
    status: null,
    changes: [],
    bundledSkills: [],
    capabilities: null,
    spawnedFrom: null,
  };
  projects = [project("brownie", [DEV]), project("mindmount"), project("radar")];
  put = (b) => json(saveAll(b as ConfigureAgentBody));
  api = mockApi({
    [`GET /api/agents/${DEV}`]: () => json(detail(agent)),
    [`GET /api/agents/${DEV}/config`]: () => json(config),
    [`PUT /api/agents/${DEV}/configure`]: (b, u) => put(b, u),
    "GET /api/agents?": () => json({ agents, more: false, running: { count: 0 } }),
    "GET /api/projects": () => json({ projects, archived: [], everyone: { blocked: false } }),
    "GET /api/projects/last-changes": () => json({ changes: {} }),
    "GET /api/projects/folder?": () => json({ folder: "atlas" }),
    "GET /api/settings/team": () =>
      json({
        warmWindowMinutes: 70,
        loopGuardMessages: 10,
        loopGuardWindowMinutes: 10,
        updatedAt: null,
        updatedBy: null,
      }),
    "GET /api/credentials": () => json({ credentials: [] }),
    "GET /api/runners": () => json(runnersBody()),
  });
});
afterEach(async () => {
  act(() => closeSheet());
  await clearToasts();
  vi.unstubAllGlobals();
});

const puts = () => api.calls.filter((c) => c.method === "PUT");
const reads = () => api.calls.filter((c) => c.method === "GET" && c.url === "/api/projects");
const bar = () => screen.queryByRole("region", { name: "Save" });
const errorLine = () => within(bar() as HTMLElement).getByRole("alert").textContent;
const sectionMark = (name: RegExp) =>
  within(screen.getByRole("navigation", { name: "Sections" })).queryByRole("button", { name });
const yamlUnsaved = () => screen.queryByRole("tab", { name: /agent\.yaml.*unsaved/i });
const saveButton = () => screen.getByRole("button", { name: "Save changes" });
const displayName = () => screen.getByRole("textbox", { name: "Display name" });
const section = () => document.getElementById("identity") as HTMLElement;
const field = () => screen.findByRole("group", { name: "Projects" });
const chips = () =>
  [...section().querySelectorAll("[data-picked]")].map((c) => c.getAttribute("data-picked"));
const drop = (name: string) =>
  userEvent.click(screen.getByRole("button", { name: `Remove ${name}` }));
const projectsChanged = () =>
  act(() => ws.onMessage?.({ type: "projects_changed", ids: ["mindmount"] }));
/** Lets answers that are on their way land. */
const settle = () => act(() => new Promise((r) => setTimeout(r, 20)));

async function open() {
  const app = renderApp(`/agents/${DEV}/config`, alice);
  await screen.findByRole("heading", { level: 2, name: "Identity" });
  return app;
}
async function openField() {
  const app = await open();
  await field();
  return app;
}
async function pick(...names: string[]) {
  await userEvent.click(screen.getByRole("button", { name: "Add projects" }));
  for (const n of names)
    await userEvent.click(await screen.findByRole("option", { name: new RegExp(n) }));
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
}
async function clearModel() {
  await userEvent.click(screen.getByRole("combobox", { name: "Model" }));
  await userEvent.click(await screen.findByRole("option", { name: "Claude Code default" }));
}
/** A save answered by `release`. */
function hold(answer: Handler) {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  put = async (b, u) => {
    await gate;
    return answer(b, u);
  };
  return async () => {
    release();
    await settle();
  };
}

// --- Where it is, and its read-only forms ---

test("Projects comes right after Manager, with the agent's projects as chips", async () => {
  await openField();
  const group = await field();
  const manager = screen.getByRole("combobox", { name: "Manager" }).closest("[data-field]");
  expect(manager?.nextElementSibling).toBe(group);
  expect(chips()).toEqual(["brownie"]);
  expect(within(group).queryByText("Optional")).toBeNull();
  expect(bar()).toBeNull();
});

test("the page doesn't wait for the list, and opens without it when it can't be loaded", async () => {
  let answer: (r: Response) => void = () => {};
  api.on("GET /api/projects", () => new Promise((r) => (answer = r)));
  await open();
  expect(displayName()).toHaveValue("Dev");
  expect(screen.queryByRole("group", { name: "Projects" })).toBeNull();
  await act(async () => answer(json({ error: { code: "internal", message: "x" } }, 500)));
  expect(await within(await field()).findByText("Couldn't load the list.")).toBeInTheDocument();
});

const spawnedBy = () => {
  const dev = agentSummary({ handle: "lead", displayName: "Lead" });
  const session = agentSummary({
    handle: "lead-x",
    kind: "session",
    reportsTo: { kind: "agent", ref: dev.ref, handle: "lead" },
  });
  agent = {
    ...agent,
    kind: "ephemeral",
    reportsTo: { kind: "agent", ref: session.ref, handle: "lead-x" },
  };
  agents = [dev, session, agentSummary(agent)];
};

test("a spawned agent has the projects of the persistent agent above it", async () => {
  spawnedBy();
  await open();
  const link = await within(section()).findByRole("link", { name: "@lead" });
  expect(link).toHaveAttribute("href", `/agents/${refFor("lead")}/chat`);
  expect(link.closest("dd")).toHaveTextContent(/^Same projects as @lead\.$/);
  expect(link.closest("dl")?.querySelector("dt")).toHaveTextContent("Projects");
  expect(screen.queryByRole("button", { name: "Add projects" })).toBeNull();
});

const CHIEF_LINE = "Chiefs of Staff can open every project.";
/** The label of the read-only value that holds `el`. */
const labelOf = (el: HTMLElement) => el.closest("dl")?.querySelector("dt")?.textContent;

test("a Chief of Staff has one line, under Projects", async () => {
  agent = { ...agent, chiefOfStaff: true };
  await open();
  expect(labelOf(await within(section()).findByText(CHIEF_LINE))).toBe("Projects");
  expect(screen.queryByRole("button", { name: "Add projects" })).toBeNull();
});

test("an archived agent has no field, because it has no access", async () => {
  agent = { ...agent, archivedAt: "2026-12-20T10:00:00.000Z" };
  await open();
  await waitFor(() => expect(reads()).toHaveLength(1));
  await settle();
  expect(section()).not.toHaveTextContent(/project/i);
});

test.each([
  ["an agent", () => {}],
  ["a spawned agent", spawnedBy],
  ["a Chief of Staff", () => (agent = { ...agent, chiefOfStaff: true })],
])("without a live project %s has nothing about projects", async (_case, set) => {
  projects = [];
  set();
  await open();
  await waitFor(() => expect(reads()).toHaveLength(1));
  await settle();
  expect(section()).not.toHaveTextContent(/project/i);
});

// --- What is sent ---

test("projects alone are sent alone; the page is dirty, but not for Save as profile", async () => {
  await openField();
  await pick("Mindmount");
  await drop("Brownie");
  expect(chips()).toEqual(["mindmount"]);
  expect(renderHook(() => useConfigDirty(DEV)).result.current).toBe(false);
  const nav = screen.getByRole("navigation", { name: "Sections" });
  expect(within(nav).getByRole("button", { name: /Identity.*unsaved/i })).toBeInTheDocument();
  await userEvent.click(saveButton());
  await waitFor(() => expect(bar()).toHaveTextContent("Saved."));
  expect(puts()[0]?.body).toEqual({ projects: { add: ["mindmount"], remove: ["brownie"] } });
  expect(chips()).toEqual(["mindmount"]);
  expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
});

test("a file and a rename go with the projects in one request", async () => {
  await openField();
  await pick("Mindmount");
  await clearModel();
  await userEvent.type(displayName(), " B");
  await userEvent.click(saveButton());
  await waitFor(() => expect(bar()).toHaveTextContent("Saved."));
  expect(puts().map((c) => c.body)).toEqual([
    {
      identity: { version: "v1", displayName: "Dev B" },
      files: { "agent.yaml": { content: "runner: this-machine-docker\n", baseHash: "h1" } },
      projects: { add: ["mindmount"], remove: [] },
    },
  ]);
});

test("an unchanged field sends no projects, and one put back leaves the page clean", async () => {
  await openField();
  await pick("Mindmount");
  await drop("Mindmount");
  expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  await userEvent.type(displayName(), " B");
  await userEvent.click(saveButton());
  await waitFor(() => expect(puts()).toHaveLength(1));
  expect(puts()[0]?.body).not.toHaveProperty("projects");
});

test("Discard drops the edit", async () => {
  await openField();
  await pick("Mindmount");
  await drop("Brownie");
  await userEvent.click(screen.getByRole("button", { name: "Discard" }));
  expect(chips()).toEqual(["brownie"]);
  expect(bar()).toHaveTextContent("Discarded.");
});

test("⌘S saves projects, and leaving the page with them asks first", async () => {
  const { router } = await openField();
  await pick("Mindmount");
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  // A navigation that is stopped never settles.
  act(() => void router.navigate({ to: "/projects" }));
  await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
  expect(router.state.location.pathname).toBe(`/agents/${DEV}/config`);
  confirm.mockRestore();
  await userEvent.keyboard("{Control>}s{/Control}");
  await waitFor(() => expect(puts()).toHaveLength(1));
  await waitFor(() => expect(bar()).toHaveTextContent("Saved."));
});

test("another person's change while the page is dirty appears, and isn't sent", async () => {
  await openField();
  await pick("Mindmount");
  projects = projects.map((p) => (p.id === "radar" ? project("radar", [DEV]) : p));
  projectsChanged();
  await waitFor(() => expect(chips()).toEqual(["brownie", "mindmount", "radar"]));
  await userEvent.click(saveButton());
  await waitFor(() => expect(puts()).toHaveLength(1));
  expect(puts()[0]?.body).toEqual({ projects: { add: ["mindmount"], remove: [] } });
  await settle();
  expect(chips()).toEqual(["brownie", "mindmount", "radar"]);
});

// --- What comes of a save ---

test("a save keeps its button busy, also when the list has the change before the answer", async () => {
  await openField();
  await pick("Mindmount");
  const release = hold((b) => json(saveAll(b as ConfigureAgentBody)));
  const before = projects;
  await userEvent.click(saveButton());
  projects = [project("brownie", [DEV]), project("mindmount", [DEV]), project("radar")];
  projectsChanged();
  await settle();
  const busy = screen.getByRole("button", { name: "Saving…" });
  expect(busy).toHaveAttribute("aria-busy", "true");
  expect(bar()).toHaveTextContent("@dev gets a note about its projects.");
  projects = before;
  await release();
  expect(bar()).toHaveTextContent("Saved. @dev gets a note about its projects.");
});

test("a read that began during the save doesn't win over its answer", async () => {
  await openField();
  await pick("Mindmount");
  const release = hold((b) => json(saveAll(b as ConfigureAgentBody)));
  await userEvent.click(saveButton());
  const old = json({ projects, archived: [], everyone: { blocked: false } });
  let answerOld: (r: Response) => void = () => {};
  api.on("GET /api/projects", () => new Promise((r) => (answerOld = r)));
  projectsChanged();
  await settle();
  api.on("GET /api/projects", () => new Promise(() => {}));
  await release();
  await act(async () => answerOld(old));
  await settle();
  expect(chips()).toEqual(["brownie", "mindmount"]);
  expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
});

test.each([
  ["left out", undefined],
  ["empty, because nothing needed changing", []],
])(
  "with the answer's projects %s, the chips stay until the list is read again",
  async (_c, answer) => {
    await openField();
    await pick("Mindmount");
    await drop("Brownie");
    put = (b) => {
      const { projects: _p, ...rest } = saveAll(b as ConfigureAgentBody);
      return json({ ...rest, ...(answer ? { projects: answer } : {}) });
    };
    let read: () => void = () => {};
    const gate = new Promise<void>((r) => (read = r));
    api.on("GET /api/projects", async () => {
      await gate;
      return json({ projects, archived: [], everyone: { blocked: false } });
    });
    await userEvent.click(saveButton());
    await waitFor(() => expect(bar()).toHaveTextContent("Saved."));
    await settle();
    expect(chips()).toEqual(["mindmount"]);
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    if (answer) expect(bar()).not.toHaveTextContent("gets a note");
    else expect(bar()).toHaveTextContent("gets a note");
    // Read again, and somebody else took it out since.
    projects = [project("brownie"), project("mindmount"), project("radar", [DEV])];
    read();
    await waitFor(() => expect(chips()).toEqual(["radar"]));
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  },
);

test("a second save before the list is read again keeps what the first one saved", async () => {
  await openField();
  await pick("Mindmount");
  put = (b) => {
    const { projects: _p, ...rest } = saveAll(b as ConfigureAgentBody);
    return json(rest);
  };
  api.on("GET /api/projects", () => new Promise(() => {}));
  await userEvent.click(saveButton());
  await waitFor(() => expect(bar()).toHaveTextContent("Saved."));
  await userEvent.type(displayName(), " B");
  await drop("Brownie");
  await userEvent.click(saveButton());
  await waitFor(() => expect(puts()).toHaveLength(2));
  await waitFor(() => expect(bar()).toHaveTextContent("Saved."));
  expect(puts()[1]?.body).toMatchObject({ projects: { add: [], remove: ["brownie"] } });
  expect(chips()).toEqual(["mindmount"]);
});

test("the projects saved and the rest didn't: the rest is still an edit, and is sent alone next", async () => {
  await openField();
  await pick("Mindmount");
  await clearModel();
  await userEvent.type(displayName(), " B");
  put = (b) =>
    json({
      agent: agentSummary(agent),
      projects: store(b as ConfigureAgentBody),
      saved: { projects: true, identity: false, files: false },
      failed: "rest",
      message: REST_NOT_SAVED,
      restart: { self: false, reports: 0 },
    });
  await userEvent.click(saveButton());
  await waitFor(() => expect(bar()).toHaveTextContent(REST_NOT_SAVED));
  expect(displayName()).toHaveValue("Dev B");
  expect(chips()).toEqual(["brownie", "mindmount"]);
  expect(yamlUnsaved()).toBeInTheDocument();
  expect(sectionMark(/Identity.*unsaved/i)).toBeInTheDocument();
  await userEvent.click(saveButton());
  await waitFor(() => expect(puts()).toHaveLength(2));
  expect(puts()[1]?.body).toEqual({
    identity: { version: "v1", displayName: "Dev B" },
    files: { "agent.yaml": { content: "runner: this-machine-docker\n", baseHash: "h1" } },
  });
});

test("only the identity failed: the projects and the files are saved", async () => {
  await openField();
  await pick("Mindmount");
  await clearModel();
  await userEvent.type(displayName(), " B");
  put = (b) => {
    const { identity: _i, ...body } = b as ConfigureAgentBody;
    return json({ ...saveAll(body), failed: "identity", message: IDENTITY_NOT_SAVED });
  };
  await userEvent.click(saveButton());
  await waitFor(() => expect(bar()).toHaveTextContent(IDENTITY_NOT_SAVED));
  expect(yamlUnsaved()).toBeNull();
  expect(sectionMark(/Identity.*unsaved/i)).toBeInTheDocument();
  await userEvent.click(saveButton());
  await waitFor(() => expect(puts()).toHaveLength(2));
  expect(puts()[1]?.body).toEqual({ identity: { version: "v1", displayName: "Dev B" } });
});

const REPAIR = "Couldn't save. The folder shared/mindmount needs repair on the drive.";
test.each([
  [409, "project_blocked", REPAIR, REPAIR],
  [503, "project_drive_failed", "Couldn't save. Try again.", "Couldn't save. Try again."],
  [404, "project_not_found", "Project not found.", "Couldn't save. Project not found."],
  [404, "agent_not_found", "No agent.", "Couldn't save. Try again."],
  [422, "project_agent_kind", "Not this one.", "Couldn't save. Not this one."],
  [409, "agent_archived", "Unarchive @dev.", "Couldn't save. Unarchive @dev."],
  [500, "internal", "secret detail", "Couldn't save. Try again."],
])(
  "%i %s: the bar says why, everything stays an edit, and the list is read again",
  async (status, code, message, text) => {
    await openField();
    await pick("Mindmount");
    await drop("Brownie");
    put = refusal(status, code, message);
    const read = reads().length;
    await userEvent.click(saveButton());
    await waitFor(() => expect(errorLine()).toBe(text));
    await waitFor(() => expect(reads().length).toBeGreaterThan(read));
    await settle();
    expect(chips()).toEqual(["mindmount"]);
    await userEvent.click(saveButton());
    await waitFor(() => expect(puts()).toHaveLength(2));
    expect(puts()[1]?.body).toEqual({ projects: { add: ["mindmount"], remove: ["brownie"] } });
  },
);

test("a stale save keeps the chips; Reload drops the edit and shows the list as it is", async () => {
  await openField();
  await pick("Mindmount");
  await drop("Brownie");
  put = () => {
    projects = projects.map((p) => (p.id === "radar" ? project("radar", [DEV]) : p));
    return refusal(409, "config_stale", "stale")();
  };
  await userEvent.click(saveButton());
  const reload = await screen.findByRole("button", { name: "Reload" });
  await waitFor(() => expect(chips()).toEqual(["mindmount", "radar"]));
  await userEvent.click(reload);
  await waitFor(() => expect(chips()).toEqual(["brownie", "radar"]));
  expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
});

test("a project that is gone leaves the field with the list, and what else was picked is sent", async () => {
  await openField();
  await pick("Mindmount", "Radar");
  put = () => {
    projects = projects.filter((p) => p.id !== "radar");
    return refusal(404, "project_not_found", "Project not found.")();
  };
  await userEvent.click(saveButton());
  await waitFor(() => expect(chips()).toEqual(["brownie", "mindmount"]));
  await userEvent.click(saveButton());
  await waitFor(() => expect(puts()).toHaveLength(2));
  expect(puts()[1]?.body).toEqual({ projects: { add: ["mindmount"], remove: [] } });
});

test("a change the list showed and that was then undone can be saved again at once", async () => {
  await openField();
  await pick("Mindmount");
  const before = projects;
  const release = hold(refusal(503, "project_drive_failed", "Couldn't save. Try again."));
  await userEvent.click(saveButton());
  projects = [project("brownie", [DEV]), project("mindmount", [DEV]), project("radar")];
  projectsChanged();
  await settle();
  projects = before;
  // The read after the failure hasn't answered.
  api.on("GET /api/projects", () => new Promise(() => {}));
  await release();
  expect(bar()).toHaveTextContent("Couldn't save. Try again.");
  await userEvent.click(saveButton());
  await waitFor(() => expect(puts()).toHaveLength(2));
  expect(puts()[1]?.body).toEqual({ projects: { add: ["mindmount"], remove: [] } });
});

test("a failed save whose change stands shows what the agent has", async () => {
  await openField();
  await pick("Mindmount");
  put = (b) => {
    store(b as ConfigureAgentBody);
    return refusal(500, "internal", "x")();
  };
  await userEvent.click(saveButton());
  await waitFor(() => expect(bar()).toHaveTextContent("Couldn't save. Try again."));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull());
  expect(chips()).toEqual(["brownie", "mindmount"]);
});

test("what is picked and taken out while the save runs is still an edit after it", async () => {
  await openField();
  await pick("Mindmount");
  const release = hold((b) => json(saveAll(b as ConfigureAgentBody)));
  await userEvent.click(saveButton());
  await pick("Radar");
  await drop("Mindmount");
  await release();
  expect(chips()).toEqual(["brownie", "radar"]);
  await userEvent.click(saveButton());
  await waitFor(() => expect(puts()).toHaveLength(2));
  expect(puts()[1]?.body).toEqual({ projects: { add: ["radar"], remove: ["mindmount"] } });
});

test("a saved identity that isn't in the answer is read, and the next edit is sent at its version", async () => {
  await openField();
  await pick("Mindmount");
  await userEvent.type(displayName(), " B");
  put = (b) => {
    const { identity: _i, ...rest } = saveAll(b as ConfigureAgentBody);
    return json(rest);
  };
  await userEvent.click(saveButton());
  await waitFor(() => expect(bar()).toHaveTextContent("Saved."));
  expect(displayName()).toHaveValue("Dev B");
  await userEvent.type(displayName(), "!");
  await userEvent.click(saveButton());
  await waitFor(() => expect(puts()).toHaveLength(2));
  expect(puts()[1]?.body).toEqual({ identity: { version: "v2", displayName: "Dev B!" } });
});

test("a saved identity that can't be read leaves nothing to save", async () => {
  await openField();
  await pick("Mindmount");
  await userEvent.type(displayName(), " B");
  put = (b) => {
    const { identity: _i, ...rest } = saveAll(b as ConfigureAgentBody);
    api.on(`GET /api/agents/${DEV}/config`, () =>
      json({ error: { code: "x", message: "x" } }, 500),
    );
    return json(rest);
  };
  await userEvent.click(saveButton());
  await waitFor(() => expect(bar()).toHaveTextContent("Saved."));
  expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
});

// --- What it says ---

test("a rename with projects names the handle the agent has: the old one before, the new one after", async () => {
  await openField();
  await pick("Mindmount");
  await userEvent.click(screen.getByRole("button", { name: "Change" }));
  const handle = screen.getByRole("textbox", { name: "Handle" });
  await userEvent.clear(handle);
  await userEvent.type(handle, "builder");
  expect(bar()).toHaveTextContent("Applies at next start. @dev gets a note about its projects.");
  await userEvent.click(saveButton());
  await waitFor(() =>
    expect(bar()).toHaveTextContent(
      "Saved. Applies at next start. @builder gets a note about its projects.",
    ),
  );
});

const HOST =
  "@dev runs on a Host runner: other agents on that machine can open these projects' files too.";
test.each([
  ["to Host", dockerRunner, "this-machine-docker", "this-machine-host"],
  ["from Host to Docker", hostRunner, "this-machine-host", "this-machine-docker"],
])("a draft that moves the agent %s shows the Host line", async (_case, runner, from, to) => {
  agent = { ...agent, runner };
  config.files["agent.yaml"] = file(`runner: ${from}\n`, "h1");
  await openField();
  const onHost = runner === hostRunner;
  expect(screen.queryByText(HOST) !== null).toBe(onHost);
  await userEvent.click(screen.getByRole("tab", { name: /agent\.yaml/ }));
  const yaml = await waitFor(() => {
    const t = screen.getByRole("textbox", { name: "agent.yaml" });
    expect(t).toHaveAttribute("aria-labelledby");
    return t;
  });
  await userEvent.clear(yaml);
  await userEvent.type(yaml, `runner: ${to}`);
  await userEvent.click(screen.getByRole("tab", { name: "Configuration" }));
  expect(await screen.findByText(HOST)).toBeInTheDocument();
  if (!onHost) return;
  await pick("Mindmount");
  expect(bar()).toHaveTextContent(/idle\. @dev gets a note about its projects\./);
});

// --- New project… ---

const sheet = () => screen.findByRole("dialog", { name: "New project" });
const sheetGone = () =>
  waitFor(() => expect(screen.queryByRole("dialog", { name: "New project" })).toBeNull());
async function newProject() {
  await userEvent.click(screen.getByRole("button", { name: "Add projects" }));
  await userEvent.click(await screen.findByRole("button", { name: "New project…" }));
  const name = await within(await sheet()).findByRole("textbox", { name: "Name" });
  await waitFor(() => expect(name).toHaveFocus());
  // The popover that closed under the sheet doesn't take the focus back.
  await settle();
  expect(name).toHaveFocus();
  expect(screen.queryByRole("listbox")).toBeNull();
  await userEvent.type(name, "Atlas");
}
const atlas = project("atlas");
const createAtlas = (): Response => {
  projects = [atlas, ...projects];
  return json({ project: atlas, notAdded: [] }, 201);
};

test.each(["a click", "Enter"])(
  "New project… picks the project made with %s, and the focus ends on its chip",
  async (how) => {
    const { router } = await openField();
    api.on("POST /api/projects", createAtlas);
    await newProject();
    // The list is read again only later.
    api.on("GET /api/projects", () => new Promise(() => {}));
    if (how === "Enter") await userEvent.keyboard("{Enter}");
    else await userEvent.click(screen.getByRole("button", { name: "Create project" }));
    await sheetGone();
    expect(chips()).toEqual(["atlas", "brownie"]);
    await waitFor(() => expect(screen.getByRole("button", { name: "Remove Atlas" })).toHaveFocus());
    // The new chip arrives with the tint, and only it.
    expect([...document.querySelectorAll("[data-arrived]")]).toEqual([
      document.querySelector('[data-picked="atlas"]'),
    ]);
    expect(router.state.location.pathname).toBe(`/agents/${DEV}/config`);
    await userEvent.click(saveButton());
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(puts()[0]?.body).toEqual({ projects: { add: ["atlas"], remove: [] } });
  },
);

test("on a phone too, the focus ends on the new project's chip", async () => {
  fakeMatchMedia.install(true);
  await openField();
  api.on("POST /api/projects", createAtlas);
  await userEvent.click(screen.getByRole("button", { name: "Add projects" }));
  await userEvent.click(await screen.findByRole("button", { name: "New project…" }));
  await userEvent.type(
    await within(await sheet()).findByRole("textbox", { name: "Name" }),
    "Atlas",
  );
  const drawer = await sheet();
  await userEvent.click(screen.getByRole("button", { name: "Create project" }));
  await waitFor(() => expect(drawer).toHaveAttribute("data-state", "closed"));
  // jsdom runs no animation, so the drawer's exit ends here.
  const { animationName } = getComputedStyle(drawer);
  const ended = new Event("animationend", { bubbles: true });
  act(() => void drawer.dispatchEvent(Object.assign(ended, { animationName })));
  await sheetGone();
  await waitFor(() => expect(screen.getByRole("button", { name: "Remove Atlas" })).toHaveFocus());
});

test("New project… closed without a project picks nothing, and the focus is on Add again", async () => {
  await openField();
  await newProject();
  await userEvent.keyboard("{Escape}");
  await sheetGone();
  await waitFor(() => expect(screen.getByRole("button", { name: "Add projects" })).toHaveFocus());
  expect(chips()).toEqual(["brownie"]);
  expect(bar()).toBeNull();
});

test("a project made after the sheet was closed is a toast, and isn't picked", async () => {
  const { router } = await openField();
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  api.on("POST /api/projects", async () => {
    await gate;
    return createAtlas();
  });
  await newProject();
  await userEvent.click(screen.getByRole("button", { name: "Create project" }));
  await userEvent.keyboard("{Escape}");
  await sheetGone();
  release();
  expect(await screen.findByText("Created Atlas.")).toBeInTheDocument();
  await settle();
  expect(chips()).toEqual(["brownie"]);
  expect(router.state.location.pathname).toBe(`/agents/${DEV}/config`);
});

test("agents that couldn't be added to it are named in the toast, and it is picked", async () => {
  await openField();
  agents = [agentSummary({ handle: "gus" })];
  api.on("POST /api/projects", () => {
    projects = [atlas, ...projects];
    return json({ project: atlas, notAdded: [refFor("nobody")] }, 201);
  });
  await newProject();
  await userEvent.click(screen.getByRole("button", { name: "Create project" }));
  expect(
    await screen.findByText(/Atlas was created, but an agent couldn't be added/),
  ).toBeInTheDocument();
  expect(chips()).toEqual(["atlas", "brownie"]);
});

test("New project opened from elsewhere on this page still opens the new project's page", async () => {
  const { router } = await openField();
  api.on("POST /api/projects", createAtlas);
  api.on("GET /api/projects/atlas", () => json(atlas));
  act(() => openSheet({ kind: "new-project" }));
  await userEvent.type(
    await within(await sheet()).findByRole("textbox", { name: "Name" }),
    "Atlas",
  );
  await userEvent.click(screen.getByRole("button", { name: "Create project" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/projects/atlas"));
});
