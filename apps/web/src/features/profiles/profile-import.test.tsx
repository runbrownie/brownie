import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { resetToasts } from "@/components/ui/toaster";
import { closeSheet } from "@/features/sheets/sheet-store";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { json, mockApi } from "@/test/mock-api";
import { alice, renderApp } from "@/test/render-app";

vi.mock("@/components/code-editor/code-editor", () =>
  Promise.reject(new Error("Failed to fetch dynamically imported module")),
);
vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
vi.mock("@/lib/ws", () => ({
  connectWs: () => ({ close() {}, status: () => "open", send: () => true }),
}));
beforeEach(() => fakeMatchMedia.install(false));
afterEach(() => {
  resetToasts();
  toast.dismiss();
  act(() => closeSheet());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const summary = (name: string, displayName: string) => ({
  name,
  displayName,
  description: `${displayName} things.`,
  harness: "claude",
  errors: 0,
  warnings: 0,
  spawnableBy: 0,
  secretEnvNames: [],
});
const detail = (name: string, displayName: string) => ({
  profile: {
    name,
    issues: [],
    spawnableBy: [],
    avatar: { version: null, tooLarge: false },
    config: {
      displayName,
      description: `${displayName} things.`,
      harness: "claude",
      permissionMode: "auto",
      skills: [],
      kits: [],
      secrets: {},
      env: {},
    },
    files: [
      { file: "profile.yaml", content: `description: ${displayName} things.\n`, hash: "h-y" },
      { file: "AGENTS.md", content: "# a\n", hash: "h-a" },
      { file: "settings.json", content: null, hash: null },
      { file: "mcp.json", content: null, hash: null },
    ],
  },
});
const refusal = (status: number, code: string, message: string) =>
  json({ error: { code, message } }, status);
const zip = (name: string) =>
  new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], name, { type: "application/zip" });

/** The Profiles list holding `writer`; a successful import adds `research` to what the list answers. */
function setupList(answer: () => Response) {
  const rows = [summary("writer", "Writer")];
  const api = mockApi({
    "GET /api/profiles": () => json({ profiles: rows }),
    "POST /api/profiles/import": async () => {
      const r = answer();
      if (r.ok) rows.push(summary("research", "Research"));
      return r;
    },
  });
  renderApp("/profiles", alice);
  return api;
}
const imports = (api: ReturnType<typeof mockApi>) =>
  api.calls.filter((c) => c.method === "POST" && c.url === "/api/profiles/import");
async function importFile(file: File) {
  await screen.findByText("Writer");
  await userEvent.upload(screen.getByLabelText("Import", { selector: "input" }), file);
}

test("Export downloads <name>.brownie-profile.zip", async () => {
  const api = mockApi({
    "GET /api/profiles/research": () => json(detail("research", "Research")),
    "GET /api/profiles/research/config": () =>
      json({
        doc: { yaml: {}, settings: {}, mcp: { mcpServers: {} } },
        hashes: {},
        issues: [],
        bundledSkills: [],
      }),
    "GET /api/profiles/research/export": () =>
      new Response(new Uint8Array([0x50, 0x4b]), {
        headers: { "content-type": "application/zip" },
      }),
    "GET /api/library/skills": () => json({ hostDir: "/s", groups: [] }),
    "GET /api/secrets": () => json({ secrets: [] }),
    "GET /api/profiles": () => json({ profiles: [] }),
  });
  const saved: { name: string; href: string }[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    saved.push({ name: this.download, href: this.href });
  });
  URL.createObjectURL = vi.fn(() => "blob:research-zip");
  URL.revokeObjectURL = vi.fn();
  renderApp("/profiles/research", alice);
  await userEvent.click(await screen.findByRole("button", { name: "Export" }));
  await waitFor(() =>
    expect(saved).toEqual([{ name: "research.brownie-profile.zip", href: "blob:research-zip" }]),
  );
  expect(api.calls.filter((c) => c.url === "/api/profiles/research/export")).toHaveLength(1);
});

