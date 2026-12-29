import { type AgentConfigResponse, type AgentSummary, HARNESSES } from "@brownie/shared";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { resetRestartLatch } from "@/features/agents/lifecycle";
import { CONFIG_PAGE_COPY, CONFIG_PAGE_MSG } from "@/features/config/messages";
import { claudeModelsBody, harnessesBothBody } from "@/test/agent-screens-fixtures";
import { principal } from "@/test/chat-fixtures";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { type Handler, json, type MockApi, mockApi } from "@/test/mock-api";
import { refFor } from "@/test/refs";
import { alice, renderApp } from "@/test/render-app";
import { optionNames, pickOption } from "@/test/select-helpers";
import { detail, dockerRunner, hostRunner, runnersBody } from "@/test/session-fixtures";

// The editor's chunk fails, so a raw tab is the textarea the page falls back to: same handle, plain to type into.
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
afterEach(() => {
  vi.unstubAllGlobals();
  // A Restart whose status frame never came keeps its latch (the button reads "Restarting…"): not into the next test.
  resetRestartLatch();
});

const YAML = "runner: this-machine-docker\nmodel: sonnet\n";
const file = (content: string | null, hash: string | null) => ({ content, hash });
const cfg = (over: Partial<AgentConfigResponse> = {}): AgentConfigResponse => ({
  host: { sysbox: "present", defaultImage: "ghcr.io/runbrownie/brownie/base:main" },
  files: {
    "agent.yaml": file(YAML, "h-yaml"),
    "persona.md": file("You review.\n", "h-md"),
    "settings.json": file(null, null),
    "mcp.json": file(null, null),
    "codex.toml": file(null, null),
    "antigravity.json": file(null, null),
  },
  issues: [],
  identity: {
    values: {
      displayName: "Ana",
      handle: "ana",
      description: "",
      reportsTo: { kind: "human", ref: "k7x2m9qd", handle: "or" },
      color: null,
    },
    version: "v1",
  },
  effective: {
    values: {
      model: "sonnet",
      image: "ghcr.io/acme/base:latest",
      warmWindowMinutes: 70,
      credential: "work",
      runner: dockerRunner,
    },
    sources: { warmWindowMinutes: "default", image: "default" },
  },
  status: null,
  changes: [],
  bundledSkills: [],
  capabilities: null,
  spawnedFrom: null,
  ...over,
});

let agent: Partial<AgentSummary>;
let config: AgentConfigResponse;
let put: Handler;
let api: MockApi;

beforeEach(() => {
  agent = { handle: "ana", displayName: "Ana", status: "hibernated" };
  config = cfg();
  put = (body) => {
    const changes = (body as { files: Record<string, { content: string }> }).files;
    const files = { ...config.files };
    for (const [f, c] of Object.entries(changes))
      files[f as keyof typeof files] = file(c.content, `h-${f}-2`);
    config = { ...config, files };
    return json({
      agent: detail(agent).agent,
      files,
      saved: { projects: false, identity: false, files: true },
      restart: { self: false, reports: 0 },
    });
  };
  api = mockApi({
    [`GET /api/agents/${refFor("ana")}`]: () => json(detail(agent)),
    [`GET /api/agents/${refFor("ana")}/config`]: () => json(config),
    [`PUT /api/agents/${refFor("ana")}/configure`]: (b, u) => put(b, u),
    [`POST /api/agents/${refFor("ana")}/restart`]: () => json({ status: "restarting" }),
    "GET /api/harnesses/claude/models": () => json(claudeModelsBody),
    "GET /api/settings/team": () =>
      json({
        warmWindowMinutes: 70,
        loopGuardMessages: 10,
        loopGuardWindowMinutes: 10,
        updatedAt: null,
        updatedBy: null,
      }),
    "GET /api/credentials": () => json({ credentials: [credential("a"), credential("b")] }),
    "GET /api/runners": () => json(runnersBody()),
  });
});

const credential = (name: string) => ({
  name,
  harness: "claude",
  kind: "oauth_token",
  lastVerifiedAt: null,
  lastError: null,
  expiresAt: null,
  rejected: false,
  usedBy: [],
  archivedUsedBy: [],
  profilesUsing: 0,
  createdBy: null,
  createdAt: "2026-11-01T00:00:00.000Z",
  rateLimit: null,
});

/** Model back to "Claude Code default": the key leaves agent.yaml. */
async function clearModelByPicker() {
  await userEvent.click(screen.getByRole("combobox", { name: "Model" }));
  await userEvent.click(await screen.findByRole("option", { name: "Claude Code default" }));
}

const puts = () => api.calls.filter((c) => c.method === "PUT");
const footer = () => screen.queryByRole("region", { name: "Save" }) as HTMLElement;
const save = () => screen.getByRole("button", { name: "Save changes" });
const tab = (name: string) => screen.getByRole("tab", { name: new RegExp(name) });

/** A file tab's text, once the editor's (failed) chunk has settled into the textarea that stays. */
const fileText = (name: string) =>
  waitFor(() => {
    const t = screen.getByRole("textbox", { name }) as HTMLTextAreaElement;
    expect(t).toHaveAttribute("aria-labelledby");
    return t;
  });

async function open() {
  const r = renderApp(`/agents/${refFor("ana")}/config`, alice);
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  return r;
}

test("Configure shows the harness and runner as fixed rows", async () => {
  config = cfg({
    files: {
      ...cfg().files,
      "agent.yaml": file("harness: claude\nrunner: this-machine-docker\n", "h-yaml"),
    },
  });
  await open();
  const harness = screen.getByText("Harness · Claude Code");
  const runner = await screen.findByText("Runner · This machine (Docker)");
  expect(screen.getByText("Fixed at creation.")).toBeInTheDocument();
  expect(harness.closest("[data-run-setting]")).toHaveAttribute("data-run-setting", "harness");
  // Adjacent rows: the runner row follows the harness row.
  expect(harness.closest("[data-run-setting]")?.nextElementSibling).toBe(
    runner.closest("[data-run-setting]"),
  );
  // Claude keeps the human-only runner Change.
  expect(await screen.findByRole("button", { name: "Change runner" })).toBeInTheDocument();
});

