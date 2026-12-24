import type {
  AgentConfigResponse,
  AgentSummary,
  CapabilityView,
  KitSummary,
} from "@brownie/shared";
import { QueryClient } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetRestartLatch } from "@/features/agents/lifecycle";
import { kitsQueryOptions } from "@/features/kits/api";
import { installInputModality } from "@/lib/input-modality";
import { ScopeHarness } from "@/test/config-harness";
import { json, mockApi } from "@/test/mock-api";
import { refFor } from "@/test/refs";
import { alice, renderApp } from "@/test/render-app";
import { renderInRouter } from "@/test/render-in-router";
import { detail } from "@/test/session-fixtures";
import { kitReorderChanges, reorderSentence } from "./kit-order";
import { KitsSection } from "./kits-section";

vi.mock("@/components/code-editor/code-editor", () =>
  Promise.reject(new Error("Failed to fetch dynamically imported module")),
);
vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
vi.mock("@/lib/ws", () => ({
  connectWs: () => ({ close() {}, status: () => "open", send: () => true }),
}));

const kit = (name: string): KitSummary => ({
  name,
  displayName: name,
  description: `The ${name} kit.`,
  valid: true,
  issues: 0,
  carriedBy: { agents: 0, profiles: 0 },
});

const DEFAULT = { name: "default", source: { kind: "default" as const } };
const kitRef = (name: string) => ({ name, source: { kind: "kit" as const, name } });
const secret = (key: string, displayName: string) => ({
  kind: "secret" as const,
  key,
  displayName,
});

/** Review Focus 1: github then acme, both setting GH_TOKEN; acme (later) wins. */
const GH_VIEW: CapabilityView = {
  kits: [DEFAULT, kitRef("github"), kitRef("acme")],
  env: [
    {
      key: "GH_TOKEN",
      value: secret("acme-bot-token", "Acme bot"),
      source: { kind: "kit", name: "acme" },
      overridden: [
        { source: { kind: "kit", name: "github" }, value: secret("personal-token", "Personal") },
      ],
    },
    {
      key: "LOG_LEVEL",
      value: { kind: "literal", value: "info" },
      source: { kind: "default" },
      overridden: [],
    },
  ],
  mcpServers: [],
  skills: [],
};

let off = () => {};
beforeEach(() => {
  off = installInputModality();
});
afterEach(() => {
  off();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetRestartLatch();
});

describe("kitReorderChanges", () => {
  test("names the keys whose winner changes when the kits are re-resolved in the draft's order", () => {
    expect(kitReorderChanges(GH_VIEW, ["github", "acme"])).toEqual([]);
    expect(kitReorderChanges(GH_VIEW, ["acme", "github"])).toEqual(["GH_TOKEN"]);
  });

  test("only the order of kits on both sides counts: an added or removed kit is not a reorder", () => {
    expect(kitReorderChanges(GH_VIEW, ["github"])).toEqual([]);
    expect(kitReorderChanges(GH_VIEW, ["acme", "new", "github"])).toEqual(["GH_TOKEN"]);
    expect(kitReorderChanges(null, ["acme", "github"])).toEqual([]);
  });

  test("an own value stays the winner whatever the kit order", () => {
    const view: CapabilityView = {
      ...GH_VIEW,
      env: [
        {
          key: "GH_TOKEN",
          value: { kind: "literal", value: "x" },
          source: { kind: "own" },
          overridden: [
            {
              source: { kind: "kit", name: "github" },
              value: secret("personal-token", "Personal"),
            },
            { source: { kind: "kit", name: "acme" }, value: secret("acme-bot-token", "Acme bot") },
          ],
        },
      ],
    };
    expect(kitReorderChanges(view, ["acme", "github"])).toEqual([]);
  });

  test("the sentence: keys only, singular and plural", () => {
    expect(reorderSentence([])).toBeUndefined();
    expect(reorderSentence(["GH_TOKEN"])).toBe("Reordering changes 1 value: GH_TOKEN.");
    expect(reorderSentence(["A", "B"])).toBe("Reordering changes 2 values: A, B.");
  });
});