test("Import shows 'Imported profile research' and the row appears", async () => {
  const api = setupList(() => json(detail("research", "Research"), 201));
  await importFile(zip("research.brownie-profile.zip"));
  expect(await screen.findByText("Imported profile research")).toBeInTheDocument();
  expect(await screen.findByText("Research")).toBeInTheDocument();
  expect(imports(api)).toHaveLength(1);
});

test("importing over an existing name is refused with the rename-or-delete copy and changes nothing", async () => {
  setupList(() =>
    refusal(409, "name_taken", "A profile named writer already exists. Rename or delete it first."),
  );
  await importFile(zip("writer.brownie-profile.zip"));
  expect(
    await screen.findByText("A profile named writer already exists. Rename or delete it first."),
  ).toBeInTheDocument();
  expect(screen.getAllByText("Writer")).toHaveLength(1);
  expect(screen.queryByText("Research")).not.toBeInTheDocument();
});

test("a kit zip imported as a profile is refused", async () => {
  const message = "This is a kit export, not a profile export. Import it as a kit.";
  setupList(() => refusal(422, "bad_export", message));
  await importFile(zip("tools.brownie-kit.zip"));
  expect(await screen.findByText(message)).toBeInTheDocument();
  expect(screen.queryByText("Research")).not.toBeInTheDocument();
});

test("an import naming what this server lacks shows the server's one message naming every missing item", async () => {
  const message =
    "This profile needs the secret GITHUB_TOKEN and the kit research, which this server doesn't have. Add them first.";
  setupList(() => refusal(400, "invalid_config", message));
  await importFile(zip("needy.brownie-profile.zip"));
  expect(await screen.findByText(message)).toBeInTheDocument();
  expect(screen.queryByText("Research")).not.toBeInTheDocument();
});

test("importing a profile that names a Host runner asks for the risk acknowledgement, then imports", async () => {
  const rows = [summary("writer", "Writer")];
  const api = mockApi({
    "GET /api/profiles": () => json({ profiles: rows }),
    "POST /api/profiles/import": () =>
      json(
        {
          error: {
            code: "invalid_config",
            message: "The configuration has errors.",
            name: "research",
            issues: [
              {
                severity: "error",
                file: "profile.yaml",
                path: "runner",
                message: "Running Codex on a Host runner needs your explicit acknowledgement.",
              },
            ],
          },
        },
        400,
      ),
    "POST /api/profiles/import?": () => {
      rows.push(summary("research", "Research"));
      return json(detail("research", "Research"), 201);
    },
  });
  renderApp("/profiles", alice);
  // A download that was renamed still titles the dialog with the archive's own name.
  await importFile(zip("research (1).zip"));
  const dialog = await screen.findByRole("alertdialog");
  expect(within(dialog).getByText("Import research?")).toBeVisible();
  expect(dialog).toHaveTextContent("It runs Codex on This machine (Host).");
  expect(dialog).toHaveTextContent("Codex will run directly on this machine with full access.");
  // Nothing is imported until the box is ticked.
  await userEvent.click(within(dialog).getByRole("button", { name: "Import profile" }));
  expect(await within(dialog).findByText("Confirm you understand the risk first.")).toBeVisible();
  expect(imports(api)).toHaveLength(1);
  await userEvent.click(
    within(dialog).getByRole("checkbox", {
      name: "I understand agents from this profile can read and change anything on this machine that the user running Brownie can.",
    }),
  );
  await userEvent.click(within(dialog).getByRole("button", { name: "Import profile" }));
  expect(await screen.findByText("Imported profile research")).toBeInTheDocument();
  expect(
    api.calls.filter((c) => c.url === "/api/profiles/import?acknowledgedRisk=codex-local"),
  ).toHaveLength(1);
  expect(await screen.findByText("Research")).toBeInTheDocument();
});
