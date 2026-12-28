import {
  type AgentConfigResponse,
  type AgentSummary,
  type ConfigureAgentResponse,
  IDENTITY_NOT_SAVED,
} from "@brownie/shared";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { CONFIG_PAGE_MSG } from "@/features/config/messages";
import { type Handler, json, type MockApi, mockApi } from "@/test/mock-api";
import { refFor } from "@/test/refs";
import { alice, renderApp } from "@/test/render-app";
import { agentSummary, detail } from "@/test/session-fixtures";

// The editor's chunk fails, so a raw tab is the textarea the page falls back to.
vi.mock("@/components/code-editor/code-editor", () =>
  Promise.reject(new Error("Failed to fetch dynamically imported module")),
);
vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
vi.mock("@/lib/ws", () => ({
  connectWs: () => ({ close() {}, status: () => "open", send: () => true }),
}));
afterEach(() => vi.unstubAllGlobals());

const ANA = refFor("ana");
const YAML = "runner: this-machine-docker\nmodel: sonnet\n";
const file = (content: string | null, hash: string | null) => ({ content, hash });
const cfg = (): AgentConfigResponse => ({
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
      description: "Reviews code.",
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
});

let agent: Partial<AgentSummary>;
let config: AgentConfigResponse;
let put: Handler;
let api: MockApi;

const result = (over: Partial<ConfigureAgentResponse> = {}): ConfigureAgentResponse => ({
  agent: agentSummary({ ...agent, handle: "ana" }),
  saved: { projects: false, identity: true, files: false },
  restart: { self: false, reports: 0 },
  ...over,
});

beforeEach(() => {
  agent = { handle: "ana", displayName: "Ana", status: "hibernated" };
  config = cfg();
  put = () => json(result());
  api = mockApi({
    [`GET /api/agents/${ANA}`]: () => json(detail(agent)),
    [`GET /api/agents/${ANA}/config`]: () => json(config),
    [`PUT /api/agents/${ANA}/configure`]: (b, u) => put(b, u),
    "GET /api/settings/team": () =>
      json({
        warmWindowMinutes: 70,
        loopGuardMessages: 10,
        loopGuardWindowMinutes: 10,
        updatedAt: null,
        updatedBy: null,
      }),
    "GET /api/credentials": () => json({ credentials: [] }),
  });
});

const puts = () => api.calls.filter((c) => c.method === "PUT");
const footer = () => screen.queryByRole("region", { name: "Save" }) as HTMLElement;
const save = () => screen.getByRole("button", { name: "Save changes" });
const displayName = () => screen.getByRole("textbox", { name: "Display name" });

async function open() {
  renderApp(`/agents/${ANA}/config`, alice);
  await screen.findByRole("heading", { level: 2, name: "Identity" });
}

test("Identity comes first, with display name, handle, description (and its help), manager and colour", async () => {
  await open();
  const h2s = screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
  expect(h2s[0]).toBe("Identity");
  expect(h2s[1]).toBe("Run settings");
  const section = document.getElementById("identity") as HTMLElement;
  expect(section.tagName).toBe("SECTION");
  expect(within(section).getByRole("textbox", { name: "Display name" })).toHaveValue("Ana");
  expect(within(section).getByText("@ana")).toBeInTheDocument();
  expect(within(section).getByRole("button", { name: "Change" })).toBeInTheDocument();
  expect(within(section).getByRole("textbox", { name: "Description" })).toHaveValue(
    "Reviews code.",
  );
  expect(
    within(section).getByText("How others see it. Its instructions are in Persona."),
  ).toBeInTheDocument();
  expect(within(section).getByRole("combobox", { name: "Manager" })).toBeInTheDocument();
  expect(within(section).getByRole("radiogroup")).toBeInTheDocument();
});

test("the sections carry the jump ids, in order", async () => {
  await open();
  const ids = [...document.querySelectorAll("section[id]")].map((s) => s.id);
  expect(ids).toEqual([
    "identity",
    "run-settings",
    "kits",
    "env",
    "mcp",
    "skills",
    "browser",
    "docker",
    "permissions",
    "persona",
    "spawning",
  ]);
});