test("the page: Configuration first, then the mono file tabs; a footer in the flow while clean", async () => {
  await open();
  expect(screen.getByRole("heading", { level: 1, name: "Configuration" })).toBeInTheDocument();
  // The way back (DA6): the agent's avatar and name, and ghost links to its Chat and Session.
  const header = screen.getByRole("banner");
  expect(header.querySelector("[data-slot=config-meta]")).toHaveTextContent("@ana");
  for (const [name, view] of [
    ["Chat", "chat"],
    ["Session", "session"],
  ] as const) {
    const link = within(header).getByRole("link", { name });
    expect(link).toHaveAttribute("href", `/agents/${refFor("ana")}/${view}`);
    expect(link).toHaveAttribute("data-variant", "ghost");
  }
  const tabs = within(screen.getByRole("tablist")).getAllByRole("tab");
  expect(tabs.map((t) => t.textContent)).toEqual([
    "Configuration",
    "agent.yaml",
    "persona.md",
    "settings.json",
    "mcp.json",
  ]);
  expect(tabs[0]).toHaveAttribute("aria-selected", "true");
  // Below 40rem the same tabs are a Select (CSS hides one).
  expect(screen.getByRole("combobox", { name: CONFIG_PAGE_COPY.tabPicker })).toBeInTheDocument();
  // A clean page just ends: no save bar.
  expect(footer()).toBeNull();
});

test("Claude Code default removes model from agent.yaml; the outcome says it applies at next start; Save sends only agent.yaml with its hash", async () => {
  await open();
  await clearModelByPicker();
  expect(within(footer()).getByText(CONFIG_PAGE_MSG.appliesAtNextStart)).toBeInTheDocument();
  await userEvent.click(save());
  await waitFor(() => expect(puts()).toHaveLength(1));
  expect(puts()[0]?.body).toEqual({
    files: { "agent.yaml": { content: "runner: this-machine-docker\n", baseHash: "h-yaml" } },
  });
  expect(await within(footer()).findByText(CONFIG_PAGE_MSG.saved)).toBeInTheDocument();
});

test("clearing a custom model removes the key: Save sends agent.yaml without it", async () => {
  config = cfg({
    files: {
      ...cfg().files,
      "agent.yaml": file("runner: this-machine-docker\nmodel: my-model\n", "h-yaml"),
    },
  });
  await open();
  await userEvent.clear(await screen.findByRole("textbox", { name: "Custom model" }));
  await userEvent.click(save());
  await waitFor(() => expect(puts()).toHaveLength(1));
  expect(puts()[0]?.body).toEqual({
    files: { "agent.yaml": { content: "runner: this-machine-docker\n", baseHash: "h-yaml" } },
  });
});

test("an unset model reads Claude Code default, with no default link", async () => {
  config = cfg({
    files: { ...cfg().files, "agent.yaml": file("runner: this-machine-docker\n", "h-yaml") },
  });
  await open();
  expect(screen.getByRole("combobox", { name: "Model" })).toHaveTextContent("Claude Code default");
});

test("a human changes the credential and the footer says it restarts when idle", async () => {
  agent = { ...agent, handle: "ana", status: "idle" };
  await open();
  await userEvent.click(screen.getByRole("combobox", { name: "Credential" }));
  await userEvent.click(await screen.findByRole("option", { name: "b" }));
  expect(within(footer()).getByText("Restarts @ana when idle.")).toBeInTheDocument();
  await userEvent.click(save());
  await waitFor(() => expect(puts()).toHaveLength(1));
  expect(puts()[0]?.body).toEqual({
    files: {
      "agent.yaml": {
        content: "runner: this-machine-docker\nmodel: sonnet\ncredential: b\n",
        baseHash: "h-yaml",
      },
    },
  });
});

test("the save bar shows only once the page has changes, with Save enabled", async () => {
  await open();
  expect(footer()).toBeNull();
  await clearModelByPicker();
  expect(footer()).toHaveTextContent("Unsaved changes");
  expect(save()).not.toHaveAttribute("aria-disabled");
});

test("capability sections: the heading carries the count, the group row says This agent, no repeated sub-label", async () => {
  await open();
  for (const id of ["env", "mcp", "skills"]) {
    const section = document.getElementById(id) as HTMLElement;
    expect(within(section).getByText(/^This agent · \d+$/)).toBeInTheDocument();
    for (const legend of section.querySelectorAll("legend"))
      expect(legend, `${id} legend`).toHaveTextContent(/\S/);
  }
  // Every section is spaced the same: one class on each, one gap between them.
  const sections = [...document.querySelectorAll<HTMLElement>("section[id]")];
  expect(new Set(sections.map((el) => el.parentElement)).size).toBe(1);
});

test("an editable page reserves the status row while it is empty, so a line appearing never pushes the form", async () => {
  await open();
  const row = document.querySelector("[data-slot=config-status-row]") as HTMLElement;
  expect(statusLine()).toBeEmptyDOMElement();
  expect(row).toHaveAttribute("data-reserved");
});

test("a live agent's outcome line: Restarts @ana when idle.", async () => {
  agent = { ...agent, status: "idle" };
  await open();
  await clearModelByPicker();
  expect(within(footer()).getByText("Restarts @ana when idle.")).toBeInTheDocument();
});

test("the page is the noun: h1 and document title read Configuration · @ana (Task 28)", async () => {
  await open();
  expect(screen.getByRole("heading", { level: 1, name: "Configuration" })).toBeInTheDocument();
  await waitFor(() => expect(document.title).toBe("Configuration · @ana · Brownie"));
});

test("a human changes the runner (Task 27): the footer says it moves when idle, and the move confirm's Move sends agent.yaml with the new runner", async () => {
  agent = { ...agent, status: "idle" };
  await open();
  await userEvent.click(await screen.findByRole("button", { name: "Change runner" }));
  await pickOption(screen.getByRole("combobox", { name: "Runner" }), "This machine (Host)");
  expect(
    within(footer()).getByText("Moves @ana to This machine (Host) when idle."),
  ).toBeInTheDocument();
  await userEvent.click(save());
  const dialog = await screen.findByRole("alertdialog", {
    name: "Move @ana to This machine (Host)?",
  });
  await userEvent.click(within(dialog).getByRole("button", { name: "Move @ana" }));
  await waitFor(() => expect(puts()).toHaveLength(1));
  expect(puts()[0]?.body).toEqual({
    files: {
      "agent.yaml": { content: "runner: this-machine-host\nmodel: sonnet\n", baseHash: "h-yaml" },
    },
  });
});

