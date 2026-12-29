import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { closeSheet } from "@/features/sheets/sheet-store";
import { clearToasts } from "@/test/clear-toasts";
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
afterEach(async () => {
  await clearToasts();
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

test("a profile row's menu offers Export and Delete beside Create agent from this profile", async () => {
  const rows = [summary("writer", "Writer")];
  const api = mockApi({
    "GET /api/profiles": () => json({ profiles: rows }),
    "GET /api/profiles/writer/export": () =>
      new Response(new Uint8Array([0x50, 0x4b]), {
        headers: { "content-type": "application/zip" },
      }),
    "DELETE /api/profiles/writer": () => {
      rows.pop();
      return new Response(null, { status: 204 });
    },
  });
  const saved: string[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    saved.push(this.download);
  });
  URL.createObjectURL = vi.fn(() => "blob:writer");
  URL.revokeObjectURL = vi.fn();
  renderApp("/profiles", alice);
  await screen.findByText("Writer");

  await userEvent.click(screen.getByRole("button", { name: "Actions for Writer" }));
  expect(
    await screen.findByRole("menuitem", { name: "Create agent from this profile" }),
  ).toBeVisible();
  await userEvent.click(screen.getByRole("menuitem", { name: "Export" }));
  await waitFor(() => expect(saved).toEqual(["writer.brownie-profile.zip"]));
  expect(api.calls.filter((c) => c.url === "/api/profiles/writer/export")).toHaveLength(1);

  await userEvent.click(screen.getByRole("button", { name: "Actions for Writer" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Delete…" }));
  const dialog = await screen.findByRole("alertdialog");
  await userEvent.click(within(dialog).getByRole("button", { name: "Delete profile writer" }));
  await waitFor(() => expect(screen.queryByText("Writer")).not.toBeInTheDocument());
  expect(api.calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
});

test("deleting a profile that an agent may spawn names the agent and deletes nothing", async () => {
  const api = mockApi({
    "GET /api/profiles": () => json({ profiles: [summary("writer", "Writer")] }),
    "DELETE /api/profiles/writer": () =>
      json(
        {
          error: {
            code: "profile_in_use",
            message: "In use.",
            agents: [{ ref: "a1a1a1a1", handle: "boss", archived: false }],
          },
        },
        409,
      ),
  });
  renderApp("/profiles", alice);
  await screen.findByText("Writer");
  await userEvent.click(screen.getByRole("button", { name: "Actions for Writer" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Delete…" }));
  await userEvent.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", {
      name: "Delete profile writer",
    }),
  );
  const refusal = await screen.findByRole("alertdialog");
  expect(refusal).toHaveTextContent("Can't delete writer: @boss may spawn it.");
  expect(screen.getByText("Writer")).toBeInTheDocument();
  expect(api.calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
});