test("editing the display name makes the draft dirty; putting it back is clean; Discard restores it", async () => {
  await open();
  expect(footer()).toBeNull();
  await userEvent.type(displayName(), "!");
  expect(save()).not.toHaveAttribute("aria-disabled");
  await userEvent.type(displayName(), "{Backspace}");
  expect(footer()).toBeNull();
  await userEvent.type(displayName(), " B");
  await userEvent.click(within(footer()).getByRole("button", { name: "Discard" }));
  expect(displayName()).toHaveValue("Ana");
  // Clean again: the bar says Discarded with no Save.
  expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
});

test("Save sends one request: identity with its version, and only the changed files", async () => {
  put = (b) => {
    const files = (b as { files?: Record<string, { content: string }> }).files ?? {};
    const all = { ...config.files };
    for (const [f, c] of Object.entries(files))
      all[f as keyof typeof all] = file(c.content, `h-${f}-2`);
    return json(
      result({
        agent: agentSummary({ ...agent, handle: "ana", displayName: "Ana B" }),
        files: all,
        saved: { projects: false, identity: true, files: true },
      }),
    );
  };
  await open();
  await userEvent.clear(displayName());
  await userEvent.type(displayName(), "Ana B");
  await userEvent.click(screen.getByRole("combobox", { name: "Model" }));
  await userEvent.click(await screen.findByRole("option", { name: "Claude Code default" }));
  await userEvent.click(save());
  await waitFor(() => expect(puts()).toHaveLength(1));
  expect(puts()[0]?.body).toEqual({
    identity: { version: "v1", displayName: "Ana B" },
    files: { "agent.yaml": { content: "runner: this-machine-docker\n", baseHash: "h-yaml" } },
  });
  expect(await within(footer()).findByText(CONFIG_PAGE_MSG.saved)).toBeInTheDocument();
});

test("a taken handle at save: Handle taken. on the field, which takes focus", async () => {
  put = () =>
    json(
      {
        error: {
          code: "handle_taken",
          message: "Handle taken.",
          fields: { handle: "Handle taken." },
        },
      },
      409,
    );
  await open();
  await userEvent.click(screen.getByRole("button", { name: "Change" }));
  const handle = screen.getByRole("textbox", { name: "Handle" });
  await userEvent.clear(handle);
  await userEvent.type(handle, "bob");
  await userEvent.click(save());
  await waitFor(() => expect(screen.getByRole("textbox", { name: "Handle" })).toHaveFocus());
  expect(screen.getByRole("textbox", { name: "Handle" })).toHaveAccessibleDescription(
    expect.stringContaining("Handle taken."),
  );
});

test("a partial save: files are clean, identity stays dirty, the outcome says so", async () => {
  put = (b) => {
    const files = (b as { files: Record<string, { content: string }> }).files;
    const all = { ...config.files };
    for (const [f, c] of Object.entries(files))
      all[f as keyof typeof all] = file(c.content, `h-${f}-2`);
    return json(
      result({
        files: all,
        saved: { projects: false, identity: false, files: true },
        failed: "identity",
        message: IDENTITY_NOT_SAVED,
      }),
    );
  };
  await open();
  await userEvent.type(displayName(), " B");
  await userEvent.click(screen.getByRole("combobox", { name: "Model" }));
  await userEvent.click(await screen.findByRole("option", { name: "Claude Code default" }));
  await userEvent.click(save());
  expect(
    await within(footer()).findByText("Configuration saved; identity not saved. Try again."),
  ).toBeInTheDocument();
  expect(screen.getByRole("tab", { name: /agent\.yaml/ })).not.toHaveTextContent("(unsaved)");
  expect(displayName()).toHaveValue("Ana B");
  expect(save()).not.toHaveAttribute("aria-disabled");
  await userEvent.click(save());
  await waitFor(() => expect(puts()).toHaveLength(2));
  expect(puts()[1]?.body).toEqual({ identity: { version: "v1", displayName: "Ana B" } });
});

test("the agent.yaml tab says where identity is edited", async () => {
  await open();
  await userEvent.click(screen.getByRole("tab", { name: /agent\.yaml/ }));
  expect(
    await screen.findByText("Identity is edited on the Configuration tab."),
  ).toBeInTheDocument();
  await userEvent.click(screen.getByRole("tab", { name: /persona\.md/ }));
  expect(screen.queryByText("Identity is edited on the Configuration tab.")).toBeNull();
});