test('status "next_start": the line under the header, announced politely, with Restart', async () => {
  agent = { ...agent, status: "idle" };
  config = cfg({ status: "next_start" });
  await open();
  const status = document.querySelector("[data-slot=config-status]") as HTMLElement;
  expect(status).toHaveAttribute("role", "status");
  expect(status).toHaveTextContent(CONFIG_PAGE_COPY.nextStart);
  const restart = screen.getByRole("button", { name: CONFIG_PAGE_COPY.restart });
  // A sibling of the announced line, never inside it.
  expect(status).not.toContainElement(restart);
  await userEvent.click(restart);
  await waitFor(() =>
    expect(api.calls.some((c) => c.method === "POST" && c.url.endsWith("/restart"))).toBe(true),
  );
});

const statusLine = () => document.querySelector("[data-slot=config-status]") as HTMLElement;
const statusFrame = (restartPending: boolean) => ({
  type: "agent_status",
  agent: refFor("ana"),
  status: "idle",
  turnOpen: false,
  restartPending,
  restartWaitingOn: 0,
  restartChanges: [],
});

test("Restart: the line follows the restart: Restarting when idle. while it waits, then gone once it happened", async () => {
  agent = { ...agent, status: "working" };
  config = cfg({ status: "next_start", changes: ["model: sonnet → haiku"] });
  // The agent is busy: the restart waits for idle, which is what GET /config now says.
  api.on(`POST /api/agents/${refFor("ana")}/restart`, () => {
    config = cfg({ status: "restarting", changes: ["model: sonnet → haiku"] });
    return json({ status: "restarting" });
  });
  await open();
  await userEvent.click(screen.getByRole("button", { name: CONFIG_PAGE_COPY.restart }));
  await waitFor(() => expect(statusLine()).toHaveTextContent(CONFIG_PAGE_MSG.restartingWhenIdle));
  expect(screen.queryByRole("button", { name: CONFIG_PAGE_COPY.restart })).toBeNull();
  // The agent went idle and restarted: its status frame (no restart pending) refetches the line, which clears.
  config = cfg();
  act(() => ws.onMessage?.(statusFrame(false)));
  await waitFor(() => expect(statusLine()).toBeEmptyDOMElement());
  expect(screen.queryByRole("button", { name: CONFIG_PAGE_COPY.whatChanged })).toBeNull();
});

test("a restart requested elsewhere: a frame with a restart pending brings in Restarting when idle.", async () => {
  agent = { ...agent, status: "working" };
  await open();
  expect(statusLine()).toBeEmptyDOMElement();
  config = cfg({ status: "restarting", changes: ["model: sonnet → haiku"] });
  act(() => ws.onMessage?.(statusFrame(true)));
  await waitFor(() => expect(statusLine()).toHaveTextContent(CONFIG_PAGE_MSG.restartingWhenIdle));
});

test("What changed: a closed disclosure beside the status line, listing the change lines", async () => {
  config = cfg({ status: "next_start", changes: ["env API_URL added", "model: sonnet → haiku"] });
  await open();
  const toggle = screen.getByRole("button", { name: CONFIG_PAGE_COPY.whatChanged });
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByText("env API_URL added")).not.toBeVisible();
  // Outside the announced line: opening it announces nothing.
  expect(statusLine()).not.toContainElement(toggle);
  await userEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  const list = document.getElementById(toggle.getAttribute("aria-controls") ?? "") as HTMLElement;
  expect(
    within(list)
      .getAllByRole("listitem")
      .map((li) => li.textContent),
  ).toEqual(["env API_URL added", "model: sonnet → haiku"]);
});

test("no status, no What changed", async () => {
  await open();
  expect(screen.queryByRole("button", { name: CONFIG_PAGE_COPY.whatChanged })).toBeNull();
});

test("the agent's config_changed frame refetches the open page and doesn't break it", async () => {
  await open();
  const gets = () =>
    api.calls.filter((c) => c.method === "GET" && c.url.endsWith("/config")).length;
  const before = gets();
  config = cfg({ status: "next_start" });
  act(() => ws.onMessage?.({ type: "config_changed", agent: refFor("ana") }));
  await waitFor(() => expect(gets()).toBeGreaterThan(before));
  expect(await screen.findByRole("button", { name: CONFIG_PAGE_COPY.restart })).toBeInTheDocument();
  expect(screen.getByRole("heading", { level: 2, name: "Run settings" })).toBeInTheDocument();
});

test('status "restarting": "Restarting when idle." with no action', async () => {
  config = cfg({ status: "restarting" });
  await open();
  expect(document.querySelector("[data-slot=config-status]")).toHaveTextContent(
    CONFIG_PAGE_MSG.restartingWhenIdle,
  );
  expect(screen.queryByRole("button", { name: CONFIG_PAGE_COPY.restart })).toBeNull();
});

test("a stale save: the reload copy with Reload, which drops the edits for the files as they are now", async () => {
  put = () => json({ error: { code: "config_stale", message: "This configuration changed" } }, 409);
  await open();
  await clearModelByPicker();
  await userEvent.click(save());
  expect(await within(footer()).findByText(CONFIG_PAGE_COPY.stale)).toBeInTheDocument();
  config = cfg({
    files: {
      ...cfg().files,
      "agent.yaml": file("runner: this-machine-docker\nmodel: haiku\n", "h-yaml-3"),
    },
  });
  await userEvent.click(within(footer()).getByRole("button", { name: "Reload" }));
  await waitFor(() => expect(screen.queryByText(CONFIG_PAGE_COPY.stale)).toBeNull());
  expect(screen.getByRole("combobox", { name: "Model" })).toHaveTextContent("haiku");
  // Clean again: the bar has left.
  expect(footer()).toBeNull();
});

test("a raw tab edits its file: persona.md typed, marked unsaved, and saved alone", async () => {
  await open();
  await userEvent.click(tab("persona.md"));
  const text = await fileText("persona.md");
  expect(text).toHaveValue("You review.\n");
  await userEvent.type(text, "Be brief.");
  expect(tab("persona.md")).toHaveTextContent("(unsaved)");
  await userEvent.click(save());
  await waitFor(() => expect(puts()).toHaveLength(1));
  expect(puts()[0]?.body).toEqual({
    files: { "persona.md": { content: "You review.\nBe brief.", baseHash: "h-md" } },
  });
});

