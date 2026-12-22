import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { closeSheet } from "@/features/sheets/sheet-store";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { json, type MockApi, mockApi } from "@/test/mock-api";
import { refFor } from "@/test/refs";
import { alice, renderApp } from "@/test/render-app";
import { agentSummary } from "@/test/session-fixtures";

vi.mock("@/components/code-editor/code-editor", () =>
  Promise.reject(new Error("Failed to fetch dynamically imported module")),
);
vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
vi.mock("@/lib/ws", () => ({
  connectWs: () => ({ close() {}, status: () => "open", send: () => true }),
}));
beforeEach(() => fakeMatchMedia.install(false));
afterEach(() => {
  act(() => closeSheet());
  vi.unstubAllGlobals();
});

type Carrier = { handle: string; archived: boolean };
const KIT_YAML =
  "display_name: Acme\ndescription: Acme repo access\nenv:\n  GH_HOST: github.acme.dev\nskills:\n  - review\n";
const MCP_JSON = '{\n  "mcpServers": {\n    "gh": {\n      "command": "gh-mcp"\n    }\n  }\n}\n';

const detail = (
  p: Partial<{
    name: string;
    displayName: string;
    agents: Carrier[];
    profiles: string[];
    kitYaml: string;
    mcpJson: string | null;
  }> = {},
) => {
  const agents = p.agents ?? [];
  const profiles = p.profiles ?? [];
  const name = p.name ?? "acme";
  return {
    kit: {
      name,
      displayName: p.displayName ?? "Acme",
      description: "Acme repo access",
      valid: true,
      carriedBy: { agents: agents.length, profiles: profiles.length },
      path: `/h/of/kits/${name}`,
      files: [
        { file: "kit.yaml", content: p.kitYaml ?? KIT_YAML, hash: "h-k1" },
        {
          file: "mcp.json",
          content: p.mcpJson === undefined ? MCP_JSON : p.mcpJson,
          hash: p.mcpJson === null ? null : "h-m1",
        },
      ],
      issues: [],
      config: { display_name: p.displayName ?? "Acme" },
      bundledSkills: [],
      carriers: { agents, profiles },
    },
  };
};

const carrier = (n: number, archived = false): Carrier => ({ handle: `dev${n}`, archived });

function setup(over: Record<string, (body: unknown) => Response> = {}, d = detail()): MockApi {
  return mockApi({
    [`GET /api/kits/${d.kit.name}`]: () => json(d),
    "GET /api/kits": () => json({ kits: [] }),
    "GET /api/library/skills": () => json({ hostDir: "/s", groups: [] }),
    "GET /api/secrets": () => json({ secrets: [] }),
    ...over,
  });
}

const displayName = () => screen.findByLabelText("Display name");
/** A file tab's text, once the editor's (failed) chunk has settled into the textarea that stays. */
const fileText = (name: string) =>
  waitFor(() => {
    const t = screen.getByRole("textbox", { name }) as HTMLTextAreaElement;
    expect(t).toHaveAttribute("aria-labelledby");
    return t;
  });
const footer = () => screen.queryByRole("region", { name: "Save" }) as HTMLElement;

test("the page: Configuration then the kit.yaml and mcp.json tabs; the display name over the permanent folder line", async () => {
  setup();
  renderApp("/kits/acme", alice);
  expect(await screen.findByRole("heading", { level: 1, name: "Acme" })).toBeInTheDocument();
  expect(
    screen
      .getAllByRole("tab")
      .map((t) => t.textContent)
      .slice(0, 3),
  ).toEqual(["Configuration", "kit.yaml", "mcp.json"]);
  expect(await displayName()).toHaveValue("Acme");
  expect(screen.getByLabelText("Description")).toHaveValue("Acme repo access");
  expect(screen.getByText("Can't be changed later.")).toBeInTheDocument();
  // Kit mode: the capability sections only, no run settings, permissions or spawning.
  expect(screen.getByText("GH_HOST")).toBeInTheDocument();
  expect(screen.getByText("gh")).toBeInTheDocument();
  expect(screen.queryByText("Run settings")).toBeNull();
  expect(screen.queryByText("Spawning")).toBeNull();
  expect(screen.queryByText("Permissions")).toBeNull();
});

test("footer: an edit states the blast radius, live agents only; Discard drops it", async () => {
  setup(
    {},
    detail({
      agents: [carrier(1), carrier(2), carrier(3), carrier(4, true)],
      profiles: ["p1", "p2"],
    }),
  );
  renderApp("/kits/acme", alice);
  const input = await displayName();
  expect(footer()).toBeNull();
  await userEvent.type(input, " Corp");
  expect(footer()).toHaveTextContent(
    "Reaches 3 agents; they restart when idle. 2 profiles use it (no restart).",
  );
  await userEvent.click(within(footer()).getByRole("button", { name: "Discard" }));
  // Discard remounts the form.
  expect(await displayName()).toHaveValue("Acme");
  expect(footer()).toHaveTextContent("Discarded.");
});

