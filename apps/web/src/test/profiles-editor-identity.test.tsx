import type { ProfileConfigResponse } from "@brownie/shared";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { CONFIG_PAGE_MSG } from "@/features/config/messages";
import { json, type MockApi, mockApi } from "@/test/mock-api";
import { alice, renderApp } from "@/test/render-app";

vi.mock("@/components/code-editor/code-editor", () =>
  Promise.reject(new Error("Failed to fetch dynamically imported module")),
);
vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
vi.mock("@/lib/ws", () => ({
  connectWs: () => ({ close() {}, status: () => "open", send: () => true }),
}));
afterEach(() => vi.unstubAllGlobals());

const YAML = "display_name: Designer\ndescription: Reviews designs.\n";
const detail = () => ({
  profile: {
    name: "designer",
    issues: [],
    spawnableBy: [],
    avatar: { version: null, tooLarge: false },
    config: {
      displayName: "Designer",
      description: "Reviews designs.",
      harness: "claude",
      permissionMode: "auto",
      skills: [],
      kits: [],
      secrets: {},
      env: {},
    },
    files: [
      { file: "profile.yaml", content: YAML, hash: "h-y1" },
      { file: "AGENTS.md", content: "# Designer\n", hash: "h-a1" },
      { file: "settings.json", content: "{}\n", hash: "h-s1" },
      { file: "mcp.json", content: null, hash: null },
    ],
  },
});
const config = (): ProfileConfigResponse => ({
  host: { sysbox: "present", defaultImage: "ghcr.io/usebrownie/brownie/base:main" },
  doc: {
    yaml: { harness: "claude", display_name: "Designer", description: "Reviews designs." },
    settings: {},
    mcp: { mcpServers: {} },
  },
  hashes: {
    "profile.yaml": "h-y1",
    "settings.json": "h-s1",
    "codex.toml": null,
    "antigravity.json": null,
    "mcp.json": null,
  },
  issues: [],
  bundledSkills: [],
});

let api: MockApi;
beforeEach(() => {
  api = mockApi({
    "GET /api/profiles/designer": () => json(detail()),
    "GET /api/profiles/designer/config": () => json(config()),
    "PUT /api/profiles/designer/config": () =>
      json({
        hashes: {
          "profile.yaml": "h-y2",
          "settings.json": "h-s1",
          "codex.toml": null,
          "antigravity.json": null,
          "mcp.json": null,
        },
        issues: [],
      }),
    "GET /api/library/skills": () => json({ hostDir: "/s", groups: [] }),
    "GET /api/secrets": () => json({ secrets: [] }),
    "GET /api/profiles": () => json({ dir: "/p", profiles: [] }),
  });
});

async function open() {
  renderApp("/profiles/designer", alice);
  await screen.findByRole("heading", { level: 2, name: "Profile" });
  return {
    displayName: screen.getByRole("textbox", { name: "Display name" }) as HTMLInputElement,
    description: screen.getByRole("textbox", { name: "Description" }) as HTMLInputElement,
  };
}

test("the identity block: display name, the permanent folder line, then the description", async () => {
  const f = await open();
  expect(f.displayName).toHaveValue("Designer");
  expect(f.displayName).toHaveAttribute("placeholder", "designer");
  expect(f.displayName).toHaveAccessibleDescription(/designer\s*Can't be changed later\./);
  expect(f.description).toHaveValue("Reviews designs.");
  // Names are permanent: the identity block offers no Rename or Change.
  const identity = screen.getByRole("heading", { level: 2, name: "Profile" }).closest("section");
  expect(within(identity as HTMLElement).queryAllByRole("button")).toHaveLength(0);
});

test("pasting a line break into the description: One line only. on blur, and an edit fixes it", async () => {
  const f = await open();
  await userEvent.clear(f.description);
  await userEvent.click(f.description);
  await userEvent.paste("a\nb");
  // Validated when left, never while typing.
  expect(screen.queryByText("One line only.")).toBeNull();
  await userEvent.tab();
  expect(await screen.findByText("One line only.")).toBeInTheDocument();
  expect(f.description).toHaveAttribute("aria-invalid", "true");
  await userEvent.clear(f.description);
  await userEvent.type(f.description, "ab");
  expect(screen.queryByText("One line only.")).toBeNull();
});

test("an emptied description: Add a one-line description. on blur", async () => {
  const f = await open();
  await userEvent.clear(f.description);
  await userEvent.tab();
  expect(await screen.findByText("Add a one-line description.")).toBeInTheDocument();
});

test("the counter shows from 160 characters; over 200 is refused on blur", async () => {
  const f = await open();
  await userEvent.clear(f.description);
  await userEvent.click(f.description);
  await userEvent.paste("x".repeat(159));
  expect(screen.queryByText("159/200")).toBeNull();
  await userEvent.type(f.description, "x");
  expect(screen.getByText("160/200")).toBeInTheDocument();
  expect(f.description).toHaveAccessibleDescription("160/200");
  await userEvent.paste("y".repeat(41));
  await userEvent.tab();
  expect(await screen.findByText("200 characters at most.")).toBeInTheDocument();
  expect(screen.getByText("201/200")).toBeInTheDocument();
});

test("Save sends the display name and the description in profile.yaml's doc", async () => {
  const f = await open();
  await userEvent.clear(f.displayName);
  await userEvent.type(f.displayName, "Design reviewer");
  await userEvent.clear(f.description);
  await userEvent.type(f.description, "Reviews UI against DESIGN.md.");
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() =>
    expect(
      api.calls.filter((c) => c.method === "PUT" && c.url === "/api/profiles/designer/config"),
    ).toHaveLength(1),
  );
  const put = api.calls.find((c) => c.method === "PUT");
  expect(put?.body).toMatchObject({
    doc: {
      yaml: { display_name: "Design reviewer", description: "Reviews UI against DESIGN.md." },
    },
  });
  const footer = screen.queryByRole("region", { name: "Save" }) as HTMLElement;
  expect(await within(footer).findByText(CONFIG_PAGE_MSG.saved)).toBeInTheDocument();
});

test("an emptied display name removes the key: the folder name applies", async () => {
  const f = await open();
  await userEvent.clear(f.displayName);
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(api.calls.some((c) => c.method === "PUT")).toBe(true));
  const put = api.calls.find((c) => c.method === "PUT")?.body;
  expect(put).toMatchObject({ doc: { yaml: { description: "Reviews designs." } } });
  expect(put).not.toHaveProperty("doc.yaml.display_name");
});

test("Run settings read Claude Code default for unset keys, with no credential row", async () => {
  await open();
  const run = screen.getByRole("heading", { level: 2, name: "Run settings" }).closest("section");
  expect(within(run as HTMLElement).getAllByText("Claude Code default").length).toBeGreaterThan(0);
  expect(within(run as HTMLElement).queryByText("Credential")).toBeNull();
  expect(screen.queryByRole("heading", { level: 2, name: "Spawning" })).toBeNull();
});
