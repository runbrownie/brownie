import type { AgentConfigResponse } from "@brownie/shared";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, test, vi } from "vitest";
import { json, mockApi } from "@/test/mock-api";
import { refFor } from "@/test/refs";
import { alice, renderApp } from "@/test/render-app";
import { agentSummary, detail } from "@/test/session-fixtures";
import { CONFIG_SECTIONS, sectionMarks } from "./sections";

vi.mock("@/components/code-editor/code-editor", () =>
  Promise.reject(new Error("Failed to fetch dynamically imported module")),
);
vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
vi.mock("@/lib/ws", () => ({
  connectWs: () => ({ close() {}, status: () => "open", send: () => true }),
}));

const ANA = refFor("ana");
const file = (content: string | null, hash: string | null) => ({ content, hash });
let config: AgentConfigResponse;

beforeEach(() => {
  config = {
    host: { sysbox: "present", defaultImage: "ghcr.io/runbrownie/brownie/base:main" },
    files: {
      "agent.yaml": file("runner: this-machine-docker\nmodel: sonnet\n", "h-yaml"),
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
  };
  mockApi({
    [`GET /api/agents/${ANA}`]: () => json(detail({ ref: ANA, handle: "ana", displayName: "Ana" })),
    [`GET /api/agents/${ANA}/config`]: () => json(config),
    "GET /api/agents?ended=exclude": () =>
      json({ agents: [agentSummary({ ref: ANA, handle: "ana" })], running: { count: 0 } }),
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

async function open(search = "") {
  renderApp(`/agents/${ANA}/config${search}`, alice);
  await screen.findByRole("heading", { level: 2, name: "Identity" });
}
const nav = () => screen.getByRole("navigation", { name: "Sections" });
const heading = (name: string) => screen.getByRole("heading", { level: 2, name });

test("the nav lists the eleven sections in order; a click scrolls to one and focuses its heading", async () => {
  await open();
  const names = within(nav())
    .getAllByRole("button")
    .map((b) => b.textContent);
  expect(names).toEqual(CONFIG_SECTIONS.map((s) => ("nav" in s ? s.nav : s.title)));
  expect(names).toHaveLength(11);
  // The nav says "Permissions"; the section heading keeps its full title.
  expect(names).toContain("Permissions");
  expect(heading("Permissions and harness settings")).toBeInTheDocument();
  const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
  await userEvent.click(within(nav()).getByRole("button", { name: "Persona" }));
  expect(scroll).toHaveBeenCalled();
  expect(heading("Persona")).toHaveFocus();
  // The selected fill goes to the section jumped to, and to no other.
  expect(within(nav()).getByRole("button", { name: "Persona" })).toHaveAttribute("aria-current");
  expect(within(nav()).getByRole("button", { name: "Identity" })).not.toHaveAttribute(
    "aria-current",
  );
  scroll.mockRestore();
});

test("?section=identity arrives: focus and the arrival tint on the section", async () => {
  await open("?section=identity");
  await waitFor(() => expect(screen.getByRole("region", { name: "Identity" })).toHaveFocus());
  expect(document.getElementById("identity")).toHaveAttribute("data-arrived");
  expect(within(nav()).getByRole("button", { name: "Identity" })).toHaveAttribute("aria-current");
});

test("?section=browser (the Browser view's Open configuration) arrives at the Browser section", async () => {
  await open("?section=browser");
  await waitFor(() => expect(screen.getByRole("region", { name: "Browser" })).toHaveFocus());
  expect(document.getElementById("browser")).toHaveAttribute("data-arrived");
  expect(within(nav()).getByRole("button", { name: "Browser" })).toHaveAttribute("aria-current");
});

test("?section=browser scrolls to the section again after the router's scroll reset", async () => {
  const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
  await open("?section=browser");
  const centred = () =>
    scroll.mock.calls.filter(([o]) => (o as ScrollIntoViewOptions)?.block === "center");
  await waitFor(() => expect(centred().length).toBeGreaterThanOrEqual(2));
  scroll.mockRestore();
});

test("an unknown ?section= is ignored", async () => {
  await open("?section=bogus");
  expect(document.querySelector("[data-arrived]")).toBeNull();
  expect(document.getElementById("identity")).not.toHaveFocus();
  expect(nav().querySelector("[aria-current]")).toBeNull();
});

test("below 40rem the nav is a lighter Select, Go to section, showing the current section with a list icon", async () => {
  await open();
  const select = screen.getByRole("combobox", { name: "Go to section" });
  // Not the tab Select's twin: the section shown (Identity until a jump), an icon, a smaller borderless face.
  expect(select).toHaveTextContent("Identity");
  expect(select.querySelector("[data-slot=section-select-icon]")).not.toBeNull();
  await userEvent.click(select);
  const options = within(await screen.findByRole("listbox")).getAllByRole("option");
  expect(options.map((o) => o.textContent)).toEqual(
    CONFIG_SECTIONS.map((s) => ("nav" in s ? s.nav : s.title)),
  );
  // Persona, after Docker inside.
  await userEvent.click(options[9] as HTMLElement);
  await waitFor(() => expect(heading("Persona")).toHaveFocus());
});

test("an unsaved section has a dirty mark and an errored one an Error mark, in the accessible name", async () => {
  config.issues = [{ file: "agent.yaml", severity: "error", message: "Bad model.", path: "model" }];
  await open();
  expect(within(nav()).getByRole("button", { name: /^Run settings.*error/i })).toBeInTheDocument();
  await userEvent.type(screen.getByRole("textbox", { name: "Display name" }), "x");
  expect(within(nav()).getByRole("button", { name: /^Identity.*unsaved/i })).toBeInTheDocument();
  expect(within(nav()).getByRole("button", { name: "Kits" })).toBeInTheDocument();
});

test("the nav is on the Configuration tab only, never on a raw file tab", async () => {
  await open();
  expect(nav()).toBeVisible();
  await userEvent.click(screen.getByRole("tab", { name: "agent.yaml" }));
  // Hidden with the Configuration panel: out of the accessibility tree.
  expect(screen.queryByRole("navigation", { name: "Sections" })).toBeNull();
});

test("sectionMarks: a yaml key back at its saved value is clean; an identity change marks identity", () => {
  const f = {
    "agent.yaml": "model: a\n",
    "persona.md": "",
    "settings.json": "",
    "mcp.json": "",
    "codex.toml": "",
    "antigravity.json": "",
  };
  const base = { saved: f, issues: [], identityChanged: [] };
  expect(sectionMarks({ ...base, files: f }).identity.dirty).toBe(false);
  const m = sectionMarks({ ...base, files: { ...f, "agent.yaml": "model: b\n" } });
  expect(m["run-settings"].dirty).toBe(true);
  expect(m.kits.dirty).toBe(false);
  expect(sectionMarks({ ...base, files: f, identityChanged: ["color"] }).identity.dirty).toBe(true);
});

test("the jumped-to heading is focusable", async () => {
  await open();
  expect(heading("Persona")).toHaveAttribute("tabindex", "-1");
});

test("the arrival tint stays on the ?section= section when another entry is clicked", async () => {
  await open("?section=identity");
  await waitFor(() => expect(document.getElementById("identity")).toHaveAttribute("data-arrived"));
  await userEvent.click(within(nav()).getByRole("button", { name: "Persona" }));
  expect(document.getElementById("persona")).not.toHaveAttribute("data-arrived");
  expect(document.getElementById("identity")).toHaveAttribute("data-arrived");
});

test("an issue with no owning key marks the section of its file", () => {
  const f = {
    "agent.yaml": "",
    "persona.md": "",
    "settings.json": "",
    "mcp.json": "",
    "codex.toml": "",
    "antigravity.json": "",
  };
  const err = (file: "agent.yaml" | "settings.json", path?: string) =>
    sectionMarks({
      files: f,
      saved: f,
      identityChanged: [],
      issues: [{ file, severity: "error", message: "Bad.", ...(path ? { path } : {}) }],
    });
  expect(err("agent.yaml")["run-settings"].error).toBe(true);
  expect(err("agent.yaml", "nope")["run-settings"].error).toBe(true);
  expect(err("agent.yaml", "kits.0").kits.error).toBe(true);
  expect(err("agent.yaml", "kits.0")["run-settings"].error).toBe(false);
  expect(err("settings.json").permissions.error).toBe(true);
});