test("footer: one agent and no profile read in the singular", async () => {
  setup({}, detail({ agents: [carrier(1)] }));
  renderApp("/kits/acme", alice);
  await userEvent.type(await displayName(), "!");
  expect(footer()).toHaveTextContent("Reaches 1 agent; it restarts when idle.");
  expect(footer()).not.toHaveTextContent("profile");
});

test("default: the footer reaches all agents, and there is no Delete", async () => {
  const d = detail({
    name: "default",
    displayName: "default",
    agents: Array.from({ length: 14 }, (_, i) => carrier(i + 1)),
    profiles: ["p1"],
    kitYaml: "description: Every agent carries this kit first.\n",
  });
  setup({}, d);
  renderApp("/kits/default", alice);
  await userEvent.type(await displayName(), "Default");
  expect(footer()).toHaveTextContent("Reaches all 14 agents.");
  expect(screen.queryByRole("button", { name: /delete/i })).toBeNull();
});

test("saving sends only the dirty files, each with its base hash", async () => {
  const api = setup({
    "PUT /api/kits/acme/files": () => json(detail({ displayName: "Acme Corp" })),
  });
  renderApp("/kits/acme", alice);
  await userEvent.type(await displayName(), " Corp");
  await userEvent.click(within(footer()).getByRole("button", { name: "Save changes" }));
  expect(await within(footer()).findByText("Saved.")).toBeInTheDocument();
  const put = api.calls.find((c) => c.method === "PUT");
  expect(put?.url).toBe("/api/kits/acme/files");
  const files =
    (put?.body as { files: Record<string, { content: string; baseHash: string }> })?.files ?? {};
  expect(Object.keys(files)).toEqual(["kit.yaml"]);
  expect(files["kit.yaml"]?.baseHash).toBe("h-k1");
  expect(files["kit.yaml"]?.content).toContain("display_name: Acme Corp");
});

test("an absent mcp.json is sent with a null base hash once a raw edit starts it", async () => {
  const api = setup(
    { "PUT /api/kits/acme/files": () => json(detail()) },
    detail({ mcpJson: null }),
  );
  renderApp("/kits/acme", alice);
  await displayName();
  await userEvent.click(screen.getByRole("tab", { name: "mcp.json" }));
  const area = await fileText("mcp.json");
  await userEvent.type(area, "{{}");
  await userEvent.click(within(footer()).getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(api.calls.some((c) => c.method === "PUT")).toBe(true));
  const put = api.calls.find((c) => c.method === "PUT");
  expect(put?.body).toEqual({ files: { "mcp.json": { content: "{}", baseHash: null } } });
});

test("a stale save shows the stale line with Reload, which drops the edits", async () => {
  const api = setup({
    "PUT /api/kits/acme/files": () =>
      json(
        {
          error: {
            code: "config_stale",
            message: "This configuration changed since you opened it.",
          },
        },
        409,
      ),
  });
  renderApp("/kits/acme", alice);
  const input = await displayName();
  await userEvent.type(input, " Corp");
  await userEvent.click(within(footer()).getByRole("button", { name: "Save changes" }));
  expect(
    await within(footer()).findByText(
      "This configuration changed since you opened it. Reload to see the change.",
    ),
  ).toBeInTheDocument();
  api.on("GET /api/kits/acme", () => json(detail({ kitYaml: "display_name: Acme Two\n" })));
  await userEvent.click(within(footer()).getByRole("button", { name: "Reload" }));
  // Reload remounts the form on the files as they are now.
  await waitFor(() => expect(screen.getByLabelText("Display name")).toHaveValue("Acme Two"));
  expect(footer()).toBeNull();
});

test("arrival via ?env= tints the env row; ?mcp= and ?skill= tint theirs", async () => {
  setup();
  const { router } = renderApp("/kits/acme?env=GH_HOST", alice);
  await displayName();
  await waitFor(() =>
    expect(document.querySelector('[data-env-row="GH_HOST"]')).toHaveAttribute("data-arrived"),
  );
  await act(() =>
    router.navigate({ to: "/kits/$name", params: { name: "acme" }, search: { mcp: "gh" } }),
  );
  await waitFor(() =>
    expect(document.querySelector('[data-mcp-row="gh"]')).toHaveAttribute("data-arrived"),
  );
  await act(() =>
    router.navigate({ to: "/kits/$name", params: { name: "acme" }, search: { skill: "review" } }),
  );
  await waitFor(() =>
    expect(document.querySelector('[data-row-value="review"]')).toHaveAttribute("data-arrived"),
  );
});

test("leaving with unsaved changes asks first", async () => {
  setup();
  const confirm = vi.fn(() => false);
  vi.stubGlobal("confirm", confirm);
  const { router } = renderApp("/kits/acme", alice);
  await userEvent.type(await displayName(), " Corp");
  // A blocked navigation never settles: don't wait on it.
  act(() => void router.navigate({ to: "/kits" }));
  await waitFor(() => expect(confirm).toHaveBeenCalled());
  expect(confirm).toHaveBeenCalledWith(
    "You have unsaved changes. Leave this page and discard them?",
  );
  expect(router.state.location.pathname).toBe("/kits/acme");
});

