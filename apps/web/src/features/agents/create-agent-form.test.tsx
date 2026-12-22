import type { QueryClient } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { kitsQueryOptions } from "@/features/kits/api";
import { profilesQueryOptions } from "@/features/profiles/api";
import { runnersQueryOptions } from "@/features/runners/api";
import {
  credentialsQueryOptions,
  harnessesQueryOptions,
  teamSettingsQueryOptions,
} from "@/features/settings/api";
import { clearDraft, clearInlineDrafts, peekDraft, resetDrafts } from "@/features/sheets/drafts";
import { closeSheet, getSheetState, openSheet } from "@/features/sheets/sheet-store";
import {
  credential,
  harnessesBothBody,
  mockWorld,
  type World,
} from "@/test/agent-screens-fixtures";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { json } from "@/test/mock-api";
import { alice, renderApp } from "@/test/render-app";
import { pickOption } from "@/test/select-helpers";
import { dockerRunner, runnerRow } from "@/test/session-fixtures";
import { arrivalsSettled } from "./new-agent-sheet";

vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
vi.mock("@/lib/ws", () => ({
  connectWs: () => ({ close() {}, status: () => "open", send: () => true }),
}));

beforeEach(() => {
  fakeMatchMedia.install(false);
  clearDraft("new-agent");
  clearInlineDrafts("new-agent");
  localStorage.clear();
});
afterEach(async () => {
  act(() => closeSheet());
  await arrivalsSettled();
  resetDrafts();
});

const warm = (qc: QueryClient) =>
  Promise.all([
    qc.prefetchQuery(credentialsQueryOptions),
    qc.prefetchQuery(profilesQueryOptions),
    qc.prefetchQuery(teamSettingsQueryOptions),
    qc.prefetchQuery(kitsQueryOptions),
    qc.prefetchQuery(harnessesQueryOptions),
    qc.prefetchQuery(runnersQueryOptions),
  ]);

async function open(world: World = {}) {
  const api = mockWorld({
    ...world,
    extra: { "GET /api/kits": () => json({ kits: [] }), ...world.extra },
  });
  const utils = renderApp("/agents", alice);
  await screen.findByRole("heading", { level: 1, name: "Agents" });
  await warm(utils.queryClient);
  act(() => openSheet({ kind: "new-agent" }));
  const dialog = await screen.findByRole("dialog", { name: "New agent" });
  await within(dialog).findByRole("textbox", { name: "Display name" });
  return { ...utils, api, dialog };
}

const model = (id: string) => ({ models: [{ id, default: true, efforts: ["low"] }] });

test("the new agent form lists the chosen credential's models", async () => {
  const { api } = await open({
    credentials: [credential("work", "api_key", "codex"), credential("other", "api_key", "codex")],
    extra: {
      "GET /api/harnesses": () => json(harnessesBothBody),
      "GET /api/harnesses/codex/models?credential=work": () => json(model("gpt-work")),
      "GET /api/harnesses/codex/models?credential=other": () => json(model("gpt-other")),
    },
  });
  await userEvent.click(screen.getByRole("radio", { name: "Codex" }));
  await pickOption(screen.getByRole("combobox", { name: "Credential" }), /other/);
  const more = screen.getByRole("button", { name: "More options" });
  if (more.getAttribute("aria-expanded") !== "true") await userEvent.click(more);
  await waitFor(() =>
    expect(screen.getByRole("combobox", { name: "Model" })).toHaveTextContent("gpt-other"),
  );
  expect(api.calls.map((c) => c.url)).toContain("/api/harnesses/codex/models?credential=other");
});

test("with no runner the sheet's primary is Add a runner and the draft is kept", async () => {
  const { api } = await open({ runners: { runners: [], defaultRunner: "" } });
  await userEvent.type(screen.getByRole("textbox", { name: "Display name" }), "dev");
  expect(screen.getByText("No runner is available.")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /^Create/ })).toBeNull();
  await userEvent.click(screen.getByRole("link", { name: "Add a runner" }));
  await waitFor(() => expect(getSheetState().parent).toBeUndefined());
  expect(peekDraft("new-agent")).toMatchObject({ displayName: "dev" });
  expect(api.calls.some((c) => c.method === "POST" && c.url === "/api/agents")).toBe(false);
  await screen.findByRole("heading", { name: "Runners" });
});

test("an unreachable runner's note in the new agent form names the draft's handle", async () => {
  const gpuBox = runnerRow(
    { ...dockerRunner, name: "gpu-box", label: "gpu-box", status: "unreachable" },
    { kind: "ssh", host: "gpu-box.lan", user: "ubuntu" },
  );
  await open({ runners: { runners: [runnerRow(dockerRunner), gpuBox], defaultRunner: "gpu-box" } });
  const runner = screen.getByRole("combobox", { name: "Runner" });
  // Before a name is typed there is no handle to name yet: the note still says the runner is unreachable.
  expect(screen.getByText("gpu-box is unreachable.")).toBeInTheDocument();
  await userEvent.type(screen.getByRole("textbox", { name: "Display name" }), "Dev");
  const note = await screen.findByText("gpu-box is unreachable. @dev won't start until it's back.");
  expect(runner).toHaveAccessibleDescription(expect.stringContaining(note.textContent ?? ""));
  expect(screen.queryByText(/Agents you make from this profile/)).toBeNull();
});

test("the unreachable note names the handle derived from the display name, not only an edited one", async () => {
  const gpuBox = runnerRow(
    { ...dockerRunner, name: "gpu-box", label: "gpu-box", status: "unreachable" },
    { kind: "ssh", host: "gpu-box.lan", user: "ubuntu" },
  );
  await open({ runners: { runners: [runnerRow(dockerRunner), gpuBox], defaultRunner: "gpu-box" } });
  await userEvent.type(screen.getByRole("textbox", { name: "Display name" }), "Orbit Control");
  expect(
    await screen.findByText("gpu-box is unreachable. @orbit-control won't start until it's back."),
  ).toBeInTheDocument();
});