function Section({
  kits,
  list,
  capabilities = null,
  onYaml,
}: {
  kits: string[];
  list: string[] | null;
  capabilities?: CapabilityView | null;
  onYaml?: (v: Record<string, unknown> | null) => void;
}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (list) client.setQueryData(kitsQueryOptions.queryKey, { kits: list.map(kit) });
  return (
    <ScopeHarness
      client={client}
      yaml={kits.length > 0 ? { kits } : {}}
      capabilities={capabilities}
      onYaml={onYaml}
    >
      <KitsSection />
    </ScopeHarness>
  );
}

const rows = () => within(screen.getByRole("list", { name: "Kits" })).getAllByRole("listitem");

describe("KitsSection", () => {
  test("kits of the wrong type still render the #kits section, with the edit-in-file note", () => {
    mockApi({});
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(kitsQueryOptions.queryKey, { kits: [kit("default")] });
    render(
      <ScopeHarness client={client} yaml={{ kits: "github" }}>
        <KitsSection />
      </ScopeHarness>,
    );
    const section = document.getElementById("kits");
    expect(section?.tagName).toBe("SECTION");
    expect(within(section as HTMLElement).getByRole("heading", { name: "Kits" })).toBeVisible();
    expect(within(section as HTMLElement).getByText("Edit this in its file tab.")).toBeVisible();
  });

  test("the help line, then default first with a lock and Always first, and no move or Remove", () => {
    mockApi({});
    render(<Section kits={["github", "acme"]} list={["default", "github", "acme"]} />);
    expect(screen.getByText("Later kits override earlier ones.")).toBeInTheDocument();
    const [first, second] = rows();
    expect(first).toHaveTextContent("1default");
    expect(first).toHaveTextContent("Always first");
    expect(within(first as HTMLElement).queryAllByRole("button")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: /default/ })).not.toBeInTheDocument();
    expect(second).toHaveTextContent("2github");
    expect(screen.getByRole("button", { name: "Move github up" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Move github down" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Actions for github" })).toBeInTheDocument();
  });

  test("a keyboard move is a draft change: focus follows the row and the new place is announced", async () => {
    mockApi({});
    const user = userEvent.setup();
    const yamls: (Record<string, unknown> | null)[] = [];
    render(
      <Section
        kits={["github", "acme"]}
        list={["default", "github", "acme"]}
        onYaml={(v) => yamls.push(v)}
      />,
    );
    screen.getByRole("button", { name: "Move github down" }).focus();
    await user.keyboard("{Enter}");
    expect(yamls.at(-1)).toEqual({ kits: ["acme", "github"] });
    const [, second, third] = rows();
    expect(second).toHaveTextContent(/^2acme/);
    expect(third).toHaveTextContent(/^3github/);
    expect(screen.getByText("github is now 3 of 3")).toHaveAttribute("role", "status");
    // github is last: its Move down is disabled, so focus moves to its Move up, in the same row.
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Move github up" }));
    await user.keyboard("{Enter}");
    expect(yamls.at(-1)).toEqual({ kits: ["github", "acme"] });
    expect(screen.getByText("github is now 2 of 3")).toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Move github down" }));
  });

  test("the ⋯ menu has Move up, Move down and Remove", async () => {
    mockApi({});
    const user = userEvent.setup();
    const yamls: (Record<string, unknown> | null)[] = [];
    render(
      <Section
        kits={["github", "acme"]}
        list={["default", "github", "acme"]}
        onYaml={(v) => yamls.push(v)}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Actions for acme" }));
    const menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((i) => i.textContent),
    ).toEqual(["Move up", "Move down", "Remove"]);
    await user.click(within(menu).getByRole("menuitem", { name: "Remove" }));
    expect(yamls.at(-1)).toEqual({ kits: ["github"] });
  });

  test("Add lists every kit but default; carried kits show as Added; the footer says default is included", async () => {
    mockApi({});
    const user = userEvent.setup();
    const yamls: (Record<string, unknown> | null)[] = [];
    render(
      <Section
        kits={["github"]}
        list={["default", "github", "acme", "jira"]}
        onYaml={(v) => yamls.push(v)}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Add kit" }));
    const box = await screen.findByRole("listbox");
    const options = within(box).getAllByRole("option");
    // In the list's order (the server's: default first, then by name as it was given here).
    expect(options.map((o) => o.textContent)).toEqual([
      "githubThe github kit.Added",
      "acmeThe acme kit.",
      "jiraThe jira kit.",
    ]);
    expect(within(box).queryByRole("option", { name: /^default/ })).not.toBeInTheDocument();
    expect(within(box).getByRole("option", { name: /github/ })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(screen.getByText("default is always included")).toBeInTheDocument();
    await user.click(within(box).getByRole("option", { name: /acme/ }));
    expect(yamls.at(-1)).toEqual({ kits: ["github", "acme"] });
  });

  test("with no kits besides default, Add reads Create a kit and links to Kits", async () => {
    mockApi({});
    renderInRouter(<Section kits={[]} list={["default"]} />);
    expect(await screen.findByRole("link", { name: "Create a kit" })).toHaveAttribute(
      "href",
      "/kits",
    );
    expect(screen.queryByRole("button", { name: "Add kit" })).not.toBeInTheDocument();
    expect(rows()).toHaveLength(1);
  });

  test("a missing kit is a crimson row with Remove, and nothing crashes", async () => {
    mockApi({});
    const user = userEvent.setup();
    const yamls: (Record<string, unknown> | null)[] = [];
    render(
      <Section
        kits={["github", "gone"]}
        list={["default", "github"]}
        capabilities={{
          ...GH_VIEW,
          kits: [DEFAULT, kitRef("github"), { ...kitRef("gone"), missing: "kit" }],
        }}
        onYaml={(v) => yamls.push(v)}
      />,
    );
    const row = rows()[2] as HTMLElement;
    expect(row).toHaveTextContent("gone");
    expect(row).toHaveTextContent("Kit missing");
    await user.click(within(row).getByRole("button", { name: "Remove gone" }));
    expect(yamls.at(-1)).toEqual({ kits: ["github"] });
  });
});

