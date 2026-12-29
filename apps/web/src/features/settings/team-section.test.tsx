import type { TeamSettingsDto } from "@brownie/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { teamSettingsQueryOptions } from "@/features/settings/api";
import { json, mockApi } from "@/test/mock-api";
import { TeamSection } from "./team-section";

// jsdom has no canvas: the crop's two PNGs are made at the render boundary.
vi.mock("./icon-render", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./icon-render")>()),
  renderIcon: async () => new Blob(["icon-png"], { type: "image/png" }),
  renderMaskable: async () => new Blob(["maskable-png"], { type: "image/png" }),
}));

const { createObjectURL, revokeObjectURL } = URL;
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  URL.createObjectURL = createObjectURL;
  URL.revokeObjectURL = revokeObjectURL;
});

const settings = (o: Partial<TeamSettingsDto> = {}): TeamSettingsDto => ({
  name: "",
  warmWindowMinutes: 70,
  loopGuardMessages: 10,
  loopGuardWindowMinutes: 10,
  updatedAt: null,
  updatedBy: null,
  ...o,
});

function renderSection(s: TeamSettingsDto) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
  qc.setQueryData(teamSettingsQueryOptions.queryKey, s);
  return render(
    <QueryClientProvider client={qc}>
      <TeamSection />
    </QueryClientProvider>,
  );
}

test("Settings → Team shows no agent defaults", () => {
  mockApi({});
  renderSection(settings());
  expect(screen.queryByRole("group", { name: "Defaults for agents" })).toBeNull();
  expect(screen.getByRole("spinbutton", { name: "Warm window" })).toHaveValue(70);
  expect(screen.getByRole("spinbutton", { name: "Loop guard limit" })).toHaveValue(10);
  expect(screen.getByRole("spinbutton", { name: "Loop guard window" })).toHaveValue(10);
  for (const name of ["Model", "Effort", "Image", "Default credential"])
    expect(screen.queryByRole("combobox", { name })).toBeNull();
  expect(screen.queryByRole("textbox", { name: "Image" })).toBeNull();
});

test("saving sends only the changed operating settings", async () => {
  const api = mockApi({
    "PATCH /api/settings/team": () => json(settings({ warmWindowMinutes: 90 })),
  });
  renderSection(settings());
  const warm = screen.getByRole("spinbutton", { name: "Warm window" });
  await userEvent.clear(warm);
  await userEvent.type(warm, "90");
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(api.calls.filter((c) => c.method === "PATCH")).toHaveLength(1));
  expect(api.calls.find((c) => c.method === "PATCH")?.body).toEqual({ warmWindowMinutes: 90 });
  expect(screen.queryByText(/^Restarts/)).toBeNull();
});

// ---- Workspace and Apps groups (design §9) ----

const discovery = (o: { name?: string; iconUrl?: string | null; origins?: string[] } = {}) => ({
  contract: { version: 1, min: 1 },
  server: { version: "1" },
  origin: "https://x.example",
  team: {
    name: o.name ?? "Brownie",
    iconUrl: o.iconUrl ?? null,
    maskableIconUrl: o.iconUrl ?? null,
  },
  push: { key: "k" },
  allowed: true,
  apps: { origins: o.origins ?? ["https://web.runbrownie.com"] },
});

test("a renamed team is saved by the save bar", async () => {
  const api = mockApi({
    "GET /api/shell": () => json(discovery()),
    "PATCH /api/settings/team": () => json(settings({ name: "mindmount" })),
  });
  renderSection(settings());
  expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  await userEvent.type(screen.getByRole("textbox", { name: "Name" }), "mindmount");
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(api.calls.some((c) => c.method === "PATCH")).toBe(true));
  expect(api.calls.find((c) => c.method === "PATCH")?.body).toEqual({ name: "mindmount" });
});

test("a name over 40 characters shows the error and isn't sent", async () => {
  const api = mockApi({ "GET /api/shell": () => json(discovery()) });
  renderSection(settings());
  await userEvent.click(screen.getByRole("textbox", { name: "Name" }));
  await userEvent.paste("x".repeat(41));
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  // (The save bar keeps its own, empty, alert region.)
  await waitFor(() =>
    expect(screen.getAllByRole("alert").map((a) => a.textContent)).toContain(
      "Use 40 characters or fewer.",
    ),
  );
  expect(api.calls.filter((c) => c.method === "PATCH")).toHaveLength(0);
});