test("a hand-edited agent.yaml that is invalid: the page loads, its tab marked, the issue jumps to the file", async () => {
  config = cfg({
    files: {
      ...cfg().files,
      "agent.yaml": file("runner: this-machine-docker\nmodel: [\n", "h-bad"),
    },
    issues: [{ severity: "error", file: "agent.yaml", line: 2, message: "Not valid YAML." }],
    effective: null,
  });
  await open();
  expect(tab("agent.yaml")).toHaveTextContent("(has errors)");
  // The real sections render over the unparsed file: nothing throws.
  expect(screen.getByRole("heading", { level: 2, name: "Spawning" })).toBeInTheDocument();
  expect(
    screen.getByRole("heading", { level: 2, name: "Environment and secrets" }),
  ).toBeInTheDocument();
  const block = screen.getByText("Issues the form can't show").closest("section") as HTMLElement;
  await userEvent.click(within(block).getByRole("button", { name: "Show in file" }));
  expect(tab("agent.yaml")).toHaveAttribute("aria-selected", "true");
  const text = await fileText("agent.yaml");
  expect(text).toHaveValue("runner: this-machine-docker\nmodel: [\n");
  // The jump lands on the issue's line, and the raw tab lists the issue above the file.
  await waitFor(() => expect(text).toHaveFocus());
  expect(within(screen.getByRole("tabpanel")).getByText("Not valid YAML.")).toBeInTheDocument();
});

/** A read-only value: its label (a term) and the text beside it, not an input. */
const staticValue = (label: string) =>
  screen.getByText(label, { selector: "dt" }).nextElementSibling as HTMLElement;

/** Every Configure field set, so a read-only page shows each section's value. */
const FULL_YAML = [
  "runner: this-machine-docker",
  "model: sonnet",
  "effort: high",
  "credential: work",
  "image: ghcr.io/acme/own:1",
  "warm_window_minutes: 30",
  "permission_mode: auto",
  "env: { LOG: debug }",
  "secrets: { GH_TOKEN: gh-token }",
  "skills: [review]",
  "may_spawn: [dev]",
  "",
].join("\n");

/** The page's read-only form: every value as text, no controls, no footer, raw tabs read-only. */
async function expectReadOnly() {
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  expect(staticValue("Display name")).toHaveTextContent("Ana");
  expect(staticValue("Description")).toHaveTextContent("Reviews UI.");
  await waitFor(() => expect(staticValue("Manager")).toHaveTextContent("@or"));
  // The colour reads like every other field: its label over its value, the swatch beside the name (D11).
  const colour = staticValue("Colour");
  expect(colour).toHaveTextContent(/^Auto \(\w+\)$/);
  expect(colour.querySelector("[data-slot=agent-avatar], svg, img")).not.toBeNull();
  expect(screen.queryByRole("textbox", { name: "Display name" })).toBeNull();
  expect(screen.queryByRole("combobox", { name: "Manager" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Change" })).toBeNull();
  expect(footer()).toBeNull();
  // DA7, across every section: each value is text. No input, select, switch or radio, enabled or disabled; the only
  // buttons are Unarchive (in the status line) and navigation (the section nav, the file tabs, Show in file).
  const form = screen.getByRole("tabpanel");
  const fields = screen.getByRole("heading", { level: 2, name: "Run settings" }).closest("section")
    ?.parentElement as HTMLElement;
  await waitFor(() => expect(staticValue("Credential")).toHaveTextContent("work"));
  expect(staticValue("Model")).toHaveTextContent("sonnet");
  expect(staticValue("Effort")).toHaveTextContent("High");
  expect(staticValue("Image")).toHaveTextContent("ghcr.io/acme/own:1");
  expect(staticValue("Warm window")).toHaveTextContent("30 minutes");
  expect(staticValue("Permission mode")).toHaveTextContent("Auto");
  expect(staticValue("Persona")).toHaveTextContent("You review.");
  expect(within(form).getByText("debug")).toBeInTheDocument();
  expect(within(form).getByText("gh-token")).toBeInTheDocument();
  for (const role of ["textbox", "combobox", "switch", "radio", "checkbox", "spinbutton"] as const)
    expect(within(fields).queryAllByRole(role), role).toEqual([]);
  // Permissions' "Show in file" opens settings.json's tab: navigation.
  expect(
    within(fields)
      .queryAllByRole("button")
      .map((b) => b.textContent),
  ).toEqual(["Show in file"]);
  await userEvent.click(tab("persona.md"));
  expect(await fileText("persona.md")).toHaveAttribute("readonly");
}

const SPAWNED = "Spawned by @cto from profile designer. Its settings are fixed.";
/** The spawned line: one paragraph, the spawner a link inside it. */
const spawnedLine = () =>
  screen.findByText((_, el) => el?.tagName === "P" && el.textContent === SPAWNED);

test("a spawned agent's credential is read-only", async () => {
  agent = {
    ...agent,
    kind: "ephemeral",
    reportsTo: { kind: "agent", ref: refFor("cto"), handle: "cto" },
  };
  const base = cfg();
  config = cfg({
    spawnedFrom: "designer",
    files: {
      ...base.files,
      "agent.yaml": file(FULL_YAML.replace("credential: work", ""), "h-yaml"),
    },
    effective: base.effective && {
      ...base.effective,
      values: { ...base.effective.values, credential: "boss-cred" },
    },
  });
  api.on("GET /api/principals", () => json({ principals: [principal(refFor("cto"), "cto")] }));
  renderApp(`/agents/${refFor("ana")}/config`, alice);
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  expect(screen.queryByRole("combobox", { name: "Credential" })).toBeNull();
  expect(screen.getByText("Credential", { selector: "dt" }).nextElementSibling).toHaveTextContent(
    "boss-cred",
  );
});

test("spawned: the line names its spawner and profile; the page is read-only with no footer", async () => {
  agent = {
    ...agent,
    kind: "ephemeral",
    reportsTo: { kind: "agent", ref: refFor("cto"), handle: "cto" },
  };
  config = cfg({
    spawnedFrom: "designer",
    files: { ...cfg().files, "agent.yaml": file(FULL_YAML, "h-yaml") },
    identity: {
      ...cfg().identity,
      values: {
        ...cfg().identity.values,
        description: "Reviews UI.",
        reportsTo: { kind: "human", ref: refFor("or"), handle: "or" },
      },
    },
  });
  api.on("GET /api/principals", () =>
    json({ principals: [principal(refFor("cto"), "cto"), principal(refFor("or"), "or", "human")] }),
  );
  renderApp(`/agents/${refFor("ana")}/config`, alice);
  expect(await spawnedLine()).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "@cto" })).toHaveAttribute(
    "href",
    `/agents/${refFor("cto")}/chat`,
  );
  await expectReadOnly();
});