test("Delete of a carried kit is the refusal: carriers as links, capped at 8 with Show all, archived marked, Close only", async () => {
  const agents = Array.from({ length: 9 }, (_, i) => carrier(i + 1, i === 1));
  const summaries = agents.map((a) =>
    agentSummary({
      handle: a.handle,
      archivedAt: a.archived ? "2026-11-01T00:00:00.000Z" : null,
    }),
  );
  const api = setup(
    {
      "GET /api/agents?ended=exclude": () =>
        json({ agents: summaries.filter((a) => !a.archivedAt), running: { count: 0 } }),
      "GET /api/agents?ended=only": () =>
        json({ agents: summaries.filter((a) => a.archivedAt), more: false, running: { count: 0 } }),
    },
    detail({ agents, profiles: ["designer", "reviewer"] }),
  );
  const { router } = renderApp("/kits/acme", alice);
  await displayName();
  await userEvent.click(screen.getByRole("button", { name: "Delete…" }));
  const refusal = await screen.findByRole("alertdialog", { name: "Delete kit acme" });
  expect(refusal).toHaveTextContent(
    "Can't delete acme: @dev1, @dev2 (archived), @dev3, @dev4, @dev5, @dev6, @dev7, @dev8 and 3 more.",
  );
  await waitFor(() =>
    expect(within(refusal).getByRole("link", { name: "@dev1" })).toHaveAttribute(
      "href",
      `/agents/${refFor("dev1")}/config`,
    ),
  );
  expect(within(refusal).getAllByRole("link")).toHaveLength(8);
  await userEvent.click(within(refusal).getByRole("button", { name: "Show all" }));
  expect(within(refusal).getAllByRole("link")).toHaveLength(11);
  expect(within(refusal).getByRole("link", { name: "designer" })).toHaveAttribute(
    "href",
    "/profiles/designer",
  );
  expect(
    within(refusal)
      .getAllByRole("button")
      .map((b) => b.textContent),
  ).toEqual(["Close"]);
  await userEvent.click(within(refusal).getByRole("button", { name: "Close" }));
  expect(api.calls.some((c) => c.method === "DELETE")).toBe(false);
  expect(router.state.location.pathname).toBe("/kits/acme");
});

test("Delete of a free kit is a destructive confirm naming the files; it lands on the list", async () => {
  const api = setup({ "DELETE /api/kits/acme": () => json(null, 204) });
  const { router } = renderApp("/kits/acme", alice);
  await displayName();
  await userEvent.click(screen.getByRole("button", { name: "Delete…" }));
  const dialog = await screen.findByRole("alertdialog", { name: "Delete kit acme?" });
  expect(dialog).toHaveTextContent("/h/of/kits/acme");
  expect(dialog).toHaveTextContent("kit.yaml and mcp.json");
  await userEvent.click(within(dialog).getByRole("button", { name: "Delete kit acme" }));
  expect(await screen.findByText("Deleted acme.")).toBeInTheDocument();
  expect(api.calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
  expect(router.state.location.pathname).toBe("/kits");
});

test("a 409 kit_in_use turns the confirm into the refusal", async () => {
  setup({
    "DELETE /api/kits/acme": () =>
      json(
        {
          error: {
            code: "kit_in_use",
            message: "Kit acme is in use.",
            agents: [{ handle: "dev1", archived: true }],
            profiles: [],
          },
        },
        409,
      ),
  });
  renderApp("/kits/acme", alice);
  await displayName();
  await userEvent.click(screen.getByRole("button", { name: "Delete…" }));
  const dialog = await screen.findByRole("alertdialog", { name: "Delete kit acme?" });
  await userEvent.click(within(dialog).getByRole("button", { name: "Delete kit acme" }));
  const refusal = await screen.findByRole("alertdialog", { name: "Delete kit acme" });
  expect(refusal).toHaveTextContent("Can't delete acme: @dev1 (archived).");
});

test("a 409 kit_in_use carried only by a Chief of Staff the viewer can't see names its owner label", async () => {
  setup({
    "DELETE /api/kits/acme": () =>
      json(
        {
          error: {
            code: "kit_in_use",
            message: "Kit acme is in use. Carried by: Or's Chief of Staff.",
            agents: [],
            profiles: [],
            chiefsOfStaff: ["Or's Chief of Staff"],
          },
        },
        409,
      ),
  });
  renderApp("/kits/acme", alice);
  await displayName();
  await userEvent.click(screen.getByRole("button", { name: "Delete…" }));
  const dialog = await screen.findByRole("alertdialog", { name: "Delete kit acme?" });
  await userEvent.click(within(dialog).getByRole("button", { name: "Delete kit acme" }));
  const refusal = await screen.findByRole("alertdialog", { name: "Delete kit acme" });
  expect(refusal).toHaveTextContent("Can't delete acme: Or's Chief of Staff.");
  expect(within(refusal).queryByRole("link")).toBeNull();
});

test("an unknown kit shows the not-found state", async () => {
  setup({
    "GET /api/kits/nope": () =>
      json({ error: { code: "kit_not_found", message: "Kit nope not found." } }, 404),
  });
  renderApp("/kits/nope", alice);
  expect(await screen.findByText("Kit not found.")).toBeInTheDocument();
});