test("the counter shows from 32 characters", async () => {
  mockApi({ "GET /api/shell": () => json(discovery()) });
  renderSection(settings());
  const name = screen.getByRole("textbox", { name: "Name" });
  await userEvent.click(name);
  await userEvent.paste("x".repeat(31));
  expect(screen.queryByText("31 / 40")).toBeNull();
  await userEvent.paste("x");
  expect(screen.getByText("32 / 40")).toBeInTheDocument();
});

test("an image that is too small is refused before cropping", async () => {
  class SmallImage {
    naturalWidth = 100;
    naturalHeight = 100;
    onload: (() => void) | null = null;
    set src(_: string) {
      queueMicrotask(() => this.onload?.());
    }
  }
  vi.stubGlobal("Image", SmallImage);
  URL.createObjectURL = vi.fn(() => "blob:fake");
  URL.revokeObjectURL = vi.fn();
  mockApi({ "GET /api/shell": () => json(discovery()) });
  renderSection(settings());
  await userEvent.upload(
    screen.getByLabelText("Upload image"),
    new File([new Uint8Array(10)], "a.png", { type: "image/png" }),
  );
  expect(await screen.findByText("Use an image at least 256 × 256.")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Use this image" })).toBeNull();
});

test("a reset sends DELETE before the PATCH", async () => {
  const api = mockApi({
    "GET /api/shell": () => json(discovery({ iconUrl: "/api/team/icon/0123456789abcdef.png" })),
    "DELETE /api/team/icon": () => json(null, 204),
    "PATCH /api/settings/team": () => json(settings({ name: "mindmount" })),
  });
  renderSection(settings());
  await userEvent.click(await screen.findByRole("button", { name: "Reset to default" }));
  await userEvent.type(screen.getByRole("textbox", { name: "Name" }), "mindmount");
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(api.calls.some((c) => c.method === "PATCH")).toBe(true));
  const writes = api.calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.url}`);
  expect(writes).toEqual(["DELETE /api/team/icon", "PATCH /api/settings/team"]);
});

test("the Reset button only shows for a custom icon", async () => {
  mockApi({ "GET /api/shell": () => json(discovery()) });
  renderSection(settings());
  expect(await screen.findByText(/Brownie mark \(default\)/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Reset to default" })).toBeNull();
});

test("the Apps group is read only", async () => {
  mockApi({
    "GET /api/shell": () =>
      json(discovery({ origins: ["https://web.runbrownie.com", "https://apps.example.org"] })),
  });
  renderSection(settings());
  expect(await screen.findByText("Allow the Brownie app: On")).toBeInTheDocument();
  expect(screen.queryByRole("switch")).toBeNull();
  expect(screen.getByText("https://apps.example.org")).toBeInTheDocument();
  expect(screen.getByText("Set in this server's configuration.")).toBeInTheDocument();
});

test("the Apps group says Off when the Brownie app is not allowed", async () => {
  mockApi({ "GET /api/shell": () => json(discovery({ origins: [] })) });
  renderSection(settings());
  expect(await screen.findByText("Allow the Brownie app: Off")).toBeInTheDocument();
});

/** jsdom decodes no images: a stand-in `Image` that "loads" at `side` × `side`, and a fake object URL. */
function stubImage(side: number) {
  class FakeImage {
    naturalWidth = side;
    naturalHeight = side;
    onload: (() => void) | null = null;
    src = "";
    constructor() {
      let src = "";
      Object.defineProperty(this, "src", {
        get: () => src,
        set: (v: string) => {
          src = v;
          queueMicrotask(() => this.onload?.());
        },
      });
    }
  }
  vi.stubGlobal("Image", FakeImage);
  URL.createObjectURL = vi.fn(() => "blob:fake");
  URL.revokeObjectURL = vi.fn();
}

async function cropAnImage() {
  await userEvent.upload(
    screen.getByLabelText("Upload image"),
    new File([new Uint8Array(10)], "a.png", { type: "image/png" }),
  );
  await userEvent.click(await screen.findByRole("button", { name: "Use this image" }));
  await screen.findByRole("img", { name: "Current icon" });
}

test("Use this image, then Save, sends both PNGs as base64 in a PUT, then the PATCH", async () => {
  stubImage(400);
  const api = mockApi({
    "GET /api/shell": () => json(discovery()),
    "PUT /api/team/icon": () => json({ iconHash: "0123456789abcdef" }),
    "PATCH /api/settings/team": () => json(settings({ name: "mindmount" })),
  });
  renderSection(settings());
  await cropAnImage();
  await userEvent.type(screen.getByRole("textbox", { name: "Name" }), "mindmount");
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(api.calls.some((c) => c.method === "PATCH")).toBe(true));
  const writes = api.calls.filter((c) => c.method !== "GET");
  expect(writes.map((c) => `${c.method} ${c.url}`)).toEqual([
    "PUT /api/team/icon",
    "PATCH /api/settings/team",
  ]);
  expect(writes[0]?.body).toEqual({ icon: btoa("icon-png"), maskable: btoa("maskable-png") });
});

test("an icon saved before a failed PATCH still refreshes the team's identity", async () => {
  stubImage(400);
  const api = mockApi({
    "GET /api/shell": () => json(discovery()),
    "PUT /api/team/icon": () => json({ iconHash: "0123456789abcdef" }),
    "PATCH /api/settings/team": () => json({ error: { code: "internal", message: "no" } }, 500),
  });
  renderSection(settings());
  await cropAnImage();
  await userEvent.type(screen.getByRole("textbox", { name: "Name" }), "mindmount");
  const shellReads = () => api.calls.filter((c) => c.url === "/api/shell").length;
  const before = shellReads();
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  expect(await screen.findByText("Couldn't save. Try again.")).toBeInTheDocument();
  await waitFor(() => expect(shellReads()).toBeGreaterThan(before));
});

test("leaving with the crop open gives its image up", async () => {
  stubImage(400);
  mockApi({ "GET /api/shell": () => json(discovery()) });
  const { unmount } = renderSection(settings());
  await userEvent.upload(
    screen.getByLabelText("Upload image"),
    new File([new Uint8Array(10)], "a.png", { type: "image/png" }),
  );
  await screen.findByRole("button", { name: "Use this image" });
  act(() => unmount());
  expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:fake");
});

test("Save with the crop still open uses the image first, then sends the icon and the name", async () => {
  stubImage(400);
  const api = mockApi({
    "GET /api/shell": () => json(discovery()),
    "PUT /api/team/icon": () => json({ iconHash: "0123456789abcdef" }),
    "PATCH /api/settings/team": () => json(settings({ name: "mindmount" })),
  });
  renderSection(settings());
  await userEvent.type(screen.getByRole("textbox", { name: "Name" }), "mindmount");
  await userEvent.upload(
    screen.getByLabelText("Upload image"),
    new File([new Uint8Array(10)], "a.png", { type: "image/png" }),
  );
  await screen.findByRole("button", { name: "Use this image" });
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(api.calls.some((c) => c.method === "PATCH")).toBe(true));
  const writes = api.calls.filter((c) => c.method !== "GET");
  expect(writes.map((c) => `${c.method} ${c.url}`)).toEqual([
    "PUT /api/team/icon",
    "PATCH /api/settings/team",
  ]);
  expect(writes[0]?.body).toEqual({ icon: btoa("icon-png"), maskable: btoa("maskable-png") });
  expect(screen.queryByRole("button", { name: "Use this image" })).toBeNull();
});

test("an open crop alone shows the save bar, and Discard closes it", async () => {
  stubImage(400);
  mockApi({ "GET /api/shell": () => json(discovery()) });
  renderSection(settings());
  expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  await userEvent.upload(
    screen.getByLabelText("Upload image"),
    new File([new Uint8Array(10)], "a.png", { type: "image/png" }),
  );
  await screen.findByRole("button", { name: "Use this image" });
  expect(screen.getByRole("button", { name: "Save changes" })).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Discard" }));
  expect(screen.queryByRole("button", { name: "Use this image" })).toBeNull();
  expect(screen.getByLabelText("Upload image")).toBeInTheDocument();
});

test("the name's counter is announced with the field once it shows", async () => {
  mockApi({ "GET /api/shell": () => json(discovery()) });
  renderSection(settings());
  const name = screen.getByRole("textbox", { name: "Name" });
  await userEvent.click(name);
  await userEvent.paste("x".repeat(32));
  expect(name).toHaveAccessibleDescription(/32 \/ 40/);
});

test("the operating settings sit under an Agents heading, between Workspace and Apps", async () => {
  mockApi({ "GET /api/shell": () => json(discovery()) });
  renderSection(settings());
  await screen.findByRole("heading", { name: "Apps" });
  const titles = screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent);
  expect(titles).toEqual(["Workspace", "Agents", "Apps"]);
  const agents = screen.getByRole("region", { name: "Agents" });
  expect(within(agents).getByRole("spinbutton", { name: "Warm window" })).toBeInTheDocument();
  expect(within(agents).getByRole("spinbutton", { name: "Loop guard limit" })).toBeInTheDocument();
  expect(within(agents).getByRole("spinbutton", { name: "Loop guard window" })).toBeInTheDocument();
});