test("spawned whose spawner was terminated: it still renders, naming the spawner's current handle by its ref", async () => {
  // The spawner is in no live list; the summary's handle is stale, the principal lookup by ref is current.
  agent = {
    ...agent,
    kind: "ephemeral",
    reportsTo: { kind: "agent", ref: refFor("cto"), handle: "old-cto" },
  };
  config = cfg({ spawnedFrom: "designer", effective: null });
  api.on("GET /api/principals", () =>
    json({ principals: [{ ...principal(refFor("cto"), "cto"), state: "terminated" }] }),
  );
  renderApp(`/agents/${refFor("ana")}/config`, alice);
  expect(await spawnedLine()).toBeInTheDocument();
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  expect(footer()).toBeNull();
});

test("archived: Unarchive to change it in the status line, read-only with no footer; Unarchive makes it editable", async () => {
  agent = { ...agent, archivedAt: "2026-11-28T10:00:00.000Z" };
  config = cfg({
    files: { ...cfg().files, "agent.yaml": file(FULL_YAML, "h-yaml") },
    identity: {
      ...cfg().identity,
      values: {
        ...cfg().identity.values,
        description: "Reviews UI.",
        reportsTo: { kind: "human", ref: refFor("or"), handle: "or" },
      },
    },
  });
  api.on("GET /api/principals", () =>
    json({ principals: [principal(refFor("or"), "or", "human")] }),
  );
  api.on(`POST /api/agents/${refFor("ana")}/unarchive`, () => {
    agent = { ...agent, archivedAt: null };
    return json({ agent: detail(agent).agent });
  });
  renderApp(`/agents/${refFor("ana")}/config`, alice);
  await expectReadOnly();
  // In the status region under the header, announced politely.
  expect(statusLine()).toHaveAttribute("role", "status");
  expect(within(statusLine()).getByText("Unarchive to change it")).toBeInTheDocument();
  // Unarchive: a ghost button with an icon and the touch expander, in the body type (D10).
  const unarchive = screen.getByRole("button", { name: "Unarchive" });
  expect(unarchive).toHaveAttribute("data-variant", "ghost");
  expect(unarchive.querySelector("svg")).not.toBeNull();
  // Read-only: the status row hides while empty, never reserved.
  expect(document.querySelector("[data-slot=config-status-row]")).not.toHaveAttribute(
    "data-reserved",
  );
  await userEvent.click(unarchive);
  await waitFor(() => expect(screen.queryByText("Unarchive to change it")).toBeNull());
  expect(api.calls.some((c) => c.method === "POST" && c.url.endsWith("/unarchive"))).toBe(true);
  // Editable again: an edit in the open file tab (persona.md, where the read-only check left it) brings the save bar.
  await userEvent.type(await fileText("persona.md"), "!");
  expect(footer()).not.toBeNull();
});

test("archived: a refused Unarchive says why in the status line; the page stays read-only", async () => {
  agent = { ...agent, archivedAt: "2026-11-28T10:00:00.000Z" };
  api.on(`POST /api/agents/${refFor("ana")}/unarchive`, () =>
    json({ error: { code: "conflict", message: "@ana is already being restored" } }, 409),
  );
  await open();
  await userEvent.click(screen.getByRole("button", { name: "Unarchive" }));
  expect(
    await within(statusLine()).findByText(/^Couldn't restore @ana: @ana is already being restored/),
  ).toBeInTheDocument();
  expect(within(statusLine()).getByText("Unarchive to change it")).toBeInTheDocument();
  expect(footer()).toBeNull();
});

test("terminated: the terminated line with a link to its session; no form, no tabs, no footer", async () => {
  agent = { ...agent, status: "terminated", terminatedAt: "2026-11-28T10:00:00.000Z" };
  api.on(`GET /api/agents/${refFor("ana")}/config`, () =>
    json({ error: { code: "agent_not_found", message: "No agent" } }, 404),
  );
  renderApp(`/agents/${refFor("ana")}/config`, alice);
  expect(
    await screen.findByText("@ana was terminated. Its configuration is gone."),
  ).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Open session" })).toHaveAttribute(
    "href",
    `/agents/${refFor("ana")}/session`,
  );
  expect(screen.queryByRole("tablist")).toBeNull();
  expect(screen.queryByRole("heading", { level: 2, name: "Run settings" })).toBeNull();
  expect(screen.queryByText("Couldn't load", { exact: false })).toBeNull();
  expect(footer()).toBeNull();
});

test("terminated by its terminatedAt alone (the status not caught up yet): still the terminated line, no form", async () => {
  agent = { ...agent, status: "hibernated", terminatedAt: "2026-11-28T10:00:00.000Z" };
  api.on(`GET /api/agents/${refFor("ana")}/config`, () =>
    json({ error: { code: "agent_not_found", message: "No agent" } }, 404),
  );
  renderApp(`/agents/${refFor("ana")}/config`, alice);
  expect(
    await screen.findByText("@ana was terminated. Its configuration is gone."),
  ).toBeInTheDocument();
  expect(screen.queryByRole("tablist")).toBeNull();
  expect(screen.queryByText("Couldn't load", { exact: false })).toBeNull();
  expect(footer()).toBeNull();
});