// ---------- Review Focus 1, on the agent's Configure page: the footer's reorder line ----------

const YAML = "runner: this-machine-docker\nkits:\n  - github\n  - acme\n";
const file = (content: string | null, hash: string | null) => ({ content, hash });
const cfg = (): AgentConfigResponse => ({
  host: { sysbox: "present", defaultImage: "ghcr.io/usebrownie/brownie/base:main" },
  files: {
    "agent.yaml": file(YAML, "h-yaml"),
    "persona.md": file("", "h-md"),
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
  effective: null,
  status: null,
  changes: [],
  bundledSkills: [],
  capabilities: GH_VIEW,
  spawnedFrom: null,
});

test("Review Focus 1: moving acme above github says Reordering changes 1 value: GH_TOKEN.", async () => {
  const agent: Partial<AgentSummary> = { handle: "ana", displayName: "Ana", status: "idle" };
  mockApi({
    [`GET /api/agents/${refFor("ana")}`]: () => json(detail(agent)),
    [`GET /api/agents/${refFor("ana")}/config`]: () => json(cfg()),
    "GET /api/kits": () => json({ kits: ["default", "github", "acme"].map(kit) }),
    "GET /api/credentials": () => json({ credentials: [] }),
  });
  const user = userEvent.setup();
  renderApp(`/agents/${refFor("ana")}/config`, alice);
  await screen.findByRole("heading", { level: 2, name: "Kits" });
  // Kits come right after Identity and Run settings.
  const headings = screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
  expect(headings.slice(0, 3)).toEqual(["Identity", "Run settings", "Kits"]);
  const footer = () => screen.queryByRole("region", { name: "Save" }) as HTMLElement;
  expect(footer()).toBeNull();
  await user.click(screen.getByRole("button", { name: "Move acme up" }));
  await waitFor(() => expect(footer()).toHaveTextContent("Reordering changes 1 value: GH_TOKEN."));
  // Keys only: no secret key or display name in the line.
  expect(footer()).not.toHaveTextContent(/acme-bot-token|personal-token|Acme bot/);
  // Moving it back is no reorder at all.
  await user.click(screen.getByRole("button", { name: "Move acme down" }));
  await waitFor(() => expect(footer()).toBeNull());
});
