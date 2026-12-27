import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { clearDraft } from "@/features/sheets/drafts";
import { closeSheet, getSheetState } from "@/features/sheets/sheet-store";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { json, mockApi } from "@/test/mock-api";
import { alice, renderApp } from "@/test/render-app";

vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
vi.mock("@/lib/ws", () => ({
  connectWs: () => ({ close() {}, status: () => "open", send: () => true }),
}));
beforeEach(() => {
  fakeMatchMedia.install(false);
  clearDraft("new-kit");
});
afterEach(() => {
  act(() => closeSheet());
  vi.unstubAllGlobals();
});

const kit = (
  p: Partial<{
    name: string;
    displayName: string;
    description: string;
    valid: boolean;
    issues: number;
    carriedBy: { agents: number; profiles: number };
  }>,
) => ({
  name: "github",
  displayName: "GitHub",
  description: "GitHub access",
  valid: true,
  issues: 0,
  carriedBy: { agents: 0, profiles: 0 },
  ...p,
});
const defaultKit = kit({
  name: "default",
  displayName: "default",
  description: "Every agent carries this kit first.",
  carriedBy: { agents: 14, profiles: 3 },
});
const detailOf = (name: string, displayName: string, description = "") => ({
  kit: {
    name,
    displayName,
    description,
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

const rowOf = async (name: string) =>
  (await screen.findByText(name, { selector: "[data-slot=kit-display-name]" })).closest(
    "li",
  ) as HTMLElement;
const sheetOf = () => screen.findByRole("dialog", { name: "New kit" });

test("list header: the Library h1, then New kit, named and with a tooltip", async () => {
  mockApi({ "GET /api/kits": () => json({ kits: [defaultKit] }) });
  renderApp("/kits", alice);
  await screen.findByRole("heading", { level: 1, name: "Library" });
  const button = screen.getAllByRole("button", { name: "New kit" })[0] as HTMLElement;
  expect(button).toHaveAttribute("aria-label", "New kit");
  await userEvent.hover(button);
  expect(await screen.findByRole("tooltip")).toHaveTextContent("New kit");
});

test("empty state: the default row, then one muted line and a primary New kit", async () => {
  mockApi({ "GET /api/kits": () => json({ kits: [defaultKit] }) });
  renderApp("/kits", alice);
  const row = await rowOf("default");
  expect(within(row).getByText("Always included")).toBeInTheDocument();
  const line = await screen.findByText(
    "No other kits yet. A kit is a set of tools, secrets and skills that agents share.",
  );
  const empty = line.parentElement as HTMLElement;
  const create = within(empty).getByRole("button", { name: "New kit" });
  expect(create).toHaveAttribute("data-variant", "default");
  await userEvent.click(create);
  expect(await within(await sheetOf()).findByRole("form", { name: "New kit" })).toBeInTheDocument();
});

test("rows: default pinned first with Always included and no Delete; others show carriers and issues as text", async () => {
  mockApi({
    "GET /api/kits": () =>
      json({
        kits: [
          kit({
            name: "acme",
            displayName: "Acme",
            description: "Acme repo access",
            valid: false,
            issues: 2,
            carriedBy: { agents: 4, profiles: 2 },
          }),
          defaultKit,
          kit({
            name: "solo",
            displayName: "Solo",
            issues: 1,
            carriedBy: { agents: 1, profiles: 0 },
          }),
        ],
      }),
  });
  renderApp("/kits", alice);
  const acme = await rowOf("Acme");
  const def = await rowOf("default");
  expect((acme.parentElement as HTMLElement).firstElementChild).toBe(def);
  expect(within(def).getByText("Always included")).toBeInTheDocument();
  expect(within(def).queryByRole("button", { name: /delete/i })).toBeNull();
  expect(within(def).queryByText(/agents ·/)).toBeNull();
  expect(
    screen.queryByText(
      "No other kits yet. A kit is a set of tools, secrets and skills that agents share.",
    ),
  ).toBeNull();

  // The permanent name in mono beneath the display name.
  const mono = within(acme).getByText("acme");
  expect(
    within(acme).getByText("Acme").compareDocumentPosition(mono) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(within(acme).getByText("4 agents · 2 profiles")).toBeInTheDocument();
  expect(within(acme).getByText("2 issues")).toBeInTheDocument();
  expect(within(acme).queryByText("Always included")).toBeNull();

  const solo = await rowOf("Solo");
  expect(within(solo).getByText("1 agent")).toBeInTheDocument();
  expect(within(solo).getByText("1 issue")).toBeInTheDocument();
});

test("list: a failed load says so", async () => {
  mockApi({ "GET /api/kits": () => json({ error: { code: "x", message: "boom" } }, 500) });
  renderApp("/kits", alice);
  expect(await screen.findByText("Couldn't load kits.")).toBeInTheDocument();
});

test("new kit: typing Acme Repo derives acme-repo; Change shows the folder name; Create posts and lists it", async () => {
  const kits = [defaultKit];
  const api = mockApi({
    "GET /api/kits": () => json({ kits }),
    "POST /api/kits": () => {
      kits.push(kit({ name: "acme-repo", displayName: "Acme Repo", description: "" }));
      return json(detailOf("acme-repo", "Acme Repo"), 201);
    },
    "GET /api/kits/acme-repo": () => json(detailOf("acme-repo", "Acme Repo")),
  });
  const { router } = renderApp("/kits", alice);
  await rowOf("default");
  await userEvent.click(screen.getAllByRole("button", { name: "New kit" })[0] as HTMLElement);
  const d = await sheetOf();
  await userEvent.type(await within(d).findByLabelText("Display name"), "Acme Repo");
  expect(within(d).getByText("Can't be changed later.")).toBeInTheDocument();
  expect(within(d).getByLabelText("Description")).toBeInTheDocument();
  await userEvent.click(within(d).getByRole("button", { name: "Change" }));
  expect(within(d).getByLabelText("Folder name")).toHaveValue("acme-repo");
  await userEvent.click(within(d).getByRole("button", { name: "Create kit" }));
  // The sheet closes (its exit animation never ends in jsdom, so read the store).
  await waitFor(() => expect(getSheetState().parent).toBeUndefined());
  const post = api.calls.find((c) => c.method === "POST" && c.url === "/api/kits");
  expect(post?.body).toEqual({ name: "acme-repo", displayName: "Acme Repo" });
  // The editor opens on the new kit (as New profile does).
  await waitFor(() => expect(router.state.location.pathname).toBe("/kits/acme-repo"));
  expect(await screen.findByRole("heading", { level: 1, name: "Acme Repo" })).toBeInTheDocument();
});

test("rows link to the kit's editor; an empty description renders no paragraph", async () => {
  mockApi({
    "GET /api/kits": () => json({ kits: [defaultKit, kit({ description: "" })] }),
  });
  renderApp("/kits", alice);
  const row = await rowOf("GitHub");
  expect(within(row).getByRole("link", { name: "GitHub" })).toHaveAttribute("href", "/kits/github");
  expect(row.querySelector("p")).toBeNull();
  const def = await rowOf("default");
  expect(within(def).getByRole("link", { name: "default" })).toHaveAttribute(
    "href",
    "/kits/default",
  );
});

test("new kit: a description is sent in the POST body", async () => {
  const api = mockApi({
    "GET /api/kits": () => json({ kits: [defaultKit] }),
    "POST /api/kits": () => json(detailOf("acme", "Acme", "Acme repo access"), 201),
    "GET /api/kits/acme": () => json(detailOf("acme", "Acme", "Acme repo access")),
  });
  renderApp("/kits", alice);
  await rowOf("default");
  await userEvent.click(screen.getAllByRole("button", { name: "New kit" })[0] as HTMLElement);
  const d = await sheetOf();
  await userEvent.type(await within(d).findByLabelText("Display name"), "Acme");
  await userEvent.type(within(d).getByLabelText("Description"), "  Acme repo access ");
  await userEvent.click(within(d).getByRole("button", { name: "Create kit" }));
  await waitFor(() => expect(api.calls.some((c) => c.method === "POST")).toBe(true));
  const post = api.calls.find((c) => c.method === "POST" && c.url === "/api/kits");
  expect(post?.body).toEqual({
    name: "acme",
    displayName: "Acme",
    description: "Acme repo access",
  });
});

test("new kit: a hand-typed folder name says what's wrong; a taken or reserved one is in use", async () => {
  mockApi({ "GET /api/kits": () => json({ kits: [defaultKit, kit({})] }) });
  renderApp("/kits", alice);
  await rowOf("GitHub");
  await userEvent.click(screen.getByRole("button", { name: "New kit" }));
  const d = await sheetOf();
  // github is taken, so the derived name gets -2.
  await userEvent.type(await within(d).findByLabelText("Display name"), "GitHub");
  expect(within(d).getByText("github-2")).toBeInTheDocument();
  await userEvent.click(within(d).getByRole("button", { name: "Change" }));
  const folder = within(d).getByLabelText("Folder name");
  await userEvent.clear(folder);
  await userEvent.type(folder, "Bad_Name");
  await userEvent.click(within(d).getByRole("button", { name: "Create kit" }));
  expect(await within(d).findByText("Use lowercase letters, digits, -.")).toBeInTheDocument();
  await userEvent.clear(folder);
  await userEvent.type(folder, "github");
  await userEvent.click(within(d).getByRole("button", { name: "Create kit" }));
  expect(await within(d).findByText("Name already in use.")).toBeInTheDocument();
  await userEvent.clear(folder);
  await userEvent.type(folder, "default");
  await userEvent.click(within(d).getByRole("button", { name: "Create kit" }));
  expect(await within(d).findByText("Name already in use.")).toBeInTheDocument();
  // `new` is reserved too (the web's static route beside /kits/$name).
  await userEvent.clear(folder);
  await userEvent.type(folder, "new");
  expect(within(d).queryByText("Name already in use.")).toBeNull();
  await userEvent.click(within(d).getByRole("button", { name: "Create kit" }));
  expect(await within(d).findByText("Name already in use.")).toBeInTheDocument();
});

test("new kit: the server's folder_exists reads Name already in use.", async () => {
  mockApi({
    "GET /api/kits": () => json({ kits: [defaultKit] }),
    "POST /api/kits": () =>
      json(
        {
          error: {
            code: "folder_exists",
            message: "A kit with this name exists.",
            fields: { name: "A kit with this name exists." },
          },
        },
        409,
      ),
  });
  renderApp("/kits", alice);
  await rowOf("default");
  await userEvent.click(screen.getAllByRole("button", { name: "New kit" })[0] as HTMLElement);
  const d = await sheetOf();
  await userEvent.type(await within(d).findByLabelText("Display name"), "Acme");
  await userEvent.click(within(d).getByRole("button", { name: "Create kit" }));
  expect(await within(d).findByText("Name already in use.")).toBeInTheDocument();
  expect(within(d).getByLabelText("Folder name")).toHaveValue("acme");
});