test("an unknown ref: No agent at this link.", async () => {
  api.on(`GET /api/agents/${refFor("ana")}`, () =>
    json({ error: { code: "agent_not_found", message: "No agent" } }, 404),
  );
  api.on(`GET /api/agents/${refFor("ana")}/config`, () =>
    json({ error: { code: "agent_not_found", message: "No agent" } }, 404),
  );
  renderApp(`/agents/${refFor("ana")}/config`, alice);
  expect(await screen.findByText("No agent at this link.")).toBeInTheDocument();
});

// --- The header below 40rem (D1) ---

const headerMenu = () => screen.getByRole("button", { name: "More actions for Ana" });

test("the header's ⋯ is the row's last item", async () => {
  await open();
  // Last in the row, so it is never pushed off the edge by the items before it.
  const row = headerMenu().closest("header") as HTMLElement;
  const controls = row.querySelectorAll("a, button");
  expect(controls[controls.length - 1]).toBe(headerMenu());
});

test("the header's ⋯ offers Chat, Session and Save as profile, in that order; Chat and Session go there", async () => {
  const { router } = await open();
  await userEvent.click(headerMenu());
  const menu = await screen.findByRole("menu");
  expect(
    within(menu)
      .getAllByRole("menuitem")
      .map((i) => i.textContent),
  ).toEqual(["Chat", "Session", "Save as profile"]);
  await userEvent.click(within(menu).getByRole("menuitem", { name: "Session" }));
  await waitFor(() =>
    expect(router.state.location.pathname).toBe(`/agents/${refFor("ana")}/session`),
  );
});

test("phone: the header's ⋯ is a bottom drawer titled with the agent", async () => {
  fakeMatchMedia.install(true, { coarse: true });
  try {
    await open();
    fireEvent.pointerDown(headerMenu(), { button: 0, pointerType: "touch" });
    fireEvent.click(headerMenu());
    expect(await screen.findByRole("dialog", { name: "Ana" })).toBeInTheDocument();
  } finally {
    fakeMatchMedia.install(false);
  }
});

// --- A Codex agent (spec §17.1a, §17.2) ---

const CODEX_YAML = "harness: codex\nrunner: this-machine-docker\n";
const CODEX_ACK =
  "I understand this agent can read and change anything on this machine that the user running Brownie can.";

/** A Codex agent's page: its harness-owned file is codex.toml, and the registry says a Host runner needs an acknowledgement. */
function codexPage(yaml = CODEX_YAML, toml: string | null = 'web_search = "live"\n') {
  agent = { ...agent, harness: "codex", harnessCapabilities: HARNESSES.codex.capabilities };
  config = cfg({
    files: {
      ...cfg().files,
      "agent.yaml": file(yaml, "h-yaml"),
      "settings.json": file(null, null),
      "codex.toml": file(toml, toml === null ? null : "h-toml"),
    },
    effective: {
      values: {
        image: "ghcr.io/acme/base:latest",
        warmWindowMinutes: 70,
        credential: "key",
        runner: yaml.includes("this-machine-host") ? hostRunner : dockerRunner,
      },
      sources: { warmWindowMinutes: "default", image: "default" },
    },
  });
  api.on("GET /api/harnesses", () => json(harnessesBothBody));
  api.on("GET /api/harnesses/codex/models", () => json({ models: [] }));
}
const runnerHost = async () => {
  await userEvent.click(await screen.findByRole("button", { name: "Change runner" }));
  await pickOption(screen.getByRole("combobox", { name: "Runner" }), "This machine (Host)");
};
const bodyOf = (c: { body: unknown } | undefined) => c?.body as Record<string, unknown>;

test("a Codex agent: Permissions is its form, the raw tabs are codex.toml (never settings.json); a form edit sends only codex.toml", async () => {
  codexPage();
  await open();
  expect(
    within(screen.getByRole("tablist"))
      .getAllByRole("tab")
      .map((t) => t.textContent),
  ).toEqual(["Configuration", "agent.yaml", "persona.md", "mcp.json", "codex.toml"]);
  expect(screen.queryByText("Permission mode")).toBeNull();
  await userEvent.click(screen.getByRole("radio", { name: "Off" }));
  await userEvent.click(save());
  await waitFor(() => expect(puts()).toHaveLength(1));
  const files = bodyOf(puts()[0]).files as Record<string, { content: string }>;
  expect(Object.keys(files)).toEqual(["codex.toml"]);
  expect(files["codex.toml"]?.content).toContain('web_search = "disabled"');
});

test("Docker to a Host runner on a Codex agent: Save without the box is refused in the Runner note and sends nothing; checked, it sends acknowledgedRisk", async () => {
  codexPage();
  await open();
  await runnerHost();
  expect(
    screen.getByText(
      /^Codex runs without approval prompts\. Here its only limit is the forbidden commands below\./,
    ),
  ).toBeInTheDocument();
  await userEvent.click(save());
  expect(await screen.findByText("Confirm you understand the risk first.")).toBeInTheDocument();
  expect(save()).not.toHaveAttribute("aria-disabled", "true");
  expect(puts()).toHaveLength(0);
  await userEvent.click(screen.getByRole("checkbox", { name: CODEX_ACK }));
  await userEvent.click(save());
  // Leaving This machine (Docker) deletes its home: the move confirm comes after the box (design E1).
  const dialog = await screen.findByRole("alertdialog", {
    name: "Move @ana to This machine (Host)?",
  });
  await userEvent.click(within(dialog).getByRole("button", { name: "Move @ana" }));
  await waitFor(() => expect(puts()).toHaveLength(1));
  expect(bodyOf(puts()[0]).acknowledgedRisk).toBe("codex-local");
  expect(Object.keys(bodyOf(puts()[0]).files as object)).toEqual(["agent.yaml"]);
});

test("Save waits for the harness list before judging the acknowledgement: a switch to a Host runner is never sent unacknowledged", async () => {
  codexPage();
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  api.on("GET /api/harnesses", async () => {
    await gate;
    return json(harnessesBothBody);
  });
  await open();
  await runnerHost();
  await userEvent.click(save());
  expect(puts()).toHaveLength(0);
  release();
  expect(await screen.findByText("Confirm you understand the risk first.")).toBeInTheDocument();
  expect(puts()).toHaveLength(0);
});

