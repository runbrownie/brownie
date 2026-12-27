import type { AgentConfigResponse, AgentSummary, CapabilityView } from "@brownie/shared";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { notify } from "@/components/ui/toaster";
import { closeSheet } from "@/features/sheets/sheet-store";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { type Handler, json, type MockApi, mockApi } from "@/test/mock-api";
import { refFor } from "@/test/refs";
import { alice, renderApp } from "@/test/render-app";
import { detail } from "@/test/session-fixtures";

vi.mock("@/components/code-editor/code-editor", () =>
  Promise.reject(new Error("Failed to fetch dynamically imported module")),
);
vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
vi.mock("@/lib/ws", () => ({
  connectWs: () => ({ close() {}, status: () => "open", send: () => true }),
}));
vi.mock("@/components/ui/toaster", async (orig) => ({
  ...(await orig<typeof import("@/components/ui/toaster")>()),
  notify: vi.fn(),
}));

beforeEach(() => {
  fakeMatchMedia.install(false);
  vi.mocked(notify).mockClear();
});
afterEach(() => {
  act(() => closeSheet());
  vi.unstubAllGlobals();
});

const file = (content: string | null, hash: string | null) => ({ content, hash });
const own = { kind: "own" } as const;
const viaKit = (name: string) => ({ kind: "kit", name }) as const;
const secret = (key: string) => ({ kind: "secret", key, displayName: key }) as const;
const view = (over: Partial<CapabilityView> = {}): CapabilityView => ({
  kits: [{ name: "default", source: { kind: "default" } }],
  env: [],
  mcpServers: [],
  skills: [],
  ...over,
});
const cfg = (over: Partial<AgentConfigResponse> = {}): AgentConfigResponse => ({
  host: { sysbox: "present", defaultImage: "ghcr.io/runbrownie/brownie/base:main" },
  files: {
    "agent.yaml": file("runner: this-machine-docker\n", "h-yaml"),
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
      description: "Reviews the designs.",
      reportsTo: { kind: "human", ref: "k7x2m9qd", handle: "or" },
      color: null,
    },
    version: "v1",
  },
  effective: null,
  status: null,
  changes: [],
  bundledSkills: [],
  capabilities: view(),
  spawnedFrom: null,
  ...over,
});
const withIdentity = (over: Partial<AgentConfigResponse["identity"]["values"]>) => {
  const base = cfg();
  return { identity: { ...base.identity, values: { ...base.identity.values, ...over } } };
};

let agent: Partial<AgentSummary>;
let config: AgentConfigResponse;
let api: MockApi;
let post: Handler;
const created = (name: string) =>
  json(
    {
      profile: {
        name,
        path: `/d/${name}`,
        files: [],
        issues: [],
        spawnableBy: [],
        avatar: { version: null, tooLarge: false },
      },
    },
    201,
  );

