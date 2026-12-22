import type { ServerMessage, TeamSettingsDto } from "@brownie/shared";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { teamSettingsQueryOptions } from "@/features/settings/api";
import type { WsOptions } from "@/lib/ws";
import { type Handler, json, mockApi } from "@/test/mock-api";
import { alice, renderApp } from "@/test/render-app";

vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
const h = vi.hoisted(() => ({ opts: undefined as WsOptions | undefined }));
vi.mock("@/lib/ws", () => ({
  connectWs: (opts: WsOptions) => {
    h.opts = opts;
    return { close() {}, status: () => "open", send: () => true };
  },
}));

beforeEach(() => {
  h.opts = undefined;
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const frame = (m: ServerMessage) => act(() => h.opts?.onMessage?.(m));

const settings = (o: Partial<TeamSettingsDto> = {}): TeamSettingsDto => ({
  name: "",
  warmWindowMinutes: 70,
  loopGuardMessages: 10,
  loopGuardWindowMinutes: 10,
  updatedAt: null,
  updatedBy: null,
  ...o,
});

/** `state.settings` is live: the PATCH handler changes it, and a refetch sees it. */
function world(extra: Record<string, Handler> = {}, initial = settings()) {
  const state = { settings: initial };
  const api = mockApi({
    "GET /api/credentials": () => json({ credentials: [] }),
    "GET /api/secrets": () => json({ secrets: [] }),
    "GET /api/projects": () => json({ projects: [] }),
    "GET /api/users": () => json({ users: [] }),
    "GET /api/invites": () => json({ invites: [] }),
    "GET /api/usage/daily?": () => json({ timezone: "Europe/Berlin", days: [] }),
    "GET /api/usage/agents?": () => json({ agents: [] }),
    "GET /api/usage/credentials?": () =>
      json({
        credentials: [],
        unattributed: {
          costUsd: 0,
          costComplete: true,
          inputTokens: 0,
          outputTokens: 0,
          cacheWriteTokens: 0,
          cachedInputTokens: 0,
          turns: 0,
        },
      }),
    "GET /api/agents?": () => json({ agents: [], more: false, running: { count: 2 } }),
    "GET /api/settings/team": () => json(state.settings),
    "PATCH /api/settings/team": (body) => {
      state.settings = { ...state.settings, ...(body as Partial<TeamSettingsDto>) };
      return json(state.settings);
    },
    ...extra,
  });
  return { api, state };
}

const team = () => screen.findByRole("region", { name: "Team" });
const field = async (label: string) =>
  within(await team()).findByLabelText<HTMLInputElement>(label);

const WARM_HINT =
  "How long an idle agent stays running before it hibernates (1–1440 min). Agents and profiles can set their own with warm_window_minutes.";
const LIMIT_HINT =
  "Two agents that each send the other more than this many messages within the window, with no human in between, are held until someone resumes them in the Inbox (2–1000).";
const WINDOW_HINT =
  "How far back the limit counts. A human message to either agent starts a new window (1–1440 min).";
test("the warm window field carries its hint and suffix, with the loaded value", async () => {
  world();
  renderApp("/settings/team", alice);
  const warm = await field("Warm window");
  await waitFor(() => expect(warm).toHaveValue(70));
  expect(warm).toHaveAccessibleDescription(WARM_HINT);
  expect(within(await team()).getAllByText("min")).toHaveLength(2);
});

test("the loop guard fields carry their labels, suffixes and hints, with the loaded values", async () => {
  world();
  renderApp("/settings/team", alice);
  const limit = await field("Loop guard limit");
  const window = await field("Loop guard window");
  await waitFor(() => expect(limit).toHaveValue(10));
  expect(window).toHaveValue(10);
  expect(limit).toHaveAccessibleDescription(LIMIT_HINT);
  expect(window).toHaveAccessibleDescription(WINDOW_HINT);
  expect(within(await team()).getByText("messages")).toBeInTheDocument();
});

test("the loop guard window validates on blur with the shared bounds sentence", async () => {
  world();
  const user = userEvent.setup();
  renderApp("/settings/team", alice);
  const window = await field("Loop guard window");
  await waitFor(() => expect(window).toHaveValue(10));
  await user.clear(window);
  await user.type(window, "1441");
  await user.tab();
  expect(window).toHaveAccessibleDescription("Enter a whole number from 1 to 1440.");
  expect(window).toHaveAttribute("aria-invalid", "true");
});

test("blur validates the warm window; editing clears the error", async () => {
  world();
  const user = userEvent.setup();
  renderApp("/settings/team", alice);
  const warm = await field("Warm window");
  await waitFor(() => expect(warm).toHaveValue(70));
  await user.clear(warm);
  await user.type(warm, "0");
  // Never while typing.
  expect(screen.queryByText("Enter a whole number from 1 to 1440.")).not.toBeInTheDocument();
  await user.tab();
  expect(warm).toHaveAccessibleDescription("Enter a whole number from 1 to 1440.");
  expect(warm).toHaveAttribute("aria-invalid", "true");
  await user.type(warm, "5");
  expect(warm).toHaveAccessibleDescription(WARM_HINT);
});

test("Save validates first and focuses the invalid field without sending", async () => {
  const { api } = world();
  const user = userEvent.setup();
  renderApp("/settings/team", alice);
  const limit = await field("Loop guard limit");
  await waitFor(() => expect(limit).toHaveValue(10));
  await user.clear(limit);
  await user.type(limit, "1001");
  await user.click(screen.getByRole("button", { name: "Save changes" }));
  expect(limit).toHaveAccessibleDescription("Enter a whole number from 2 to 1000.");
  expect(limit).toHaveFocus();
  expect(api.calls.some((c) => c.method === "PATCH")).toBe(false);
});

test("Save sends only the changed fields and shows Saved.", async () => {
  const { api } = world();
  const user = userEvent.setup();
  renderApp("/settings/team", alice);
  const warm = await field("Warm window");
  await waitFor(() => expect(warm).toHaveValue(70));
  await user.clear(warm);
  await user.type(warm, "120");
  await user.click(screen.getByRole("button", { name: "Save changes" }));
  // The save bar says Saved. with no buttons.
  expect(await screen.findByText("Saved.")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  expect(api.calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual([
    { warmWindowMinutes: 120 },
  ]);
  expect(warm).toHaveValue(120);
  // Our own save's frame is not a conflict.
  await frame({ type: "settings_changed" });
  await waitFor(() =>
    expect(api.calls.filter((c) => c.url === "/api/settings/team").length).toBeGreaterThan(2),
  );
  expect(screen.queryByText("These settings were changed elsewhere.")).not.toBeInTheDocument();
  // Editing again clears the outcome.
  await user.type(warm, "1");
  expect(screen.queryByText("Saved.")).not.toBeInTheDocument();
});

test("a failed save says so in an alert", async () => {
  world({
    "PATCH /api/settings/team": () => json({ error: { code: "boom", message: "x" } }, 500),
  });
  const user = userEvent.setup();
  renderApp("/settings/team", alice);
  const warm = await field("Warm window");
  await waitFor(() => expect(warm).toHaveValue(70));
  await user.clear(warm);
  await user.type(warm, "120");
  await user.click(screen.getByRole("button", { name: "Save changes" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't save. Try again.");
});

test("a server 400 maps to its field", async () => {
  world({
    "PATCH /api/settings/team": () =>
      json(
        {
          error: {
            code: "invalid_settings",
            message: "Enter a whole number from 1 to 1440.",
            fields: { warmWindowMinutes: "Enter a whole number from 1 to 1440." },
          },
        },
        400,
      ),
  });
  const user = userEvent.setup();
  renderApp("/settings/team", alice);
  const warm = await field("Warm window");
  await waitFor(() => expect(warm).toHaveValue(70));
  await user.clear(warm);
  await user.type(warm, "120");
  await user.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() =>
    expect(warm).toHaveAccessibleDescription("Enter a whole number from 1 to 1440."),
  );
  await waitFor(() => expect(warm).toHaveFocus());
});

test("a settings_changed frame while dirty shows the conflict notice; Reload takes the new values", async () => {
  const { state } = world();
  const user = userEvent.setup();
  renderApp("/settings/team", alice);
  const warm = await field("Warm window");
  await waitFor(() => expect(warm).toHaveValue(70));
  await user.clear(warm);
  await user.type(warm, "100");
  state.settings = settings({ warmWindowMinutes: 90, loopGuardMessages: 5 });
  await frame({ type: "settings_changed" });
  const region = await team();
  expect(
    await within(region).findByText("These settings were changed elsewhere."),
  ).toBeInTheDocument();
  // The edit is kept until Reload.
  expect(warm).toHaveValue(100);
  await user.click(within(region).getByRole("button", { name: "Reload" }));
  expect(warm).toHaveValue(90);
  expect(await field("Loop guard limit")).toHaveValue(5);
  expect(screen.queryByText("These settings were changed elsewhere.")).not.toBeInTheDocument();
});

test("our own save's echo arriving before the PATCH resolves is no conflict", async () => {
  let release: () => void = () => {};
  const { state, api } = world({
    "PATCH /api/settings/team": async (body) => {
      // The server commits and publishes settings_changed before it answers.
      state.settings = { ...state.settings, ...(body as Partial<TeamSettingsDto>) };
      await new Promise<void>((r) => {
        release = r;
      });
      return json(state.settings);
    },
  });
  const user = userEvent.setup();
  const { queryClient } = renderApp("/settings/team", alice);
  const warm = await field("Warm window");
  await waitFor(() => expect(warm).toHaveValue(70));
  await user.clear(warm);
  await user.type(warm, "120");
  // The notice must never render, not even for one frame.
  let flashed = false;
  const watch = new MutationObserver(() => {
    if (document.body.textContent?.includes("These settings were changed elsewhere."))
      flashed = true;
  });
  watch.observe(document.body, { childList: true, subtree: true, characterData: true });
  await user.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(api.calls.some((c) => c.method === "PATCH")).toBe(true));
  await frame({ type: "settings_changed" });
  // The refetch lands (with our saved values) while the PATCH is still pending.
  await waitFor(() =>
    expect(queryClient.getQueryData(teamSettingsQueryOptions.queryKey)).toMatchObject({
      warmWindowMinutes: 120,
    }),
  );
  await act(async () => release());
  expect(await screen.findByText("Saved.")).toBeInTheDocument();
  watch.disconnect();
  expect(flashed).toBe(false);
  expect(screen.queryByText("These settings were changed elsewhere.")).not.toBeInTheDocument();
});

test("the conflict notice clears when the server goes back to the loaded values", async () => {
  const { state } = world();
  const user = userEvent.setup();
  renderApp("/settings/team", alice);
  const warm = await field("Warm window");
  await waitFor(() => expect(warm).toHaveValue(70));
  await user.clear(warm);
  await user.type(warm, "100");
  state.settings = settings({ warmWindowMinutes: 90 });
  await frame({ type: "settings_changed" });
  const region = await team();
  expect(
    await within(region).findByText("These settings were changed elsewhere."),
  ).toBeInTheDocument();
  state.settings = settings();
  await frame({ type: "settings_changed" });
  await waitFor(() =>
    expect(
      within(region).queryByText("These settings were changed elsewhere."),
    ).not.toBeInTheDocument(),
  );
  expect(warm).toHaveValue(100);
});

test("a settings_changed frame on a clean form just takes the new values", async () => {
  const { state } = world();
  renderApp("/settings/team", alice);
  const warm = await field("Warm window");
  await waitFor(() => expect(warm).toHaveValue(70));
  state.settings = settings({ warmWindowMinutes: 45 });
  await frame({ type: "settings_changed" });
  await waitFor(() => expect(warm).toHaveValue(45));
  expect(screen.queryByText("These settings were changed elsewhere.")).not.toBeInTheDocument();
});

test("a failing load shows Couldn't load team settings. with Retry", async () => {
  world({
    "GET /api/settings/team": () => json({ error: { code: "boom", message: "x" } }, 500),
  });
  renderApp("/settings/team", alice);
  expect(await within(await team()).findByText("Couldn't load team settings.")).toBeInTheDocument();
  expect(within(await team()).getByRole("button", { name: "Retry" })).toBeInTheDocument();
});