test("Discard removes the risk block; an unrelated save on a Docker Codex agent sends no acknowledgement", async () => {
  codexPage();
  await open();
  await runnerHost();
  expect(document.querySelector("[data-sandbox-risk]")).not.toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Discard" }));
  expect(document.querySelector("[data-sandbox-risk]")).toBeNull();
  await userEvent.click(screen.getByRole("radio", { name: "Off" }));
  await userEvent.click(save());
  await waitFor(() => expect(puts()).toHaveLength(1));
  expect(bodyOf(puts()[0])).not.toHaveProperty("acknowledgedRisk");
});

test("a Codex agent saved on a Host runner: no block, the badge, and an unrelated save never re-asks", async () => {
  codexPage("harness: codex\nrunner: this-machine-host\n");
  await open();
  expect(await screen.findByText("Host · full access")).toBeInTheDocument();
  expect(document.querySelector("[data-sandbox-risk]")).toBeNull();
  await userEvent.click(screen.getByRole("radio", { name: "Off" }));
  await userEvent.click(save());
  await waitFor(() => expect(puts()).toHaveLength(1));
  expect(bodyOf(puts()[0])).not.toHaveProperty("acknowledgedRisk");
});

test("a Host runner to This machine (Docker) needs no acknowledgement", async () => {
  codexPage("harness: codex\nrunner: this-machine-host\n");
  await open();
  await userEvent.click(await screen.findByRole("button", { name: "Change runner" }));
  await pickOption(screen.getByRole("combobox", { name: "Runner" }), "This machine (Docker)");
  await userEvent.click(save());
  await waitFor(() => expect(puts()).toHaveLength(1));
  expect(bodyOf(puts()[0])).not.toHaveProperty("acknowledgedRisk");
});

test("a refused change to codex.toml shows the validator's message under the field, with no toast", async () => {
  codexPage(CODEX_YAML, 'web_search = "disabled"\n');
  put = () =>
    json(
      {
        error: {
          code: "config_invalid",
          message: "Invalid configuration.",
          issues: [
            {
              severity: "error",
              file: "codex.toml",
              path: "web_search",
              message: "Web search can only be turned on by a human.",
            },
          ],
        },
      },
      400,
    );
  await open();
  await userEvent.click(screen.getByRole("radio", { name: "On" }));
  await userEvent.click(save());
  expect(
    await screen.findByText("Web search can only be turned on by a human."),
  ).toBeInTheDocument();
  // Inline under the field: the one place the message is shown, and not in a toast.
  const shown = screen.getAllByText("Web search can only be turned on by a human.");
  expect(shown).toHaveLength(1);
  expect(shown[0]?.closest("[data-sonner-toast]")).toBeNull();
});

test("the Browser section: a human turns it on; a refused save's secret-value error lands on the Password", async () => {
  config = cfg({
    files: {
      ...cfg().files,
      "agent.yaml": file(
        "runner: this-machine-docker\nbrowser:\n  enabled: true\n  proxy:\n    server: socks5://p.example.com:1080\n    username: alice\n",
        "h-yaml",
      ),
    },
  });
  api.on("GET /api/secrets", () =>
    json({
      secrets: [
        {
          key: "proxy-pw",
          displayName: "Proxy password",
          updatedAt: "2026-11-01T00:00:00Z",
          usedBy: { kits: [], profiles: [], agents: [] },
        },
      ],
    }),
  );
  put = () =>
    json(
      {
        error: {
          code: "config_invalid",
          message: "The configuration has errors.",
          issues: [
            {
              severity: "error",
              file: "agent.yaml",
              path: "browser.proxy.password",
              message: "This secret has @, quotes or spaces",
            },
          ],
        },
      },
      400,
    );
  await open();
  const section = screen.getByRole("region", { name: "Browser" });
  expect(within(section).getByRole("checkbox", { name: "Browser" })).toBeChecked();
  await userEvent.click(within(section).getByRole("combobox", { name: "Password" }));
  await userEvent.click(await screen.findByRole("option", { name: /Proxy password/ }));
  await userEvent.click(save());
  await waitFor(() =>
    expect(within(section).getByRole("combobox", { name: "Password" })).toHaveAccessibleDescription(
      "This secret has @, quotes or spaces",
    ),
  );
  expect(puts()[0]?.body).toMatchObject({
    files: { "agent.yaml": { content: expect.stringContaining("password: proxy-pw") } },
  });
});

/** Alice, owner of the Chief of Staff this page shows (only its owner can open it: vis §1). */
const owner = { user: { ...alice.user, chiefOfStaff: { ref: refFor("ana"), displayName: "Ana" } } };
async function openChief(yaml = "runner: this-machine-docker\nmodel: sonnet\n") {
  agent = { ...agent, chiefOfStaff: true };
  config = cfg({ files: { ...cfg().files, "agent.yaml": file(yaml, "h-yaml") } });
  renderApp(`/agents/${refFor("ana")}/config`, owner);
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
}

const CHIEF_NOTE =
  "Most of a Chief of Staff's setup is built in. You can change its name, model, effort, credential and kits.";
test.each([
  { runner: "this-machine-docker", note: CHIEF_NOTE },
  {
    runner: "this-machine-host",
    note: CHIEF_NOTE.replace(/\.$/, ", and move it to a sandboxed runner."),
  },
])(
  "a Chief of Staff's Config says once, for the page, what is built in ($runner)",
  async ({ runner, note }) => {
    await openChief(`runner: ${runner}\nmodel: sonnet\n`);
    expect(await screen.findAllByText(note)).toHaveLength(1);
    // No section repeats it.
    expect(screen.queryByText("Built into the Chief of Staff.")).toBeNull();
  },
);

test("a Chief of Staff's built-in sections are read-only lines with no Change: Browser", async () => {
  await openChief();
  const section = screen.getByRole("region", { name: "Browser" });
  // A read-only line, never a disabled control.
  expect(within(section).getByText("Browser · Off")).toBeInTheDocument();
  expect(within(section).queryByRole("checkbox")).toBeNull();
  expect(within(section).queryByRole("button")).toBeNull();
  // Its persona is built in too: no persona.md editor, and it says where its role comes from instead of "None".
  const persona = screen.getByRole("region", { name: "Persona" });
  expect(within(persona).queryByRole("textbox")).toBeNull();
  expect(
    within(persona).getByText("Its role is built in and updates with Brownie."),
  ).toBeInTheDocument();
  expect(within(persona).queryByText("None")).toBeNull();
});

