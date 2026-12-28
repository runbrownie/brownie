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
  valid: true,
  issues: 0,
  carriedBy: { agents: 0, profiles: 0 },
});

test("a kit row's menu offers Export and Delete; the default kit's row has no menu", async () => {
  const rows = [summary("default", "Default"), summary("tools", "Tools")];
  const api = mockApi({
    "GET /api/kits": () => json({ kits: rows }),
    "GET /api/kits/tools/export": () =>
      new Response(new Uint8Array([0x50, 0x4b]), {
        headers: { "content-type": "application/zip" },
      }),
    "DELETE /api/kits/tools": () => {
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
  URL.createObjectURL = vi.fn(() => "blob:tools");
  URL.revokeObjectURL = vi.fn();
  renderApp("/kits", alice);
  await screen.findByText("Tools");
  expect(screen.queryByRole("button", { name: "Actions for Default" })).toBeNull();

  await userEvent.click(screen.getByRole("button", { name: "Actions for Tools" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Export" }));
  await waitFor(() => expect(saved).toEqual(["tools.brownie-kit.zip"]));
  expect(api.calls.filter((c) => c.url === "/api/kits/tools/export")).toHaveLength(1);

  await userEvent.click(screen.getByRole("button", { name: "Actions for Tools" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Delete…" }));
  const dialog = await screen.findByRole("alertdialog");
  await userEvent.click(within(dialog).getByRole("button", { name: "Delete kit tools" }));
  await waitFor(() => expect(screen.queryByText("Tools")).not.toBeInTheDocument());
  expect(api.calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
});
