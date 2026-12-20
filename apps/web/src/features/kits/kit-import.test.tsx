import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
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
  act(() => closeSheet());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const summary = (name: string, displayName: string) => ({
  name,
  displayName,
  description: `${displayName} things.`,
  valid: true,
  issues: 0,
  carriedBy: { agents: 0, profiles: 0 },
});
const detail = (name: string, displayName: string) => ({
  kit: {
    name,
    displayName,
    description: `${displayName} things.`,
    valid: true,
    carriedBy: { agents: 0, profiles: 0 },
    files: [
      { file: "kit.yaml", content: `display_name: ${displayName}\n`, hash: "h1" },
      { file: "mcp.json", content: null, hash: null },
    ],
    issues: [],
    config: { display_name: displayName },
    bundledSkills: [],
    carriers: { agents: [], profiles: [] },
  },
});
const refusal = (status: number, code: string, message: string) =>
  json({ error: { code, message } }, status);
const zip = (name: string) =>
  new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], name, { type: "application/zip" });

/** The Kits list holding `tools`; a successful import adds `research` to what the list answers. */
function setupList(answer: () => Response) {
  const rows = [summary("tools", "Tools")];
  const api = mockApi({
    "GET /api/kits": () => json({ kits: rows }),
    "POST /api/kits/import": async () => {
      const r = answer();
      if (r.ok) rows.push(summary("research", "Research"));
      return r;
    },
  });
  renderApp("/kits", alice);
  return api;
}
const imports = (api: ReturnType<typeof mockApi>) =>
  api.calls.filter((c) => c.method === "POST" && c.url === "/api/kits/import");
async function importFile(file: File) {
  await screen.findByText("Tools");
  await userEvent.upload(screen.getByLabelText("Import", { selector: "input" }), file);
}

test("Export downloads <name>.brownie-kit.zip", async () => {
  const api = mockApi({
    "GET /api/kits/research": () => json(detail("research", "Research")),
    "GET /api/kits/research/export": () =>
      new Response(new Uint8Array([0x50, 0x4b]), {
        headers: { "content-type": "application/zip" },
      }),
    "GET /api/kits": () => json({ kits: [] }),
    "GET /api/library/skills": () => json({ hostDir: "/s", groups: [] }),
    "GET /api/secrets": () => json({ secrets: [] }),
  });
  const saved: { name: string; href: string }[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    saved.push({ name: this.download, href: this.href });
  });
  URL.createObjectURL = vi.fn(() => "blob:research-zip");
  URL.revokeObjectURL = vi.fn();
  renderApp("/kits/research", alice);
  await userEvent.click(await screen.findByRole("button", { name: "Export" }));
  await waitFor(() =>
    expect(saved).toEqual([{ name: "research.brownie-kit.zip", href: "blob:research-zip" }]),
  );
  expect(api.calls.filter((c) => c.url === "/api/kits/research/export")).toHaveLength(1);
});

test("Import shows 'Imported kit research' and the row appears", async () => {
  const api = setupList(() => json(detail("research", "Research"), 201));
  await importFile(zip("research.brownie-kit.zip"));
  expect(await screen.findByText("Imported kit research")).toBeInTheDocument();
  expect(await screen.findByText("Research")).toBeInTheDocument();
  expect(imports(api)).toHaveLength(1);
});

test("importing over an existing name is refused with the rename-or-delete copy and changes nothing", async () => {
  setupList(() =>
    refusal(409, "name_taken", "A kit named tools already exists. Rename or delete it first."),
  );
  await importFile(zip("tools.brownie-kit.zip"));
  expect(
    await screen.findByText("A kit named tools already exists. Rename or delete it first."),
  ).toBeInTheDocument();
  expect(screen.getAllByText("Tools")).toHaveLength(1);
  expect(screen.queryByText("Research")).not.toBeInTheDocument();
});

test("a profile zip imported as a kit is refused", async () => {
  const message = "This is a profile export, not a kit export. Import it as a profile.";
  setupList(() => refusal(422, "bad_export", message));
  await importFile(zip("writer.brownie-profile.zip"));
  expect(await screen.findByText(message)).toBeInTheDocument();
  expect(screen.queryByText("Research")).not.toBeInTheDocument();
});

test("an import naming what this server lacks shows the server's one message naming every missing item", async () => {
  const message =
    "This kit needs the secrets SEC_A and SEC_B and the Library skill nope, which this server doesn't have. Add them first.";
  setupList(() => refusal(400, "invalid_config", message));
  await importFile(zip("needy.brownie-kit.zip"));
  expect(await screen.findByText(message)).toBeInTheDocument();
  expect(screen.queryByText("Research")).not.toBeInTheDocument();
});