test("a Chief of Staff's Docker inside is a read-only line with no checkbox", async () => {
  await openChief();
  const section = screen.getByRole("region", { name: "Docker inside" });
  expect(within(section).getByText("Docker inside · Off")).toBeInTheDocument();
  expect(within(section).queryByRole("checkbox")).toBeNull();
});

test.each([
  { runner: "this-machine-host", label: "This machine (Host)", change: true },
  { runner: "this-machine-docker", label: "This machine (Docker)", change: false },
])(
  "the owner may move it only to a sandboxed runner: Change on a Host runner, none on Docker ($runner)",
  async ({ runner, label, change }) => {
    await openChief(`runner: ${runner}\nmodel: sonnet\n`);
    const section = screen.getByRole("region", { name: "Run settings" });
    expect(await within(section).findByText(`Runner · ${label}`)).toBeInTheDocument();
    const runnerRow = section.querySelector("[data-run-setting=runner]") as HTMLElement;
    // A Chief of Staff on a Host runner keeps the standing warning (DESIGN Risk acknowledgements), whatever its harness.
    if (change) {
      expect(await within(runnerRow).findByText("Host · full access")).toBeInTheDocument();
      await userEvent.click(within(section).getByRole("button", { name: "Change runner" }));
      expect(await optionNames(screen.getByRole("combobox", { name: "Runner" }))).toEqual([
        "This machine (Docker)This machine · Docker",
        "This machine (Host)This machine · HostHost · full access",
      ]);
    } else {
      await waitFor(() => expect(api.calls.some((c) => c.url === "/api/runners")).toBe(true));
      expect(within(section).queryByRole("button", { name: "Change runner" })).toBeNull();
      expect(within(runnerRow).queryByText("Host · full access")).toBeNull();
    }
    // Model stays its own to change.
    expect(within(section).getByRole("combobox", { name: "Model" })).toBeInTheDocument();
  },
);

test("a Chief of Staff's Identity: handle and manager are read-only lines; the rest stays editable", async () => {
  await openChief();
  const section = screen.getByRole("region", { name: "Identity" });
  // Its handle is built in and it always reports to its owner (CoS spec §3.2): no Change, no picker.
  expect(within(section).queryByRole("button", { name: "Change" })).toBeNull();
  expect(within(section).queryByRole("combobox", { name: "Manager" })).toBeNull();
  expect(within(section).getByText("@ana")).toBeInTheDocument();
  expect(within(section).getByText("Manager")).toBeInTheDocument();
  // Its name is its owner's to change. No description: it isn't how others see it (nobody else messages it).
  expect(within(section).getByRole("textbox", { name: "Display name" })).not.toHaveAttribute(
    "readonly",
  );
  expect(within(section).queryByRole("textbox", { name: "Description" })).toBeNull();
});

test("a Chief of Staff's image and warm window are read-only rows; its model and effort stay controls", async () => {
  await openChief(
    "runner: this-machine-docker\nmodel: sonnet\nimage: ghcr.io/acme/own:1\nwarm_window_minutes: 30\n",
  );
  const section = screen.getByRole("region", { name: "Run settings" });
  expect(staticValue("Image")).toHaveTextContent("ghcr.io/acme/own:1");
  expect(staticValue("Warm window")).toHaveTextContent("30 minutes");
  expect(within(section).queryByRole("textbox", { name: "Image" })).toBeNull();
  expect(within(section).queryByRole("spinbutton", { name: /Warm window/ })).toBeNull();
  expect(within(section).queryByRole("combobox", { name: /Warm window/ })).toBeNull();
  expect(within(section).getByRole("combobox", { name: "Model" })).toBeInTheDocument();
});

test("a Chief of Staff's Config has no persona.md tab and no Save as profile", async () => {
  await openChief();
  // Its role is not a file, and a profile from it would carry none of what makes it one.
  expect(screen.queryByRole("tab", { name: /persona\.md/ })).toBeNull();
  expect(screen.getByRole("tab", { name: /agent\.yaml/ })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Save as profile" })).toBeNull();
  await userEvent.click(headerMenu());
  const menu = await screen.findByRole("menu");
  expect(
    within(menu)
      .getAllByRole("menuitem")
      .map((i) => i.textContent),
  ).toEqual(["Chat", "Session"]);
});

test.each(["settings.json", "mcp.json"])(
  "a Chief of Staff's built-in %s raw tab is read-only",
  async (name) => {
    await openChief();
    await userEvent.click(tab(name));
    expect(await fileText(name)).toHaveAttribute("readonly");
  },
);

test("a Chief of Staff's agent.yaml raw tab stays editable: it holds the keys its owner may change", async () => {
  await openChief();
  await userEvent.click(tab("agent.yaml"));
  expect(await fileText("agent.yaml")).not.toHaveAttribute("readonly");
});

test("the config route of a session shows A session uses @of-cpo's settings with Configure @of-cpo", async () => {
  const cpo = refFor("of-cpo");
  agent = {
    handle: "ana",
    displayName: "Factory CPO · pricing",
    kind: "session",
    session: {
      name: "pricing",
      firstLine: "Look at pricing",
      parentRef: cpo,
      startedAt: "2026-12-10T10:00:00.000Z",
      parentArchived: false,
    },
  };
  api.on("GET /api/principals", () =>
    json({ principals: [{ ...principal(cpo, "of-cpo"), name: "Factory CPO" }] }),
  );
  renderApp(`/agents/${refFor("ana")}/config`, alice);
  expect(
    await screen.findByRole("heading", { name: "A session uses @of-cpo's settings" }),
  ).toBeInTheDocument();
  const link = await screen.findByRole("link", { name: "Configure @of-cpo" });
  expect(link).toHaveAttribute("href", `/agents/${cpo}/config`);
  expect(link).toHaveAttribute("data-variant", "ghost");
  // No editor and no Save as profile.
  expect(screen.queryByRole("region", { name: "Run settings" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Save as profile" })).toBeNull();
  // A cold deep link cannot know the agent is a session before its detail lands, so the route's parallel prefetch asks
  // once (the server's 409 is ignored); the page itself never asks again. A session the cached lists know is never asked.
  expect(api.calls.filter((c) => c.url.endsWith("/config")).length).toBeLessThanOrEqual(1);
});