beforeEach(() => {
  agent = { handle: "ana", displayName: "Ana", status: "hibernated" };
  config = cfg();
  post = (body) => created((body as { name: string }).name);
  api = mockApi({
    [`GET /api/agents/${refFor("ana")}`]: () => json(detail(agent)),
    [`GET /api/agents/${refFor("ana")}/config`]: () => json(config),
    "GET /api/profiles": () => json({ dir: "/d", profiles: [] }),
    "POST /api/profiles": (b, u) => post(b, u),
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

const posts = () => api.calls.filter((c) => c.method === "POST" && c.url === "/api/profiles");

async function openPage() {
  const r = renderApp(`/agents/${refFor("ana")}/config`, alice);
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  return r;
}
/** The header's outline button; the ⋯ item below md is the same action, in the DOM beside it. */
const headerButton = () => screen.getByRole("button", { name: "Save as profile" });
async function openSheet() {
  await openPage();
  await userEvent.click(headerButton());
  const d = await screen.findByRole("dialog", { name: "Save as profile" });
  // The body suspends on the agent's config and the profile names.
  await within(d).findByLabelText("Display name");
  return d;
}
const display = (d: HTMLElement) => within(d).getByLabelText("Display name") as HTMLInputElement;
const description = (d: HTMLElement) =>
  within(d).getByLabelText("Description") as HTMLTextAreaElement;
const submit = (d: HTMLElement) => within(d).getByRole("button", { name: "Save profile" });

test("an outline Save as profile button in the Configure header opens the sheet, prefilled with the agent's name and description", async () => {
  await openPage();
  expect(headerButton()).toHaveAttribute("data-variant", "outline");
  await userEvent.click(headerButton());
  const d = await screen.findByRole("dialog", { name: "Save as profile" });
  await waitFor(() => expect(display(d)).toHaveFocus());
  expect(display(d)).toHaveValue("Ana");
  expect(display(d).selectionStart).toBe(0);
  expect(display(d).selectionEnd).toBe(3);
  expect(description(d)).toHaveValue("Reviews the designs.");
  expect(within(d).getByText("Can't be changed later.")).toBeInTheDocument();
  expect(
    within(d).getByText(
      "Saved: persona, settings, MCP, skills, env, secrets, kits. Not saved: credential, spawning, notes.",
    ),
  ).toBeInTheDocument();
});

test("below md the same action is a labelled item in the header's ⋯, which opens the sheet", async () => {
  await openPage();
  await userEvent.click(screen.getByRole("button", { name: "More actions for Ana" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Save as profile" }));
  expect(await screen.findByRole("dialog", { name: "Save as profile" })).toBeInTheDocument();
});

test("typing Lead copy derives the folder name lead-copy, with Change and no Rename", async () => {
  const d = await openSheet();
  await userEvent.clear(display(d));
  await userEvent.type(display(d), "Lead copy");
  expect(within(d).queryByRole("button", { name: /rename/i })).toBeNull();
  await userEvent.click(within(d).getByRole("button", { name: "Change" }));
  expect(within(d).getByLabelText("Folder name")).toHaveValue("lead-copy");
});

test("the consent line lists a kit's secret by name with 'via kit', and the kits; the default kit's are not listed", async () => {
  config = cfg({
    capabilities: view({
      kits: [
        { name: "default", source: { kind: "default" } },
        { name: "github", source: viaKit("github") },
      ],
      env: [
        { key: "GH_TOKEN", value: secret("gh"), source: viaKit("github"), overridden: [] },
        { key: "DEFAULT_KEY", value: secret("dk"), source: { kind: "default" }, overridden: [] },
        { key: "OWN_KEY", value: secret("ok"), source: own, overridden: [] },
      ],
    }),
  });
  const d = await openSheet();
  const secrets = within(d).getByText(/^Carries secrets:/);
  expect(secrets).toHaveTextContent("Carries secrets: OWN_KEY, GH_TOKEN (via kit github)");
  expect(secrets).not.toHaveTextContent("DEFAULT_KEY");
  expect(within(d).getByText(/^Carries kits:/)).toHaveTextContent("Carries kits: github");
});

test("the consent line groups secrets by source: the agent's own first, then one parenthesis per kit, in kit order (D5)", async () => {
  config = cfg({
    capabilities: view({
      kits: [
        { name: "default", source: { kind: "default" } },
        { name: "slack", source: viaKit("slack") },
        { name: "github", source: viaKit("github") },
      ],
      env: [
        { key: "NPM_PUBLISH_TOKEN", value: secret("n"), source: viaKit("github"), overridden: [] },
        { key: "GH_TOKEN", value: secret("g"), source: viaKit("github"), overridden: [] },
        { key: "SLACK_BOT_TOKEN", value: secret("s"), source: viaKit("slack"), overridden: [] },
        { key: "OWN_B", value: secret("b"), source: own, overridden: [] },
        { key: "OWN_A", value: secret("a"), source: own, overridden: [] },
      ],
    }),
  });
  const d = await openSheet();
  const line = within(d).getByText(/^Carries secrets:/);
  expect(line).toHaveTextContent(
    "Carries secrets: OWN_A, OWN_B, SLACK_BOT_TOKEN (via kit slack), GH_TOKEN, NPM_PUBLISH_TOKEN (via kit github)",
  );
});

test("a secret overridden by a literal, or whose key is missing, is not in the consent line", async () => {
  config = cfg({
    capabilities: view({
      env: [
        {
          key: "TOKEN",
          value: { kind: "literal", value: "plain" },
          source: own,
          overridden: [{ source: viaKit("github"), value: secret("gh") }],
        },
        {
          key: "GONE",
          value: { kind: "secret", key: "gone", displayName: null },
          source: own,
          overridden: [],
          missing: "secret",
        },
      ],
    }),
  });
  const d = await openSheet();
  expect(within(d).queryByText(/Carries secrets/)).toBeNull();
});

test("an agent with no secrets and no kits shows no consent line, and no value ever appears", async () => {
  const d = await openSheet();
  expect(within(d).queryByText(/Carries/)).toBeNull();
});

test("twenty secrets are all listed", async () => {
  const names = Array.from({ length: 20 }, (_, i) => `SECRET_NUMBER_${String(i).padStart(2, "0")}`);
  config = cfg({
    capabilities: view({
      env: names.map((key) => ({ key, value: secret(key), source: own, overridden: [] })),
    }),
  });
  const d = await openSheet();
  const line = within(d).getByText(/^Carries secrets:/);
  for (const n of names) expect(line).toHaveTextContent(n);
});

test("an empty description is refused on submit with 'Add a one-line description.', and nothing is sent", async () => {
  config = cfg(withIdentity({ description: "" }));
  const d = await openSheet();
  await userEvent.click(submit(d));
  expect(await within(d).findByText("Add a one-line description.")).toBeInTheDocument();
  expect(description(d)).toHaveFocus();
  expect(posts()).toHaveLength(0);
});

test("a multi-line description is kept as-is, visible, and refused on blur and submit with 'One line only.'", async () => {
  config = cfg(withIdentity({ description: "Reviews designs.\nAlso builds." }));
  const d = await openSheet();
  expect(description(d).value).toBe("Reviews designs.\nAlso builds.");
  expect(description(d)).toHaveAttribute("rows", "1");
  await userEvent.click(description(d));
  await userEvent.click(display(d));
  expect(await within(d).findByText("One line only.")).toBeInTheDocument();
  await userEvent.click(submit(d));
  expect(posts()).toHaveLength(0);
});

test("over 200 characters: '200 characters at most.'; the counter shows from 160", async () => {
  config = cfg(withIdentity({ description: "x".repeat(159) }));
  const d = await openSheet();
  expect(within(d).queryByText(/\/200/)).toBeNull();
  await userEvent.type(description(d), "yy");
  expect(await within(d).findByText("161/200")).toBeInTheDocument();
  await userEvent.type(description(d), "z".repeat(40));
  await userEvent.click(display(d));
  expect(await within(d).findByText("200 characters at most.")).toBeInTheDocument();
  await userEvent.click(submit(d));
  expect(posts()).toHaveLength(0);
});

test("Enter in the description submits", async () => {
  const d = await openSheet();
  await userEvent.click(description(d));
  await userEvent.keyboard("{Enter}");
  await waitFor(() => expect(posts()).toHaveLength(1));
});

test("an empty display name says 'Add a name.' and sends nothing", async () => {
  const d = await openSheet();
  await userEvent.clear(display(d));
  await userEvent.click(submit(d));
  expect(await within(d).findByText("Add a name.")).toBeInTheDocument();
  expect(posts()).toHaveLength(0);
});

test("a name with no Latin letters leaves the folder line empty and required: Change is open and it says 'Add a folder name.'", async () => {
  const d = await openSheet();
  await userEvent.clear(display(d));
  await userEvent.type(display(d), "ארכיטקט");
  const folder = within(d).getByLabelText("Folder name");
  expect(folder).toHaveValue("");
  expect(within(d).queryByRole("button", { name: "Change" })).toBeNull();
  await userEvent.click(submit(d));
  expect(await within(d).findByText("Add a folder name.")).toBeInTheDocument();
  expect(folder).toHaveFocus();
  expect(posts()).toHaveLength(0);
});

test("success posts { name, displayName, description, fromAgent } and closes with a toast whose View profile opens the profile", async () => {
  const { router } = await (async () => {
    const r = renderApp(`/agents/${refFor("ana")}/config`, alice);
    await screen.findByRole("heading", { level: 2, name: "Run settings" });
    return r;
  })();
  await userEvent.click(headerButton());
  const d = await screen.findByRole("dialog", { name: "Save as profile" });
  await userEvent.clear(display(d));
  await userEvent.type(display(d), "Lead copy");
  await userEvent.click(submit(d));
  await waitFor(() => expect(posts()).toHaveLength(1));
  expect(posts()[0]?.body).toEqual({
    name: "lead-copy",
    displayName: "Lead copy",
    description: "Reviews the designs.",
    fromAgent: refFor("ana"),
  });
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Save as profile" })).toBeNull());
  const toast = vi.mocked(notify).mock.calls[0]?.[0];
  expect(toast?.text).toBe("Saved profile Lead copy");
  expect(toast?.action?.label).toBe("View profile");
  act(() => toast?.action?.run());
  await waitFor(() => expect(router.state.location.pathname).toBe("/profiles/lead-copy"));
});

test("a taken folder (409 folder_exists) says 'Name already in use.' on the folder field, with no toast", async () => {
  post = () =>
    json(
      {
        error: {
          code: "folder_exists",
          message: "A profile with that name exists.",
          fields: { name: "A profile with that name exists." },
        },
      },
      409,
    );
  const d = await openSheet();
  await userEvent.click(submit(d));
  expect(await within(d).findByText("Name already in use.")).toBeInTheDocument();
  expect(within(d).getByLabelText("Folder name")).toHaveFocus();
  expect(notify).not.toHaveBeenCalled();
});

test("another 409 or a 404 shows the server's message on the outcome line above the buttons", async () => {
  post = () =>
    json(
      { error: { code: "agent_config_invalid", message: "This agent's agent.yaml has errors." } },
      409,
    );
  const d = await openSheet();
  await userEvent.click(submit(d));
  expect(await within(d).findByText("This agent's agent.yaml has errors.")).toBeInTheDocument();
  expect(d.querySelector("[data-slot=sheet-footer]")).toContainElement(
    within(d).getByText("This agent's agent.yaml has errors."),
  );
  expect(notify).not.toHaveBeenCalled();
});

test("a path outside the agent's folder shows the server's message on the outcome line", async () => {
  const message =
    "A link in this path leads out of the agent's folder. Delete the link and try again.";
  post = () => json({ error: { code: "outside_folder", message } }, 422);
  const d = await openSheet();
  await userEvent.click(submit(d));
  expect(await within(d).findByText(message)).toBeInTheDocument();
  expect(notify).not.toHaveBeenCalled();
});

test("any other failure says 'Couldn't save' on the outcome line, not a toast; the sheet stays", async () => {
  post = () => json({ error: { code: "internal", message: "boom" } }, 500);
  const d = await openSheet();
  await userEvent.click(submit(d));
  expect(await within(d).findByText(/^Couldn't save/)).toBeInTheDocument();
  expect(notify).not.toHaveBeenCalled();
  expect(screen.getByRole("dialog", { name: "Save as profile" })).toBeInTheDocument();
});

test("a dirty page draft: the sheet says it saves the last saved version, and saves it", async () => {
  await openPage();
  await userEvent.click(screen.getByRole("tab", { name: /persona.md/ }));
  const text = await waitFor(() => {
    const t = screen.getByRole("textbox", { name: "persona.md" });
    expect(t).toHaveAttribute("aria-labelledby");
    return t;
  });
  await userEvent.type(text, "Be brief.");
  await userEvent.click(headerButton());
  const d = await screen.findByRole("dialog", { name: "Save as profile" });
  expect(
    within(d).getByText("Saves the last saved version, not your unsaved changes."),
  ).toBeInTheDocument();
});

test("a clean page shows no unsaved-changes line", async () => {
  const d = await openSheet();
  expect(within(d).queryByText(/last saved version/)).toBeNull();
});

test("a spawned agent's read-only page still offers Save as profile", async () => {
  agent = { ...agent, kind: "ephemeral" };
  const d = await openSheet();
  expect(d).toBeInTheDocument();
});

test("an archived agent's read-only page still offers Save as profile", async () => {
  agent = { ...agent, archivedAt: "2026-11-28T10:00:00.000Z" };
  const d = await openSheet();
  expect(d).toBeInTheDocument();
});

test("a terminated agent's page has no Save as profile", async () => {
  agent = { ...agent, status: "terminated", terminatedAt: "2026-11-28T10:00:00.000Z" };
  api.on(`GET /api/agents/${refFor("ana")}/config`, () =>
    json({ error: { code: "agent_not_found", message: "No agent" } }, 404),
  );
  renderApp(`/agents/${refFor("ana")}/config`, alice);
  await screen.findByText("@ana was terminated. Its configuration is gone.");
  expect(screen.queryByRole("button", { name: "Save as profile" })).toBeNull();
  // The header's ⋯ still carries the way back (Chat, Session), and nothing to save.
  await userEvent.click(screen.getByRole("button", { name: "More actions for Ana" }));
  const menu = await screen.findByRole("menu");
  expect(
    within(menu)
      .getAllByRole("menuitem")
      .map((i) => i.textContent),
  ).toEqual(["Chat", "Session"]);
});

test("on the Configure page the palette offers 'Save @ana as profile' and opens the sheet", async () => {
  await openPage();
  fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
  const palette = await screen.findByRole("dialog", { name: "Search" });
  await userEvent.click(within(palette).getByRole("option", { name: "Save @ana as profile" }));
  expect(await screen.findByRole("dialog", { name: "Save as profile" })).toBeInTheDocument();
});
