import type { Project } from "@brownie/shared";
import type { QueryClient } from "@tanstack/react-query";
import { act, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { notify } from "@/components/ui/toaster";
import { kitsQueryOptions } from "@/features/kits/api";
import { profileQueryOptions, profilesQueryOptions } from "@/features/profiles/api";
import { runnersQueryOptions } from "@/features/runners/api";
import {
  credentialsQueryOptions,
  harnessesQueryOptions,
  teamSettingsQueryOptions,
} from "@/features/settings/api";
import {
  clearDraft,
  clearInlineDrafts,
  hasDraft,
  resetDrafts,
  useSheetDraft,
} from "@/features/sheets/drafts";
import { closeSheet, getSheetState, openSheet } from "@/features/sheets/sheet-store";
import { hostGroup, library, skill, source, sourceGroup } from "@/features/skills/fixtures";
import {
  agentSummary,
  claudeModelsBody,
  codexProfileSummary,
  credential,
  harnessesBothBody,
  mockWorld,
  profileConfig,
  profileDetail,
  profileSummary,
  type World,
} from "@/test/agent-screens-fixtures";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { json } from "@/test/mock-api";
import { refFor } from "@/test/refs";
import { alice, renderApp } from "@/test/render-app";
import { optionNames, pickComboOption, pickOption } from "@/test/select-helpers";
import {
  dockerRunner,
  hostRunner,
  runnerRow,
  runnersBody,
  sshHostRunner,
} from "@/test/session-fixtures";
import { blankDraft } from "./agent-form-state";
import { arrivalsSettled } from "./new-agent-sheet";

vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
vi.mock("@/lib/ws", () => ({
  connectWs: () => ({ close() {}, status: () => "open", send: () => true }),
}));
vi.mock("@/components/ui/toaster", async (orig) => ({
  ...(await orig<typeof import("@/components/ui/toaster")>()),
  notify: vi.fn(),
}));

beforeEach(() => {
  fakeMatchMedia.install(false);
  clearDraft("new-agent");
  clearInlineDrafts("new-agent");
  localStorage.clear();
  vi.mocked(notify).mockClear();
});
afterEach(async () => {
  act(() => closeSheet());
  // A create's arrival (row or toast) outlives its sheet: let it land here, not in the next test.
  await arrivalsSettled();
  resetDrafts();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const me = refFor("alice");
const kitSummary = (name: string) => ({
  name,
  displayName: name,
  description: `The ${name} kit.`,
  valid: true,
  issues: 0,
  carriedBy: { agents: 0, profiles: 0 },
});
const kitsRoute = {
  "GET /api/kits": () => json({ kits: ["default", "github", "design"].map(kitSummary) }),
};

/** The sheet suspends on credentials, profiles and team settings: fetching them first takes the fixed wait out. */
const warm = (qc: QueryClient, profile?: string) =>
  Promise.all([
    qc.prefetchQuery(credentialsQueryOptions),
    qc.prefetchQuery(profilesQueryOptions),
    qc.prefetchQuery(teamSettingsQueryOptions),
    qc.prefetchQuery(kitsQueryOptions),
    qc.prefetchQuery(harnessesQueryOptions),
    qc.prefetchQuery(runnersQueryOptions),
    profile ? qc.prefetchQuery(profileQueryOptions(profile)) : undefined,
  ]);

const sheet = () => screen.findByRole("dialog", { name: "New agent" });
const displayName = () => screen.getByRole("textbox", { name: "Display name" }) as HTMLInputElement;
const handle = () => screen.getByRole("textbox", { name: "Handle" }) as HTMLInputElement;
/** Opens the address line with Change and replaces its value (the derived one, when it still follows the name). */
const changeHandle = async (value: string) => {
  await userEvent.click(screen.getByRole("button", { name: "Change" }));
  await userEvent.tripleClick(handle());
  await userEvent.keyboard(value);
};
const more = () => screen.getByRole("button", { name: "More options" });
const create = () => screen.getByRole("button", { name: /^(Create agent|Create @.+|Creating…)$/ });
const managerTrigger = () => screen.getByRole("combobox", { name: "Manager" });
const openMore = async () => {
  if (more().getAttribute("aria-expanded") !== "true") await userEvent.click(more());
};
const posts = (api: { calls: { method: string; url: string; body: unknown }[] }) =>
  api.calls.filter((c) => c.method === "POST" && c.url === "/api/agents");

type Spec = { profile?: string; manager?: string };
/** Renders /agents and opens New agent over it, once its body has rendered. */
async function open(world: World = {}, spec: Spec = {}) {
  const api = mockWorld({ ...world, extra: { ...kitsRoute, ...world.extra } });
  const utils = renderApp("/agents", alice);
  await screen.findByRole("heading", { level: 1, name: "Agents" });
  await warm(utils.queryClient, spec.profile);
  act(() => openSheet({ kind: "new-agent", ...spec }));
  const dialog = await sheet();
  await within(dialog).findByRole("textbox", { name: "Display name" });
  return { ...utils, api, dialog };
}
const createdRoutes = (h = "dev") => ({
  "POST /api/agents": () => json({ agent: agentSummary({ handle: h }), notAdded: [] }, 201),
  [`GET /api/agents/${refFor(h)}/events?`]: () =>
    json({ events: [], hasMore: { before: false, after: false } }),
});

// --- Empty ---

test("the sheet offers no New profile action", async () => {
  const { dialog } = await open();
  expect(within(dialog).queryByRole("button", { name: /new profile/i })).toBeNull();
  expect(within(dialog).queryByText(/new profile/i)).toBeNull();
});

test("empty: the More options summary reads a line of the defaults, and describes the toggle", async () => {
  await open();
  expect(screen.getByText("No description · default kit · spawning off")).toBeInTheDocument();
  expect(more()).toHaveAccessibleDescription("No description · default kit · spawning off");
});

test("More options holds Description, Kits and May spawn", async () => {
  await open();
  await openMore();
  expect(screen.getByRole("textbox", { name: "Description" })).toBeInTheDocument();
  expect(screen.getByText("Kits", { selector: "p" })).toBeInTheDocument();
  expect(screen.getByText("May spawn", { selector: "p" })).toBeInTheDocument();
  expect(screen.queryByRole("checkbox", { name: /manage the org/i })).toBeNull();
});

test("with exactly one credential it is preselected and Create sends it", async () => {
  const { api } = await open({ credentials: [credential("solo")], extra: createdRoutes() });
  await userEvent.type(displayName(), "dev");
  await userEvent.click(create());
  await waitFor(() => expect(posts(api)).toHaveLength(1));
  expect(posts(api)[0]?.body).toMatchObject({ credential: "solo" });
});

// --- Filled ---

test("a server harness field error (not installed) shows on the form's outcome line", async () => {
  const msg = "Claude Code isn't installed on this server.";
  const { dialog } = await open({
    extra: {
      "POST /api/agents": () =>
        json(
          { error: { code: "harness_not_installed", message: msg, fields: { harness: msg } } },
          409,
        ),
    },
  });
  await userEvent.type(displayName(), "dev");
  await userEvent.click(create());
  expect(await within(dialog).findByText(msg)).toBeInTheDocument();
});

test("a handle and a manager post exactly { harness, handle, reportsTo }", async () => {
  const { api } = await open({ extra: createdRoutes() });
  await userEvent.type(displayName(), "dev");
  await userEvent.click(create());
  await waitFor(() => expect(posts(api)).toHaveLength(1));
  expect(posts(api)[0]?.body).toEqual({
    harness: "claude",
    handle: "dev",
    displayName: "dev",
    credential: "work",
    reportsTo: me,
  });
  await waitFor(() => expect(getSheetState().parent).toBeUndefined());
});

test("a typed field the user set is sent: display name, a handle, description", async () => {
  const { api } = await open({ extra: createdRoutes() });
  await userEvent.type(displayName(), "Dev One");
  await changeHandle("dev");
  await openMore();
  await userEvent.type(screen.getByRole("textbox", { name: "Description" }), "Writes code");
  await userEvent.click(create());
  await waitFor(() => expect(posts(api)).toHaveLength(1));
  expect(posts(api)[0]?.body).toEqual({
    harness: "claude",
    handle: "dev",
    credential: "work",
    reportsTo: me,
    displayName: "Dev One",
    description: "Writes code",
  });
});

test("Enter in Display name submits", async () => {
  const { api } = await open({ extra: createdRoutes() });
  await userEvent.type(displayName(), "dev{Enter}");
  await waitFor(() => expect(posts(api)).toHaveLength(1));
});

test("kits and May spawn picked under More options go in the body, the summary follows", async () => {
  const { api } = await open({
    profiles: [profileSummary("lead")],
    extra: createdRoutes(),
  });
  await userEvent.type(displayName(), "dev");
  await openMore();
  await userEvent.click(screen.getByRole("button", { name: "Add kit" }));
  await userEvent.click(await screen.findByRole("option", { name: /^github/ }));
  await userEvent.keyboard("{Escape}");
  expect(
    screen.getByText("No description · default kit + github · spawning off"),
  ).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Allow profiles…" }));
  await userEvent.click(await screen.findByRole("option", { name: /^lead/ }));
  await userEvent.keyboard("{Escape}");
  expect(screen.getByText(/may spawn 1 profile$/)).toBeInTheDocument();
  await userEvent.click(create());
  await waitFor(() => expect(posts(api)).toHaveLength(1));
  expect(posts(api)[0]?.body).toEqual({
    harness: "claude",
    handle: "dev",
    displayName: "dev",
    credential: "work",
    reportsTo: me,
    kits: ["github"],
    maySpawn: ["lead"],
  });
});

// --- Profile ---

test("picking a profile adds its kits to the summary and fills the description, the body carries only the profile", async () => {
  const { api } = await open({
    details: {
      lead: profileDetail(
        profileConfig({ kits: ["github", "design"], description: "Leads the team" }),
      ),
    },
    extra: createdRoutes(),
  });
  await userEvent.click(screen.getByRole("combobox", { name: "Start from" }));
  await userEvent.click(await screen.findByRole("option", { name: /Lead|lead/ }));
  expect(await screen.findByText(/default kit \+ github, design/)).toBeInTheDocument();
  await waitFor(() => expect(displayName()).toHaveValue("Team Lead"));
  await openMore();
  expect(screen.getByRole("textbox", { name: "Description" })).toHaveValue("Leads the team");
  // A single-line input may cut a long description off: its title carries all of it (D6).
  expect(screen.getByRole("textbox", { name: "Description" })).toHaveAttribute(
    "title",
    "Leads the team",
  );
  await userEvent.click(create());
  await waitFor(() => expect(posts(api)).toHaveLength(1));
  expect(posts(api)[0]?.body).toEqual({
    handle: "team-lead",
    displayName: "Team Lead",
    credential: "work",
    reportsTo: me,
    profile: "lead",
  });
});

test("each skill the chosen profile brings is a link to its skill page", async () => {
  await open({
    details: { lead: profileDetail(profileConfig({ skills: ["tdd", "review"] })) },
    extra: {
      "GET /api/library/skills": () =>
        json(library([hostGroup([skill("review")]), sourceGroup(source("s1"), [skill("tdd")])])),
    },
  });
  await userEvent.click(screen.getByRole("combobox", { name: "Start from" }));
  await userEvent.click(await screen.findByRole("option", { name: /Lead|lead/ }));
  expect(await screen.findByRole("link", { name: "tdd" })).toHaveAttribute(
    "href",
    "/skills/source%3As1/tdd",
  );
  expect(screen.getByRole("link", { name: "review" })).toHaveAttribute(
    "href",
    "/skills/host/review",
  );
});

test("a credential preselected from the profile says so, and the note goes when the user changes it", async () => {
  await open({
    credentials: [credential("work"), credential("prod")],
    details: { lead: profileDetail(profileConfig({ credential: "prod" })) },
  });
  expect(note("credential")).toBeUndefined();
  await userEvent.click(screen.getByRole("combobox", { name: "Start from" }));
  await userEvent.click(await screen.findByRole("option", { name: /Lead|lead/ }));
  await waitFor(() => expect(note("credential")).toBe("From lead."));
  await pickOption(screen.getByRole("combobox", { name: "Credential" }), /^work/);
  await waitFor(() => expect(note("credential")).toBeUndefined());
});

test("a profile picked, then cleared: what it filled goes, what was typed stays (Review Focus 1)", async () => {
  await open({
    details: {
      lead: profileDetail(profileConfig({ kits: ["github"], description: "Leads the team" })),
    },
  });
  await userEvent.type(displayName(), "Dev One");
  await openMore();
  await userEvent.click(screen.getByRole("combobox", { name: "Start from" }));
  await userEvent.click(await screen.findByRole("option", { name: /Lead|lead/ }));
  await waitFor(() =>
    expect(screen.getByRole("textbox", { name: "Description" })).toHaveValue("Leads the team"),
  );
  // A kit the user adds after the pick is theirs.
  await userEvent.click(screen.getByRole("button", { name: "Add kit" }));
  await userEvent.click(await screen.findByRole("option", { name: /design/ }));
  await userEvent.keyboard("{Escape}");
  expect(screen.getByText(/default kit \+ github, design/)).toBeInTheDocument();
  await userEvent.click(screen.getByRole("combobox", { name: "Start from" }));
  await userEvent.click(await screen.findByRole("option", { name: "Blank" }));
  // What the profile filled goes: its description and its kit.
  expect(screen.getByRole("textbox", { name: "Description" })).toHaveValue("");
  expect(screen.getByText(/· default kit \+ design · /)).toBeInTheDocument();
  // What was typed or added stays.
  expect(displayName()).toHaveValue("Dev One");
});

test("Enter in the open profile Combobox picks and doesn't submit (Review Focus 4)", async () => {
  const { api } = await open({ extra: createdRoutes() });
  await userEvent.type(displayName(), "dev");
  await userEvent.click(screen.getByRole("combobox", { name: "Start from" }));
  await screen.findByRole("listbox");
  await userEvent.keyboard("lead{Enter}");
  expect(screen.getByRole("combobox", { name: "Start from" })).toHaveTextContent(/lead/i);
  expect(posts(api)).toHaveLength(0);
  expect(getSheetState().parent).toMatchObject({ kind: "new-agent" });
});

test("a profile prefill from the Profiles page (DR6) applies its kits on open", async () => {
  await open(
    { details: { lead: profileDetail(profileConfig({ kits: ["github"] })) } },
    { profile: "lead" },
  );
  expect(await screen.findByText(/default kit \+ github/)).toBeInTheDocument();
  expect(screen.getByRole("combobox", { name: "Start from" })).toHaveTextContent(/lead/i);
});

// --- Manager ---

test("a manager passed by the opener is the Manager and is sent", async () => {
  const cto = agentSummary({ handle: "cto", displayName: "CTO" });
  const { api } = await open({ agents: [cto], extra: createdRoutes() }, { manager: cto.ref });
  expect(managerTrigger()).toHaveTextContent(/CTO/);
  await userEvent.type(displayName(), "dev");
  await userEvent.click(create());
  await waitFor(() => expect(posts(api)).toHaveLength(1));
  expect(posts(api)[0]?.body).toEqual({
    harness: "claude",
    handle: "dev",
    displayName: "dev",
    credential: "work",
    reportsTo: cto.ref,
  });
});

// --- Errors ---

test("error: Create with an empty display name focuses it with its error, and Create is never disabled", async () => {
  const { api } = await open();
  await userEvent.click(create());
  expect(displayName()).toHaveFocus();
  expect(create()).not.toHaveAttribute("aria-disabled");
  expect(posts(api)).toHaveLength(0);
});

test("error: a display name that derives no handle focuses Handle with Add a handle.", async () => {
  await open();
  await userEvent.type(displayName(), "!!!");
  await userEvent.click(create());
  expect(handle()).toHaveFocus();
  expect(screen.getByText("Add a handle.")).toBeInTheDocument();
});

test("typing a display name derives the handle and the submit says Create @backend-dev", async () => {
  await open();
  await userEvent.type(displayName(), "Backend dev");
  expect(screen.getByText("@backend-dev", { selector: "b" })).toBeInTheDocument();
  expect(create()).toHaveTextContent("Create @backend-dev");
});

test("a display name whose handle is taken creates as -2 and the line says so", async () => {
  const { api } = await open({
    agents: [agentSummary({ handle: "backend-dev" })],
    extra: createdRoutes(),
  });
  await userEvent.type(displayName(), "Backend dev");
  expect(screen.getByText(/@backend-dev is taken\./)).toBeInTheDocument();
  await userEvent.click(create());
  await waitFor(() => expect(posts(api)).toHaveLength(1));
  expect(posts(api)[0]?.body).toMatchObject({ handle: "backend-dev-2" });
});

test("a reserved display name (Me) says @me is taken. and creates as me-2", async () => {
  const { api } = await open({ extra: createdRoutes() });
  await userEvent.type(displayName(), "Me");
  expect(screen.getByText("@me-2", { selector: "b" })).toBeInTheDocument();
  expect(screen.getByText(/@me is taken\./)).toBeInTheDocument();
  await userEvent.click(create());
  await waitFor(() => expect(posts(api)).toHaveLength(1));
  expect(posts(api)[0]?.body).toMatchObject({ handle: "me-2" });
});

test("Change, then a taken handle offers Try @dev-2 as a button", async () => {
  await open({ agents: [agentSummary({ handle: "dev" })] });
  await userEvent.type(displayName(), "Dev One");
  await changeHandle("dev");
  await userEvent.tab();
  expect(await screen.findByText("Handle taken.")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "@dev-2" }));
  expect(handle()).toHaveValue("dev-2");
  expect(create()).toHaveTextContent("Create @dev-2");
});

test("an empty display name focuses Display name with Enter a display name. on Create", async () => {
  await open();
  await userEvent.click(create());
  expect(displayName()).toHaveFocus();
  expect(screen.getByText("Enter a display name.")).toBeInTheDocument();
});

test("emptying a typed handle gives it back to the display name", async () => {
  await open();
  await userEvent.type(displayName(), "Dev One");
  await changeHandle("custom");
  expect(create()).toHaveTextContent("Create @custom");
  await userEvent.clear(handle());
  expect(create()).toHaveTextContent("Create @dev-one");
});

test("error: a malformed handle is refused on blur", async () => {
  await open();
  await changeHandle("Bad Name");
  await userEvent.tab();
  expect(await screen.findByText("Use a–z, 0–9 and -.")).toBeInTheDocument();
});

test("error: a taken handle is refused on blur", async () => {
  await open({ agents: [agentSummary({ handle: "dev" })] });
  await changeHandle("dev");
  await userEvent.tab();
  expect(await screen.findByText("Handle taken.")).toBeInTheDocument();
});

test("error: a 409 on submit sets Handle taken, focuses Handle and raises no toast", async () => {
  await open({
    extra: {
      "POST /api/agents": () =>
        json(
          {
            error: {
              code: "handle_taken",
              message: "Handle taken.",
              fields: { handle: "Handle taken." },
            },
          },
          409,
        ),
    },
  });
  await userEvent.type(displayName(), "dev{Enter}");
  expect(await screen.findByText("Handle taken.")).toBeInTheDocument();
  expect(handle()).toHaveFocus();
  expect(notify).not.toHaveBeenCalled();
  expect(getSheetState().parent).toMatchObject({ kind: "new-agent" });
});

test("a 24-character handle: the button keeps all of it; at 40 it says Create agent (D4)", async () => {
  await open();
  const fits = "a".repeat(24);
  await changeHandle(fits);
  expect(create()).toHaveTextContent(`Create @${fits}`);
  await userEvent.type(handle(), "a".repeat(16));
  expect(create()).toHaveTextContent(/^Create agent$/);
});

test("a description over 500 characters is refused with its copy", async () => {
  await open();
  await userEvent.type(displayName(), "dev");
  await openMore();
  const d = screen.getByRole("textbox", { name: "Description" });
  await userEvent.click(d);
  await userEvent.paste("x".repeat(501));
  await userEvent.tab();
  expect(await screen.findByText("Use 500 characters or fewer.")).toBeInTheDocument();
});

// --- Credentials (DR3, Review Focus 3) ---

test("zero credentials: the group sits in the sheet's scrolling body with its own Cancel", async () => {
  await open({ credentials: [] });
  const group = await screen.findByRole("group", { name: "Add credential" });
  expect(within(group).getByRole("button", { name: "Cancel" })).toBeInTheDocument();
  expect(screen.queryByText("Add a credential to continue.")).toBeNull();
});

test("Create over a credential expansion that holds input focuses it and says to add or cancel it first", async () => {
  const { api } = await open({ credentials: [credential("work"), credential("prod")] });
  await userEvent.type(displayName(), "dev");
  await openMore();
  await userEvent.click(screen.getByRole("button", { name: "New credential" }));
  const group = await screen.findByRole("group", { name: "Add credential" });
  await userEvent.type(within(group).getAllByRole("textbox")[0] as HTMLElement, "extra");
  await userEvent.click(create());
  expect(
    await within(group).findByText(/Add the credential or cancel it first/),
  ).toBeInTheDocument();
  expect(group).toHaveFocus();
  expect(posts(api)).toHaveLength(0);
});

test("Esc in the credential expansion collapses only the expansion", async () => {
  await open({ credentials: [credential("work"), credential("prod")] });
  await openMore();
  await userEvent.click(screen.getByRole("button", { name: "New credential" }));
  const group = await screen.findByRole("group", { name: "Add credential" });
  await userEvent.type(within(group).getAllByRole("textbox")[0] as HTMLElement, "{Escape}");
  await waitFor(() => expect(screen.queryByRole("group", { name: "Add credential" })).toBeNull());
  expect(getSheetState().parent).toMatchObject({ kind: "new-agent" });
});

test("a credential the user picked is sent; the server's 400 on credential opens More and focuses it", async () => {
  await open({
    credentials: [credential("work"), credential("prod")],
    extra: {
      "POST /api/agents": () =>
        json(
          {
            error: {
              code: "invalid_body",
              message: "Bad.",
              fields: { credential: "That credential was deleted." },
            },
          },
          400,
        ),
    },
  });
  await userEvent.type(displayName(), "dev");
  await openMore();
  await pickOption(screen.getByRole("combobox", { name: "Credential" }), /^prod/);
  await userEvent.click(create());
  expect(await screen.findByText("That credential was deleted.")).toBeInTheDocument();
  expect(screen.getByRole("combobox", { name: "Credential" })).toHaveFocus();
});

test("picking a profile preselects its credential, which stays changeable", async () => {
  const { api } = await open({
    credentials: [credential("team-key"), credential("ci-key")],
    profiles: [{ ...profileSummary("lead"), credential: "team-key" }],
    details: { lead: profileDetail(profileConfig({ credential: "team-key" })) },
    extra: createdRoutes(),
  });
  await userEvent.type(displayName(), "dev");
  await userEvent.click(screen.getByRole("combobox", { name: "Start from" }));
  await userEvent.click(await screen.findByRole("option", { name: /Lead|lead/ }));
  await waitFor(() =>
    expect(screen.getByRole("combobox", { name: "Credential" })).toHaveTextContent("team-key"),
  );
  await pickOption(screen.getByRole("combobox", { name: "Credential" }), /^ci-key/);
  expect(screen.getByRole("combobox", { name: "Credential" })).toHaveTextContent("ci-key");
  await userEvent.click(create());
  await waitFor(() => expect(posts(api)).toHaveLength(1));
  expect(posts(api)[0]?.body).toMatchObject({ credential: "ci-key" });
});

test("a credential filled from the profile is sent untouched, the server never reads the profile's", async () => {
  const { api } = await open({
    credentials: [credential("team-key"), credential("ci-key")],
    profiles: [{ ...profileSummary("lead"), credential: "team-key" }],
    details: { lead: profileDetail(profileConfig({ credential: "team-key" })) },
    extra: createdRoutes(),
  });
  await userEvent.type(displayName(), "dev");
  await userEvent.click(screen.getByRole("combobox", { name: "Start from" }));
  await userEvent.click(await screen.findByRole("option", { name: /Lead|lead/ }));
  await waitFor(() =>
    expect(screen.getByRole("combobox", { name: "Credential" })).toHaveTextContent("team-key"),
  );
  await userEvent.click(create());
  await waitFor(() => expect(posts(api)).toHaveLength(1));
  expect(posts(api)[0]?.body).toMatchObject({ credential: "team-key" });
});

test("a profile credential of another harness is never preselected (Review Focus 5)", async () => {
  await open({
    credentials: [credential("team-key", "api_key", "codex"), credential("work"), credential("ci")],
    profiles: [{ ...profileSummary("lead"), credential: "team-key" }],
    details: { lead: profileDetail(profileConfig({ credential: "team-key" })) },
  });
  await userEvent.click(screen.getByRole("combobox", { name: "Start from" }));
  await userEvent.click(await screen.findByRole("option", { name: /Lead|lead/ }));
  await screen.findByText("The lead role.");
  expect(screen.getByRole("combobox", { name: "Credential" })).not.toHaveTextContent("team-key");
});

const refuse = (error: Record<string, unknown>) => ({
  "POST /api/agents": () => json({ error: { message: "Bad.", ...error } }, 400),
});

test("the server's kits.N issue lands on Kits: More opens, Add kit is invalid and focused, with the message (R9)", async () => {
  await open({
    extra: {
      ...refuse({
        code: "config_invalid",
        message: "The configuration has errors.",
        issues: [
          {
            severity: "error",
            file: "agent.yaml",
            path: "kits.0",
            message: "Kit github is carried by a local agent.",
          },
        ],
      }),
    },
  });
  await userEvent.type(displayName(), "dev");
  await openMore();
  await userEvent.click(screen.getByRole("button", { name: "Add kit" }));
  await userEvent.click(await screen.findByRole("option", { name: /github/ }));
  await userEvent.keyboard("{Escape}");
  await userEvent.click(more());
  expect(more()).toHaveAttribute("aria-expanded", "false");
  await userEvent.click(create());
  expect(await screen.findByText("Kit github is carried by a local agent.")).toBeInTheDocument();
  expect(more()).toHaveAttribute("aria-expanded", "true");
  const add = screen.getByRole("button", { name: "Add kit" });
  expect(add).toHaveAttribute("aria-invalid", "true");
  expect(add).toHaveAccessibleDescription("Kit github is carried by a local agent.");
  await waitFor(() => expect(add).toHaveFocus());
  expect(screen.queryByText("The configuration has errors.")).toBeNull();
});

test("the server's maySpawn field error lands on May spawn (R9)", async () => {
  await open({
    extra: refuse({ code: "validation_error", fields: { maySpawn: "No such profile." } }),
  });
  await userEvent.type(displayName(), "dev");
  await userEvent.click(create());
  expect(await screen.findByText("No such profile.")).toBeInTheDocument();
  const add = screen.getByRole("button", { name: /Allow profiles/ });
  expect(add).toHaveAttribute("aria-invalid", "true");
  await waitFor(() => expect(add).toHaveFocus());
});

test("the server's runner field error lands on Runner (R9)", async () => {
  await open({
    extra: refuse({
      code: "invalid_body",
      fields: { runner: "Host runners are turned off on this server." },
    }),
  });
  await userEvent.type(displayName(), "dev");
  await userEvent.click(create());
  expect(
    await screen.findByText("Host runners are turned off on this server."),
  ).toBeInTheDocument();
  expect(runner()).toHaveAttribute("aria-invalid", "true");
});

// --- Success (DR1) ---

test("success closes the sheet, opens the new agent's chat and focuses its composer, and tints the sidebar row", async () => {
  const agents = [agentSummary({ handle: "cto", displayName: "CTO" })];
  const dev = agentSummary({ handle: "dev", displayName: "Dev" });
  let made = false;
  const { router } = await open({
    agents,
    extra: {
      "GET /api/agents?ended=exclude": () =>
        json({ agents: made ? [...agents, dev] : agents, running: { count: 0 } }),
      "POST /api/agents": () => {
        made = true;
        return json({ agent: dev, notAdded: [] }, 201);
      },
      [`GET /api/agents/${dev.ref}`]: () => json({ agent: dev, queue: [], lastSeq: 0 }),
      [`GET /api/agents/${dev.ref}/events?`]: () =>
        json({ events: [], hasMore: { before: false, after: false } }),
    },
  });
  await userEvent.type(displayName(), "dev{Enter}");
  await waitFor(() => expect(router.state.location.pathname).toBe(`/agents/${dev.ref}/chat`));
  await waitFor(() => expect(document.querySelector("#composer textarea")).toHaveFocus());
  const row = await waitFor(() => {
    const r = document.querySelector<HTMLElement>(`[data-agent-row="${dev.ref}"]`);
    if (!r) throw new Error("no row");
    return r;
  });
  await waitFor(() => expect(row).toHaveAttribute("data-arrived"));
  expect(document.querySelector("#composer textarea")).toHaveFocus();
  expect(screen.queryByRole("dialog", { name: "New agent" })).toBeNull();
  expect(notify).not.toHaveBeenCalled();
});

test("success after the sheet was dismissed toasts Created @dev with Open", async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const dev = agentSummary({ handle: "dev" });
  const { api, router } = await open({
    extra: {
      ...createdRoutes(),
      "POST /api/agents": async () => {
        await gate;
        return json({ agent: dev, notAdded: [] }, 201);
      },
    },
  });
  await userEvent.type(displayName(), "dev{Enter}");
  await waitFor(() => expect(posts(api)).toHaveLength(1));
  act(() => closeSheet());
  release();
  await waitFor(() =>
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Created @dev",
        action: expect.objectContaining({ label: "Open" }),
      }),
    ),
  );
  expect(router.state.location.pathname).toBe("/agents");
});

test("Create with no credential for the harness sends nothing, opens Add credential and says Add a credential first.", async () => {
  const { api } = await open({ credentials: [], extra: createdRoutes() });
  await userEvent.type(displayName(), "dev");
  expect(create()).not.toBeDisabled();
  await userEvent.click(create());
  expect(await screen.findByText("Add a credential first.")).toBeInTheDocument();
  const group = screen.getByRole("group", { name: "Add credential" });
  expect(group.contains(document.activeElement)).toBe(true);
  expect(posts(api)).toHaveLength(0);
  // Again: still says so, still sends nothing.
  await userEvent.click(create());
  expect(screen.getByText("Add a credential first.")).toBeInTheDocument();
  expect(posts(api)).toHaveLength(0);
});

test("the server's image field error lands on Image", async () => {
  await open({
    extra: refuse({ code: "validation_error", fields: { image: "No such image." } }),
  });
  await userEvent.type(displayName(), "dev");
  await userEvent.click(create());
  expect(await screen.findByText("No such image.")).toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole("textbox", { name: "Image" })).toHaveFocus());
  expect(screen.getByRole("textbox", { name: "Image" })).toHaveAttribute("aria-invalid", "true");
});

test("pending: the button reads Creating… and a second Enter sends nothing", async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const { api } = await open({
    extra: {
      ...createdRoutes(),
      "POST /api/agents": async () => {
        await gate;
        return json({ agent: agentSummary({ handle: "dev" }), notAdded: [] }, 201);
      },
    },
  });
  await userEvent.type(displayName(), "dev{Enter}");
  expect(await screen.findByRole("button", { name: "Creating…" })).toBeInTheDocument();
  await userEvent.keyboard("{Enter}");
  expect(posts(api)).toHaveLength(1);
  release();
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "New agent" })).toBeNull());
});

test("open on desktop focuses Display name", async () => {
  await open();
  await waitFor(() => expect(displayName()).toHaveFocus());
});

// --- Narrow ---

test("narrow: the sheet is the bottom drawer and focus goes to it, not the keyboard-raising Handle", async () => {
  fakeMatchMedia.install(true);
  await open();
  const content = document.querySelector("[data-slot=drawer-content]");
  expect(content).not.toBeNull();
  expect(screen.queryByRole("textbox", { name: "Handle" })).toBeNull();
  expect(create()).toBeInTheDocument();
});

test("narrow: New agent is a bottom drawer whose Create button sits in the footer outside the scrolling body", async () => {
  fakeMatchMedia.install(true);
  await open();
  expect(create().closest("[data-slot=drawer-footer]")).not.toBeNull();
  expect(create().closest("[data-slot=drawer-body]")).toBeNull();
  expect(create().closest("[data-slot=sheet-body]")).toBeNull();
});

// --- Draft (DR7) ---

test("narrow: Draft kept, Discard and Close share one row under a full-width Create; Discard is a 40px-target button", async () => {
  fakeMatchMedia.install(true);
  const first = await open();
  await userEvent.type(displayName(), "dev");
  act(() => closeSheet());
  first.unmount();
  await open();
  const discard = screen.getByRole("button", { name: "Discard" });
  expect(discard.className).toContain("pointer-coarse:min-h-10");
  const row = discard.closest("[data-slot=footer-secondary-row]");
  expect(row).not.toBeNull();
  expect(row).toContainElement(screen.getByRole("button", { name: "Close" }));
  expect(row).not.toContainElement(create());
  expect(row?.className).toContain("grid-cols-[1fr_auto]");
});

test("a closed sheet keeps its draft and a reopen says Draft kept with Discard", async () => {
  const first = await open();
  await userEvent.type(displayName(), "dev");
  act(() => closeSheet());
  first.unmount();
  expect(hasDraft("new-agent")).toBe(true);
  await open();
  expect(displayName()).toHaveValue("dev");
  expect(screen.getByText("Draft kept")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Discard" }));
  expect(displayName()).toHaveValue("");
  expect(screen.queryByText("Draft kept")).toBeNull();
});

test("an explicit manager replaces the draft's manager and keeps the rest", async () => {
  const cto = agentSummary({ handle: "cto", displayName: "CTO" });
  const first = await open({ agents: [cto] });
  await userEvent.type(displayName(), "dev");
  act(() => closeSheet());
  first.unmount();
  await open({ agents: [cto] }, { manager: cto.ref });
  expect(displayName()).toHaveValue("dev");
  expect(managerTrigger()).toHaveTextContent(/CTO/);
});

test("nothing typed leaves no draft to keep", async () => {
  const first = await open();
  act(() => closeSheet());
  first.unmount();
  expect(hasDraft("new-agent")).toBe(false);
});

test("a profile prefill is not an edit: closed untouched it leaves no draft, and plain New agent starts blank (R4)", async () => {
  const world = { details: { lead: profileDetail(profileConfig({ kits: ["github"] })) } };
  const first = await open(world, { profile: "lead" });
  expect(await screen.findByText(/default kit \+ github/)).toBeInTheDocument();
  act(() => closeSheet());
  first.unmount();
  expect(hasDraft("new-agent")).toBe(false);
  await open(world);
  expect(screen.queryByText("Draft kept")).toBeNull();
  expect(screen.getByRole("combobox", { name: "Start from" })).toHaveTextContent("Blank");
  expect(screen.getByText(/· default kit · /)).toBeInTheDocument();
});

test("a profile prefill then typing is a draft, and keeps the profile (R4)", async () => {
  const world = { details: { lead: profileDetail(profileConfig({ kits: ["github"] })) } };
  const first = await open(world, { profile: "lead" });
  expect(await screen.findByText(/default kit \+ github/)).toBeInTheDocument();
  await userEvent.type(displayName(), "dev");
  act(() => closeSheet());
  first.unmount();
  expect(hasDraft("new-agent")).toBe(true);
  await open(world);
  expect(screen.getByText("Draft kept")).toBeInTheDocument();
  expect(displayName()).toHaveValue("Team Leaddev");
  expect(screen.getByRole("combobox", { name: "Start from" })).toHaveTextContent(/lead/i);
});

// --- Harness first (spec §17.0, §17.1, §17.1a) ---

const RISK = /^Codex will run directly on this machine with full access\./;
const ACK_LABEL =
  "I understand this agent can read and change anything on this machine that the user running Brownie can.";
const ACK_ERROR = "Confirm you understand the risk first.";
const runner = () => screen.getByRole("combobox", { name: "Runner" });
const pickRunner = (label: string) => pickOption(runner(), label);
const ANNOUNCE = "A Host runner needs your confirmation below.";
const ackBox = () => screen.getByRole("checkbox", { name: ACK_LABEL });
const harnessGroup = () => screen.getByRole("radiogroup", { name: "Harness" });
const radio = (name: string) => screen.getByRole("radio", { name });
const codexKey = () => credential("oai", "api_key", "codex");
const codexProfile = { ...profileSummary("codexer"), harness: "codex" as const };
const bothHarnesses = { "GET /api/harnesses": () => json(harnessesBothBody) };

/** Both harnesses installed, both runners ready, a Claude credential and a Codex key. */
const bothWorld = (over: World = {}): World => ({
  credentials: [credential("work"), codexKey()],
  ...over,
  extra: { ...bothHarnesses, ...createdRoutes(), ...over.extra },
});

test("selecting Codex with no Codex credential opens Add credential for Codex, Create stays enabled, then it is preselected", async () => {
  const added = credential("fresh-key", "api_key", "codex");
  let have = false;
  const { api } = await open(
    bothWorld({
      credentials: [credential("work")],
      extra: {
        "GET /api/credentials": () =>
          json({ credentials: [credential("work"), ...(have ? [added] : [])] }),
        "POST /api/credentials": () => {
          have = true;
          return json({ credential: added }, 201);
        },
      },
    }),
  );
  await userEvent.type(displayName(), "dev");
  await userEvent.click(radio("Codex"));
  const form = await screen.findByRole("group", { name: "Add credential" });
  // Codex has API keys only: no sign-in, no method to choose.
  expect(within(form).queryByRole("radio")).toBeNull();
  await userEvent.type(within(form).getByRole("textbox", { name: "Name" }), "fresh-key");
  await userEvent.type(within(form).getByLabelText("Key"), "synthetic-value");
  await userEvent.click(within(form).getByRole("button", { name: "Verify and add" }));
  await waitFor(() =>
    expect(screen.getByRole("combobox", { name: "Credential" })).toHaveTextContent("fresh-key"),
  );
  expect(
    api.calls.find((c) => c.method === "POST" && c.url === "/api/credentials")?.body,
  ).toMatchObject({ name: "fresh-key", harness: "codex", kind: "api_key" });
  expect(screen.getByRole("combobox", { name: "Credential" })).toHaveTextContent("fresh-key");
  await userEvent.click(create());
  await waitFor(() => expect(posts(api)).toHaveLength(1));
  expect(posts(api)[0]?.body).toMatchObject({ harness: "codex", credential: "fresh-key" });
});

test("Codex on a Host runner opens the risk block (announced, focus stays), submit asks for the box, then sends the acknowledgement", async () => {
  const { api } = await open(bothWorld());
  await userEvent.type(displayName(), "dev");
  await userEvent.click(radio("Codex"));
  await openMore();
  expect(screen.queryByText(RISK)).toBeNull();
  await pickRunner("This machine (Host)");
  expect(screen.getByText(RISK)).toBeInTheDocument();
  await waitFor(() => expect(runner()).toHaveFocus());
  expect(screen.getByRole("status", { name: "Runner changes" })).toHaveTextContent(ANNOUNCE);
  expect(ackBox()).not.toBeChecked();
  await userEvent.click(create());
  const note = document.getElementById("field-runner-error") as HTMLElement;
  expect(note).toHaveTextContent(ACK_ERROR);
  expect(create()).not.toHaveAttribute("aria-disabled");
  expect(posts(api)).toHaveLength(0);
  await userEvent.click(ackBox());
  await userEvent.click(create());
  await waitFor(() => expect(posts(api)).toHaveLength(1));
  expect(posts(api)[0]?.body).toMatchObject({
    harness: "codex",
    runner: "this-machine-host",
    acknowledgedRisk: "codex-local",
  });
});

test("Codex on an SSH Host runner names the runner and its user in the risk block and asks for the box", async () => {
  const { api } = await open(
    bothWorld({
      runners: runnersBody({
        more: [runnerRow(sshHostRunner, { kind: "ssh", host: "gpu-box.lan", user: "ubuntu" })],
      }),
    }),
  );
  await userEvent.type(displayName(), "dev");
  await userEvent.click(radio("Codex"));
  await openMore();
  await pickRunner("gpu-box");
  expect(
    screen.getByText(
      "Codex will run on gpu-box as ubuntu with full access. It has no approval prompts and no sandbox. Forbidden commands are a guard against mistakes, not a boundary. Choose a sandboxed runner, such as This machine (Docker), unless you trust everything this agent will read and run.",
    ),
  ).toBeInTheDocument();
  await userEvent.click(create());
  expect(document.getElementById("field-runner-error")).toHaveTextContent(ACK_ERROR);
  expect(posts(api)).toHaveLength(0);
  await userEvent.click(
    screen.getByRole("checkbox", {
      name: "I understand this agent can read and change anything on gpu-box that ubuntu can.",
    }),
  );
  await userEvent.click(create());
  await waitFor(() => expect(posts(api)).toHaveLength(1));
  expect(posts(api)[0]?.body).toMatchObject({ runner: "gpu-box", acknowledgedRisk: "codex-local" });
});

test("choosing a sandboxed runner again removes the block and resets the box; the Host runner asks again", async () => {
  const { api } = await open(bothWorld());
  await userEvent.click(radio("Codex"));
  await openMore();
  await pickRunner("This machine (Host)");
  await userEvent.click(ackBox());
  await pickRunner("This machine (Docker)");
  expect(screen.queryByText(RISK)).toBeNull();
  await pickRunner("This machine (Host)");
  expect(ackBox()).not.toBeChecked();
  await pickRunner("This machine (Docker)");
  await userEvent.type(displayName(), "dev");
  await userEvent.click(create());
  await waitFor(() => expect(posts(api)).toHaveLength(1));
  expect(posts(api)[0]?.body).not.toHaveProperty("acknowledgedRisk");
});

test("a Host runner for Claude Code has no risk block", async () => {
  await open(bothWorld());
  await openMore();
  await pickRunner("This machine (Host)");
  expect(screen.queryByText(RISK)).toBeNull();
  expect(screen.queryByRole("checkbox", { name: ACK_LABEL })).toBeNull();
});

test("creating from a Codex profile on a Host runner preselects that runner with the block open and unchecked", async () => {
  const { api } = await open(
    bothWorld({
      profiles: [codexProfile],
      details: {
        codexer: profileDetail(
          profileConfig({ harness: "codex", runner: "this-machine-host" }),
          [],
          "codexer",
        ),
      },
    }),
    { profile: "codexer" },
  );
  await waitFor(() => expect(runner()).toHaveTextContent("This machine (Host)"));
  expect(radio("Codex")).toBeChecked();
  expect(screen.getByText(RISK)).toBeInTheDocument();
  expect(ackBox()).not.toBeChecked();
  await userEvent.type(displayName(), "dev");
  await userEvent.click(create());
  expect(document.getElementById("field-runner-error")).toHaveTextContent(ACK_ERROR);
  expect(posts(api)).toHaveLength(0);
});

test("credential options carry the kind on a second line, and a rejected credential can't be picked", async () => {
  await open(
    bothWorld({
      credentials: [
        credential("work"),
        codexKey(),
        { ...credential("bad", "api_key", "codex"), rejected: true },
      ],
    }),
  );
  await userEvent.click(radio("Codex"));
  await userEvent.click(screen.getByRole("combobox", { name: "Credential" }));
  const good = await screen.findByRole("option", { name: /^oai/ });
  expect(good).toHaveTextContent("API key");
  expect(screen.getByRole("option", { name: /^bad/ })).toHaveAttribute("aria-disabled", "true");
  expect(screen.queryByRole("option", { name: /^work/ })).toBeNull();
});

test("the More options summary doesn't list the credential, which sits outside More", async () => {
  await open(bothWorld({ credentials: [credential("work"), codexKey()] }));
  expect(screen.getByText(/^No description · default kit/).textContent).not.toMatch(/redential/);
});

test("switching to a harness that gates a Host runner, with one already chosen, announces the risk block", async () => {
  await open(bothWorld());
  await openMore();
  await pickRunner("This machine (Host)");
  expect(screen.queryByText(RISK)).toBeNull();
  await userEvent.click(radio("Codex"));
  expect(screen.getByText(RISK)).toBeInTheDocument();
  expect(screen.getByRole("status", { name: "Runner changes" })).toHaveTextContent(ANNOUNCE);
});

test("the risk block sits directly under the Runner field, before its help note", async () => {
  await open(bothWorld());
  await userEvent.click(radio("Codex"));
  await openMore();
  await pickRunner("This machine (Host)");
  const block = document.querySelector("[data-sandbox-risk]") as HTMLElement;
  const control = runner();
  const help = document.getElementById("field-runner-help") as HTMLElement;
  expect(control.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(block.compareDocumentPosition(help) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

/** A models route answers with and without `?credential=`: the list is asked for per credential. */
const perCredential = (routes: Record<string, () => Response>) =>
  Object.fromEntries(
    Object.entries(routes).flatMap(([k, v]) => [
      [k, v],
      [`${k}?`, v],
    ]),
  );

const modelsRoute = perCredential({
  "GET /api/harnesses/claude/models": () => json(claudeModelsBody),
  "GET /api/harnesses/codex/models": () =>
    json({
      models: [
        {
          id: "gpt-6.2-sol",
          label: "GPT-6.2 Sol",
          default: true,
          efforts: ["low", "medium", "high"],
        },
        { id: "gpt-6-luna", label: "GPT-6 Luna", efforts: ["low", "ultra"] },
      ],
    }),
});

test("Codex Model and Effort under More options: the default's id in the placeholder, the model's efforts, both sent", async () => {
  const { api } = await open(bothWorld({ extra: modelsRoute }));
  await userEvent.type(displayName(), "dev");
  await userEvent.click(radio("Codex"));
  await openMore();
  const model = screen.getByRole("combobox", { name: "Model" });
  await waitFor(() => expect(model).toHaveTextContent("Default (gpt-6.2-sol)"));
  const effort = screen.getByRole("combobox", { name: "Effort" });
  await userEvent.click(effort);
  expect((await screen.findAllByRole("option")).map((o) => o.textContent)).toEqual([
    "Default",
    "Low",
    "Medium",
    "High",
  ]);
  await userEvent.keyboard("{Escape}");
  await pickOption(model, "GPT-6 Luna");
  await userEvent.click(effort);
  expect((await screen.findAllByRole("option")).map((o) => o.textContent)).toEqual([
    "Default",
    "Low",
    "Ultra",
  ]);
  await userEvent.click(screen.getByRole("option", { name: "Low" }));
  await userEvent.click(create());
  await waitFor(() => expect(posts(api)).toHaveLength(1));
  expect(posts(api)[0]?.body).toMatchObject({
    harness: "codex",
    model: "gpt-6-luna",
    effort: "low",
  });
});

test("Claude Code Model reads Claude Code default and sends the pick", async () => {
  const { api } = await open(bothWorld({ extra: modelsRoute }));
  await userEvent.type(displayName(), "dev");
  await openMore();
  const model = screen.getByRole("combobox", { name: "Model" });
  expect(model).toHaveTextContent("Model default");
  await pickOption(model, "opus");
  await userEvent.click(create());
  await waitFor(() => expect(posts(api)).toHaveLength(1));
  expect(posts(api)[0]?.body).toMatchObject({ harness: "claude", model: "opus" });
});

test("a Codex profile on a Host runner carries the Host · full access badge on its option's second line; a Docker one does not", async () => {
  await open(
    bothWorld({
      profiles: [
        { ...codexProfile, runner: hostRunner },
        { ...profileSummary("dockerish"), harness: "codex" as const, runner: dockerRunner },
      ],
    }),
  );
  await userEvent.click(radio("Codex"));
  await userEvent.click(screen.getByRole("combobox", { name: "Start from" }));
  const local = await screen.findByRole("option", { name: /codexer/ });
  expect(within(local).getByText("Host · full access")).toBeInTheDocument();
  expect(within(local).getByRole("img", { name: "Warning" })).toBeInTheDocument();
  const docker = screen.getByRole("option", { name: /dockerish/ });
  expect(within(docker).queryByText("Host · full access")).toBeNull();
});

test("a Host-runner profile of a harness with no localRisk has no badge on its option", async () => {
  await open(bothWorld({ profiles: [profileSummary("lead")] }));
  await userEvent.click(screen.getByRole("combobox", { name: "Start from" }));
  const lead = await screen.findByRole("option", { name: /lead/ });
  expect(within(lead).queryByText("Host · full access")).toBeNull();
});

// --- New order: Start from, Harness, Model and Effort, Runner and Image, Credential ---

const note = (field: string) =>
  document.getElementById(`field-${field}-help`)?.textContent || undefined;
const opusModels = perCredential({
  "GET /api/harnesses/claude/models": () =>
    json({
      models: [
        {
          id: "opus",
          label: "Opus",
          default: true,
          efforts: ["low", "medium", "high"],
          defaultEffort: "high",
        },
        { id: "haiku", label: "Haiku", efforts: ["low"] },
      ],
    }),
});
const backendDev = {
  profiles: [
    { ...profileSummary("backend-dev"), displayName: "Backend dev" },
    codexProfileSummary(),
  ],
  details: {
    "backend-dev": profileDetail(
      profileConfig({
        displayName: "Backend dev",
        description: "Writes the backend",
        model: "opus",
        effort: "low",
        image: "ghcr.io/acme/agent:1",
        credential: "prod",
        runner: "this-machine-docker",
      }),
      [],
      "backend-dev",
    ),
  },
};
const pickProfileByName = (name: RegExp) =>
  pickComboOption(screen.getByRole("combobox", { name: "Start from" }), name);

test("Start from is the first field, lists Blank and every profile of every harness, with the Blank help", async () => {
  await open(bothWorld({ profiles: [profileSummary("backend-dev"), codexProfileSummary()] }));
  const trigger = screen.getByRole("combobox", { name: "Start from" });
  expect(trigger.compareDocumentPosition(harnessGroup()) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
  expect(trigger).toHaveTextContent("Blank");
  expect(note("profile")).toBe("Blank: set its role later in Configure.");
  await userEvent.click(trigger);
  expect(await screen.findByRole("option", { name: /Blank/ })).toBeInTheDocument();
  expect(screen.getByRole("option", { name: /backend-dev/ })).toBeInTheDocument();
  expect(screen.getByRole("option", { name: /codexer/ })).toBeInTheDocument();
});

test("no profiles: Start from isn't rendered", async () => {
  await open({ profiles: [] });
  expect(screen.queryByRole("combobox", { name: "Start from" })).toBeNull();
});

test("picking a profile locks its harness and prefills its fields, each saying From backend-dev.", async () => {
  await open(
    bothWorld({
      credentials: [credential("work"), credential("prod"), codexKey()],
      extra: opusModels,
      ...backendDev,
    }),
  );
  await pickProfileByName(/backend-dev|Backend dev/);
  await waitFor(() => expect(displayName()).toHaveValue("Backend dev"));
  expect(radio("Codex")).toBeDisabled();
  // The chosen card stays focusable so the lock note is reachable; it is only marked disabled.
  expect(radio("Claude Code")).toHaveAttribute("aria-disabled", "true");
  expect(
    screen.getByText("Set by profile backend-dev. Choose Blank to change."),
  ).toBeInTheDocument();
  // The profile's credential has its own model list, which loads after the pick.
  await waitFor(() =>
    expect(screen.getByRole("combobox", { name: "Model" })).toHaveTextContent("Opus"),
  );
  expect(screen.getByRole("combobox", { name: "Effort" })).toHaveTextContent("Low");
  expect(screen.getByRole("textbox", { name: "Image" })).toHaveValue("ghcr.io/acme/agent:1");
  expect(screen.getByRole("combobox", { name: "Credential" })).toHaveTextContent("prod");
  for (const f of ["displayName", "model", "effort", "image", "credential"])
    expect(note(f)).toBe("From backend-dev.");
  await openMore();
  expect(screen.getByRole("textbox", { name: "Description" })).toHaveValue("Writes the backend");
  expect(note("description")).toBe("From backend-dev.");
});

test("editing a prefilled field drops its From note", async () => {
  await open(
    bothWorld({
      credentials: [credential("work"), credential("prod"), codexKey()],
      extra: opusModels,
      ...backendDev,
    }),
  );
  await pickProfileByName(/backend-dev|Backend dev/);
  await waitFor(() => expect(displayName()).toHaveValue("Backend dev"));
  await userEvent.type(displayName(), "!");
  expect(note("displayName")).toBeUndefined();
  expect(note("image")).toBe("From backend-dev.");
});

test("choosing Blank unlocks the harness and takes back what the profile filled", async () => {
  await open(
    bothWorld({
      credentials: [credential("work"), credential("prod"), codexKey()],
      extra: opusModels,
      ...backendDev,
    }),
  );
  await pickProfileByName(/backend-dev|Backend dev/);
  await waitFor(() => expect(displayName()).toHaveValue("Backend dev"));
  await pickComboOption(screen.getByRole("combobox", { name: "Start from" }), /Blank/);
  expect(radio("Codex")).toBeEnabled();
  expect(displayName()).toHaveValue("");
  expect(screen.getByRole("combobox", { name: "Model" })).toHaveTextContent("Default (opus)");
  expect(screen.getByRole("textbox", { name: "Image" })).toHaveValue("");
  expect(screen.getByRole("combobox", { name: "Credential" })).not.toHaveTextContent("prod");
  expect(note("model")).toBeUndefined();
});

test("a profile naming a missing credential leaves Credential empty with a warning", async () => {
  await open({
    credentials: [credential("work"), credential("prod")],
    profiles: [profileSummary("lead")],
    details: { lead: profileDetail(profileConfig({ credential: "gone" })) },
  });
  await pickProfileByName(/lead/);
  expect(await screen.findByText("Credential “gone” no longer exists.")).toBeInTheDocument();
  expect(screen.getByRole("combobox", { name: "Credential" })).not.toHaveTextContent(/work|prod/);
});

test("a profile naming a missing credential warns even when the harness has exactly one other credential, and does not preselect it", async () => {
  const { api } = await open({
    credentials: [credential("only")],
    profiles: [profileSummary("lead")],
    details: { lead: profileDetail(profileConfig({ credential: "gone" })) },
    extra: createdRoutes(),
  });
  await pickProfileByName(/lead/);
  expect(await screen.findByText("Credential “gone” no longer exists.")).toBeInTheDocument();
  expect(screen.getByRole("combobox", { name: "Credential" })).not.toHaveTextContent("only");
  await userEvent.click(create());
  expect(await screen.findByText("Pick a credential.")).toBeInTheDocument();
  expect(posts(api)).toHaveLength(0);
});

test("the picked profile's description is the help line under Start from; no model line, and No description. when it has none", async () => {
  await open({
    profiles: [
      { ...profileSummary("lead"), model: "opus" },
      { ...profileSummary("quiet"), description: "" },
    ],
    details: {
      lead: profileDetail(profileConfig({ model: "opus", description: "Leads the team" })),
      quiet: profileDetail(profileConfig({ description: "" }), [], "quiet"),
    },
  });
  expect(note("profile")).toBe("Blank: set its role later in Configure.");
  await pickProfileByName(/lead/);
  await waitFor(() => expect(note("profile")).toBe("The lead role."));
  expect(screen.queryByText(/model opus/)).toBeNull();
  await pickProfileByName(/quiet/);
  await waitFor(() => expect(note("profile")).toBe("No description."));
});

test("a profile naming a missing kit shows Missing · Remove and opens More options", async () => {
  await open({
    profiles: [profileSummary("lead")],
    details: { lead: profileDetail(profileConfig({ kits: ["ghost", "github"] })) },
  });
  await pickProfileByName(/lead/);
  await waitFor(() => expect(more()).toHaveAttribute("aria-expanded", "true"));
  const ghost = document.querySelector("[data-kit=ghost]") as HTMLElement;
  const missing = within(ghost).getByText("Missing");
  // Crimson with the alert icon: a missing reference, never colour alone.
  expect(missing).toHaveClass("text-destructive");
  expect(missing.querySelector("svg")).not.toBeNull();
  expect(screen.getByText("Kit “ghost” no longer exists.")).toBeInTheDocument();
  expect(document.querySelector("[data-kit=github]")?.textContent).not.toMatch(/Missing/);
  await userEvent.click(within(ghost).getByRole("button", { name: "Remove ghost" }));
  expect(document.querySelector("[data-kit=ghost]")).toBeNull();
});

test("Create with the only known harness not installed says so, and sends nothing", async () => {
  const claude = harnessesBothBody.harnesses[0];
  const { api, dialog } = await open({
    extra: {
      "GET /api/harnesses": () => json({ harnesses: [{ ...claude, installed: false }] }),
      ...createdRoutes(),
    },
  });
  await userEvent.type(displayName(), "dev");
  await userEvent.click(create());
  expect(
    await within(dialog).findByText("Claude Code isn't installed on this server."),
  ).toBeInTheDocument();
  expect(posts(api)).toHaveLength(0);
});

test("Create before the installed harnesses are known says it is still checking, and sends nothing", async () => {
  const { api, dialog } = await open({
    extra: {
      "GET /api/harnesses": () => json({ error: { code: "internal", message: "down" } }, 500),
      ...createdRoutes(),
    },
  });
  await userEvent.type(displayName(), "dev");
  await userEvent.click(create());
  expect(
    await within(dialog).findByText(
      "Still checking the installed harnesses. Try again in a moment.",
    ),
  ).toBeInTheDocument();
  expect(posts(api)).toHaveLength(0);
});

test("Create before the runner list is known says it is still checking, and sends nothing", async () => {
  const { api, dialog } = await open({
    extra: {
      "GET /api/runners": () => json({ error: { code: "internal", message: "down" } }, 500),
      ...createdRoutes(),
    },
  });
  await userEvent.type(displayName(), "dev");
  await userEvent.click(create());
  expect(
    await within(dialog).findByText("Still checking the runners. Try again in a moment."),
  ).toBeInTheDocument();
  expect(posts(api)).toHaveLength(0);
});

test("Harness cards say each harness's credential state; the last used harness is preselected", async () => {
  localStorage.setItem("bwn-last-harness", "codex");
  await open(bothWorld({ credentials: [credential("a"), credential("b")] }));
  expect(radio("Claude Code")).toHaveAccessibleDescription("2 credentials");
  expect(radio("Codex")).toHaveAccessibleDescription("Not signed in");
  expect(radio("Codex")).toBeChecked();
});

test("picking a harness with no credential opens the inline Add credential", async () => {
  await open(bothWorld({ credentials: [credential("work")] }));
  expect(screen.queryByRole("group", { name: "Add credential" })).toBeNull();
  await userEvent.click(radio("Codex"));
  expect(await screen.findByRole("group", { name: "Add credential" })).toBeInTheDocument();
});

test("Antigravity Model and Effort both read Antigravity default", async () => {
  const [claude, codex] = harnessesBothBody.harnesses;
  const agy = {
    ...codex,
    id: "antigravity" as const,
    label: "Antigravity",
    credentialKinds: ["api_key" as const],
  };
  await open({
    credentials: [
      credential("work"),
      { ...credential("gem", "api_key"), harness: "antigravity" as "claude" },
    ],
    extra: {
      "GET /api/harnesses": () => json({ harnesses: [claude, agy] }),
      ...createdRoutes(),
      "GET /api/harnesses/antigravity/models": () => json({ models: [] }),
    },
  });
  await userEvent.click(radio("Antigravity"));
  expect(screen.getByRole("combobox", { name: "Model" })).toHaveTextContent("Antigravity default");
  expect(screen.getByRole("combobox", { name: "Effort" })).toHaveTextContent("Antigravity default");
});

test("switching harness says Model, effort and credential now use Codex. until the next edit, and switching back restores Claude's choices", async () => {
  await open(bothWorld({ extra: { ...modelsRoute, ...opusModels } }));
  await pickOption(screen.getByRole("combobox", { name: "Model" }), "Haiku");
  await userEvent.type(displayName(), "Ada");
  await userEvent.click(radio("Codex"));
  expect(displayName()).toHaveValue("Ada");
  expect(screen.getByText("Model, effort and credential now use Codex.")).toBeInTheDocument();
  expect(screen.getByRole("combobox", { name: "Model" })).toHaveTextContent(
    "Default (gpt-6.2-sol)",
  );
  await userEvent.click(radio("Claude Code"));
  expect(screen.getByRole("combobox", { name: "Model" })).toHaveTextContent("Haiku");
  expect(displayName()).toHaveValue("Ada");
  expect(screen.getByText("Model, effort and credential now use Claude Code.")).toBeInTheDocument();
  await userEvent.type(displayName(), "x");
  expect(screen.queryByText(/now use/)).toBeNull();
});

test("Model and Effort read Default (opus) and Default (high) and are outside More options", async () => {
  await open({ extra: opusModels });
  await waitFor(() =>
    expect(screen.getByRole("combobox", { name: "Model" })).toHaveTextContent("Default (opus)"),
  );
  expect(screen.getByRole("combobox", { name: "Effort" })).toHaveTextContent("Default (high)");
  expect(more()).toHaveAttribute("aria-expanded", "false");
});

test("Effort lists only the chosen model's levels; a model without the effort resets it with a note", async () => {
  await open({ extra: opusModels });
  await waitFor(() =>
    expect(screen.getByRole("combobox", { name: "Model" })).toHaveTextContent("Default (opus)"),
  );
  const effort = screen.getByRole("combobox", { name: "Effort" });
  await pickOption(effort, "High");
  await pickOption(screen.getByRole("combobox", { name: "Model" }), "Haiku");
  await userEvent.click(effort);
  // Haiku lists no default effort, so the row never borrows Opus's.
  expect((await screen.findAllByRole("option")).map((o) => o.textContent)).toEqual([
    "Default",
    "Low",
  ]);
  await userEvent.keyboard("{Escape}");
  expect(effort).toHaveTextContent(/^Default$/);
  expect(note("effort")).toBe("Effort reset: Haiku has no High effort.");
});

test("choosing the Default model resets an effort the default model lacks, with the note", async () => {
  const { api } = await open(bothWorld({ extra: modelsRoute }));
  await userEvent.type(displayName(), "dev");
  await userEvent.click(radio("Codex"));
  await openMore();
  const model = screen.getByRole("combobox", { name: "Model" });
  await waitFor(() => expect(model).toHaveTextContent("Default (gpt-6.2-sol)"));
  await pickOption(model, "GPT-6 Luna");
  await pickOption(screen.getByRole("combobox", { name: "Effort" }), "Ultra");
  await pickOption(model, /^Default \(gpt-6\.2-sol\)/);
  expect(note("effort")).toBe("Effort reset: GPT-6.2 Sol has no Ultra effort.");
  expect(screen.getByRole("combobox", { name: "Effort" })).toHaveTextContent("Default");
  await userEvent.click(create());
  await waitFor(() => expect(posts(api)).toHaveLength(1));
  expect(posts(api)[0]?.body).not.toHaveProperty("effort");
});

test("a profile whose harness isn't installed keeps its harness on the locked picker, and Create says so", async () => {
  const [claude, codex] = harnessesBothBody.harnesses;
  const { api, dialog } = await open({
    credentials: [credential("work"), codexKey()],
    profiles: [codexProfileSummary()],
    details: {
      codexer: profileDetail(
        profileConfig({ harness: "codex", runner: "this-machine-docker" }),
        [],
        "codexer",
      ),
    },
    extra: {
      "GET /api/harnesses": () => json({ harnesses: [claude, { ...codex, installed: false }] }),
      ...createdRoutes(),
    },
  });
  await userEvent.type(displayName(), "dev");
  await pickProfileByName(/codexer/);
  await waitFor(() => expect(radio("Codex")).toBeChecked());
  expect(radio("Claude Code")).not.toBeChecked();
  await userEvent.click(create());
  expect(
    await within(dialog).findByText("Codex isn't installed on this server."),
  ).toBeInTheDocument();
  expect(posts(api)).toHaveLength(0);
});

test("Runner lists the usable runners, the default chosen, with Image under a runner that takes one", async () => {
  await open();
  expect(runner()).toHaveTextContent("This machine (Docker)");
  expect(screen.getByRole("textbox", { name: "Image" })).toBeInTheDocument();
  expect(note("image")).toBe("Leave empty to use the default image.");
  expect(note("runner")).toBe("Only people can change this later, in Configure.");
  expect(await optionNames(runner())).toEqual([
    "This machine (Docker)This machine · Docker",
    "This machine (Host)This machine · HostHost · full access",
  ]);
  await pickRunner("This machine (Host)");
  expect(screen.queryByRole("textbox", { name: "Image" })).toBeNull();
});

test("one usable runner is a read-only line", async () => {
  const { api } = await open({
    runners: runnersBody({
      host: { status: "unavailable", reason: "Host runners are turned off on this server." },
    }),
    extra: createdRoutes(),
  });
  expect(screen.getByText("Runner · This machine (Docker)")).toBeInTheDocument();
  expect(screen.queryByRole("combobox", { name: "Runner" })).toBeNull();
  await userEvent.type(displayName(), "dev");
  await userEvent.click(create());
  await waitFor(() => expect(posts(api)).toHaveLength(1));
  expect(posts(api)[0]?.body).not.toHaveProperty("runner");
});

test("with the default runner unavailable, the usable one is shown and sent", async () => {
  const { api } = await open({
    runners: runnersBody({
      docker: { status: "unavailable", reason: "This machine has no Docker Engine." },
    }),
    extra: createdRoutes(),
  });
  expect(screen.getByText("Runner · This machine (Host)")).toBeInTheDocument();
  expect(screen.queryByRole("textbox", { name: "Image" })).toBeNull();
  await userEvent.type(displayName(), "dev");
  await userEvent.click(create());
  await waitFor(() => expect(posts(api)).toHaveLength(1));
  expect(posts(api)[0]?.body).toMatchObject({ runner: "this-machine-host" });
});

test("a profile whose runner is turned off says so under Start from", async () => {
  await open(
    {
      details: {
        lead: profileDetail(profileConfig(), [
          {
            severity: "warning",
            file: "profile.yaml",
            path: "runner",
            message: "Host runners are turned off on this server.",
          },
        ]),
      },
    },
    { profile: "lead" },
  );
  expect(
    await within(document.getElementById("profile-summary") as HTMLElement).findByText(
      "Host runners are turned off on this server.",
    ),
  ).toBeInTheDocument();
});

test("with no usable runner the field says to add one first", async () => {
  await open({
    runners: runnersBody({
      docker: { status: "unavailable", reason: "This machine has no Docker Engine." },
      host: { status: "unavailable", reason: "Host runners are turned off on this server." },
    }),
  });
  expect(screen.getByText("No runner is available.")).toBeInTheDocument();
  expect(screen.queryByRole("combobox", { name: "Runner" })).toBeNull();
  expect(screen.queryByRole("textbox", { name: "Image" })).toBeNull();
});

test("with no usable runner submitting from the keyboard is refused by the field's own line, once, and sends nothing", async () => {
  const { api } = await open({
    runners: runnersBody({
      docker: { status: "unavailable", reason: "This machine has no Docker Engine." },
      host: { status: "unavailable", reason: "Host runners are turned off on this server." },
    }),
    extra: createdRoutes(),
  });
  // The primary is "Add a runner" now, so only Enter in a field submits.
  await userEvent.type(displayName(), "dev{Enter}");
  // A role query walks the whole sheet's accessibility tree; the field's own element is the one to read.
  await waitFor(() =>
    expect(document.getElementById("field-runner")).toHaveAttribute("role", "alert"),
  );
  const alert = document.getElementById("field-runner") as HTMLElement;
  expect(alert).toHaveTextContent("Add a runner first");
  expect(alert).toHaveAttribute("aria-invalid", "true");
  await waitFor(() => expect(alert).toHaveFocus());
  expect(screen.getAllByText("Add a runner first")).toHaveLength(1);
  expect(screen.queryByRole("textbox", { name: "Image" })).toBeNull();
  expect(posts(api)).toHaveLength(0);
});

test("a malformed image is refused on blur with Not a valid image reference.", async () => {
  await open();
  await userEvent.type(screen.getByRole("textbox", { name: "Image" }), "Not An Image!!");
  await userEvent.tab();
  expect(await screen.findByText("Not a valid image reference.")).toBeInTheDocument();
});

test("a Host runner shows the risk block in place of Image", async () => {
  await open(bothWorld());
  await userEvent.click(radio("Codex"));
  await pickRunner("This machine (Host)");
  expect(screen.getByText(RISK)).toBeInTheDocument();
  expect(screen.queryByRole("textbox", { name: "Image" })).toBeNull();
});

test("Credential lists this harness's credentials, preselects the only one, and has New credential inline", async () => {
  await open(bothWorld({ credentials: [credential("work"), codexKey()] }));
  const trigger = screen.getByRole("combobox", { name: "Credential" });
  expect(trigger).toHaveTextContent("work");
  await userEvent.click(trigger);
  expect(await screen.findAllByRole("option")).toHaveLength(1);
  await userEvent.keyboard("{Escape}");
  await userEvent.click(screen.getByRole("button", { name: "New credential" }));
  expect(await screen.findByRole("group", { name: "Add credential" })).toBeInTheDocument();
});

test("with two credentials and none picked, Create focuses Credential with Pick a credential.", async () => {
  const { api } = await open({ credentials: [credential("work"), credential("prod")] });
  await userEvent.type(displayName(), "dev");
  await userEvent.click(create());
  expect(screen.getByRole("combobox", { name: "Credential" })).toHaveFocus();
  expect(document.getElementById("field-credential-error")).toHaveTextContent("Pick a credential.");
  expect(posts(api)).toHaveLength(0);
});

// --- Projects ---

const project = (id: string, over: Partial<Project> = {}): Project => ({
  id,
  name: id[0]?.toUpperCase() + id.slice(1),
  folder: id,
  description: "",
  agents: [],
  hostAccess: false,
  blocked: false,
  createdBy: null,
  createdAt: "2026-12-10T10:00:00.000Z",
  archived: null,
  deletion: null,
  ...over,
});
/** The live projects are whatever `list` holds when asked. */
const projectsRoute = (list: Project[]) => ({
  "GET /api/projects": () => json({ projects: list, archived: [], everyone: { blocked: false } }),
});
const twoProjects = () => [project("brownie"), project("mindmount")];
const projectReads = (api: { calls: { method: string; url: string }[] }) =>
  api.calls.filter((c) => c.method === "GET" && c.url === "/api/projects").length;
const addProjects = () => screen.getByRole("button", { name: "Add projects" });
const projectsField = () => screen.getByRole("group", { name: /^Projects/ });
const pickProjects = async (...names: string[]) => {
  await userEvent.click(await screen.findByRole("button", { name: "Add projects" }));
  for (const n of names)
    await userEvent.click(await screen.findByRole("option", { name: new RegExp(n) }));
  await userEvent.keyboard("{Escape}");
};
const chip = (name: string) => screen.queryByRole("button", { name: `Remove ${name}` });

test("Projects comes after Manager, optional, with nothing picked and no New project row", async () => {
  await open({ extra: projectsRoute(twoProjects()) });
  const field = await screen.findByRole("group", { name: "Projects Optional" });
  expect(managerTrigger().compareDocumentPosition(field)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(field.compareDocumentPosition(more())).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(within(field).queryByRole("list")).toBeNull();
  await userEvent.click(addProjects());
  expect(await screen.findByRole("option", { name: /Brownie/ })).toBeInTheDocument();
  expect(screen.queryByRole("option", { name: /New project/ })).toBeNull();
});

test("a profile doesn't fill Projects", async () => {
  await open(
    {
      profiles: [profileSummary("lead")],
      extra: {
        ...projectsRoute(twoProjects()),
        "GET /api/profiles/lead": () =>
          json(profileDetail(profileConfig({ description: "Leads" }))),
      },
    },
    { profile: "lead" },
  );
  const field = await screen.findByRole("group", { name: "Projects Optional" });
  expect(within(field).queryByRole("list")).toBeNull();
});

test("with no project picked the body has no projects, and nothing is refetched", async () => {
  const { api } = await open({ extra: { ...createdRoutes(), ...projectsRoute(twoProjects()) } });
  await screen.findByRole("group", { name: /^Projects/ });
  await userEvent.type(displayName(), "dev{Enter}");
  await waitFor(() => expect(posts(api)).toHaveLength(1));
  expect(posts(api)[0]?.body).not.toHaveProperty("projects");
  await arrivalsSettled();
  expect(projectReads(api)).toBe(1);
});

test("two picked projects are sent, and the projects are refetched after the create", async () => {
  const { api } = await open({ extra: { ...createdRoutes(), ...projectsRoute(twoProjects()) } });
  await pickProjects("Brownie", "Mindmount");
  await userEvent.type(displayName(), "dev{Enter}");
  await waitFor(() => expect(posts(api)).toHaveLength(1));
  expect(posts(api)[0]?.body).toMatchObject({ projects: ["brownie", "mindmount"] });
  await waitFor(() => expect(projectReads(api)).toBe(2));
  expect(notify).not.toHaveBeenCalled();
});

test("a picked project that is no longer live isn't shown or sent", async () => {
  const list = twoProjects();
  const { api, queryClient } = await open({
    extra: { ...createdRoutes(), ...projectsRoute(list) },
  });
  await pickProjects("Brownie", "Mindmount");
  list.splice(0, 1);
  await act(() => queryClient.invalidateQueries({ queryKey: ["projects"] }));
  await waitFor(() => expect(chip("Brownie")).toBeNull());
  expect(chip("Mindmount")).toBeInTheDocument();
  await userEvent.type(displayName(), "dev{Enter}");
  await waitFor(() => expect(posts(api)).toHaveLength(1));
  expect(posts(api)[0]?.body).toMatchObject({ projects: ["mindmount"] });
});

test("the picks are kept with the draft, and a draft from before this field has none", async () => {
  await open({ extra: projectsRoute(twoProjects()) });
  await pickProjects("Brownie");
  act(() => closeSheet());
  act(() => openSheet({ kind: "new-agent" }));
  await sheet();
  await waitFor(() => expect(chip("Brownie")).toBeInTheDocument());
  act(() => closeSheet());

  const { projects: _, ...old } = { ...blankDraft(), displayName: "Old" };
  const kept = renderHook(() => useSheetDraft<object>("new-agent", blankDraft));
  kept.result.current.save(old);
  kept.unmount();
  act(() => openSheet({ kind: "new-agent" }));
  await sheet();
  expect(await screen.findByDisplayValue("Old")).toBeInTheDocument();
  expect(within(projectsField()).queryByRole("list")).toBeNull();
});

/** Opens New agent on a kept draft that has Brownie picked, over `read` as the project list. */
async function openPicked(read: () => Response | Promise<Response>) {
  const kept = renderHook(() => useSheetDraft<object>("new-agent", blankDraft));
  kept.result.current.save({ ...blankDraft(), displayName: "dev", projects: ["brownie"] });
  kept.unmount();
  return open({ extra: { ...createdRoutes(), "GET /api/projects": read } });
}
const stillChecking = "Still checking the projects. Try again in a moment.";

test("Create with picks waits for a project list that is still loading", async () => {
  const { api, dialog } = await openPicked(() => new Promise<Response>(() => {}));
  await userEvent.click(create());
  expect(await within(dialog).findByText(stillChecking)).toBeInTheDocument();
  expect(posts(api)).toHaveLength(0);
  expect(projectReads(api)).toBe(1);
});

test("Create with picks reads a failed project list again, and then goes through", async () => {
  let fail = true;
  const { api, dialog } = await openPicked(() =>
    fail
      ? json({ error: { code: "internal", message: "boom" } }, 500)
      : json({ projects: twoProjects(), archived: [], everyone: { blocked: false } }),
  );
  await within(dialog).findByText("Couldn't load the list.");
  fail = false;
  await userEvent.click(create());
  expect(await within(dialog).findByText(stillChecking)).toBeInTheDocument();
  expect(posts(api)).toHaveLength(0);
  await waitFor(() => expect(chip("Brownie")).toBeInTheDocument());
  expect(projectReads(api)).toBe(2);
  await userEvent.click(create());
  await waitFor(() => expect(posts(api)).toHaveLength(1));
  expect(posts(api)[0]?.body).toMatchObject({ projects: ["brownie"] });
});

test("the Host note follows the chosen runner, before and after there is a handle", async () => {
  await open({ extra: projectsRoute(twoProjects()) });
  const note = (who: string) =>
    `${who} runs on a Host runner: other agents on that machine can open these projects' files too.`;
  await pickProjects("Brownie");
  expect(projectsField()).not.toHaveTextContent("Host runner");
  await pickRunner(hostRunner.label);
  expect(projectsField()).toHaveTextContent(note("This agent"));
  await userEvent.type(displayName(), "dev");
  expect(projectsField()).toHaveTextContent(note("@dev"));
  await pickRunner(dockerRunner.label);
  expect(projectsField()).not.toHaveTextContent("Host runner");
});

const refuseProjects =
  (error: object, status = 422) =>
  () =>
    json({ error }, status);

test("an error on projects lands on the field", async () => {
  await open({
    extra: {
      ...projectsRoute(twoProjects()),
      "POST /api/agents": refuseProjects({
        code: "validation_error",
        message: "bad",
        fields: { projects: "Too many projects." },
      }),
    },
  });
  await pickProjects("Brownie");
  await userEvent.type(displayName(), "dev{Enter}");
  expect(await within(projectsField()).findByText("Too many projects.")).toBeInTheDocument();
  expect(projectsField()).toHaveAttribute("aria-invalid", "true");
});

test("project_not_found says so on the field, refetches the list, and the next Create goes without it", async () => {
  const list = twoProjects();
  let refused = false;
  const { api } = await open({
    extra: {
      ...createdRoutes(),
      ...projectsRoute(list),
      "POST /api/agents": () => {
        if (refused) return json({ agent: agentSummary({ handle: "dev" }), notAdded: [] }, 201);
        refused = true;
        list.splice(0, 1);
        return json({ error: { code: "project_not_found", message: "Project not found." } }, 404);
      },
    },
  });
  await pickProjects("Brownie", "Mindmount");
  await userEvent.type(displayName(), "dev{Enter}");
  expect(await within(projectsField()).findByText("Project not found.")).toBeInTheDocument();
  await waitFor(() => expect(chip("Brownie")).toBeNull());
  await userEvent.click(create());
  await waitFor(() => expect(posts(api)).toHaveLength(2));
  expect(posts(api)[1]?.body).toMatchObject({ projects: ["mindmount"] });
});

test("project_not_found with no live project left is said under the form", async () => {
  const list = [project("brownie")];
  await open({
    extra: {
      ...projectsRoute(list),
      "POST /api/agents": () => {
        list.splice(0, 1);
        return json({ error: { code: "project_not_found", message: "Project not found." } }, 404);
      },
    },
  });
  await pickProjects("Brownie");
  await userEvent.type(displayName(), "dev{Enter}");
  expect(await within(await sheet()).findByText("Project not found.")).toBeInTheDocument();
});

const names = ["Brow\u202enie", "Mindmount", "Radar", "Shop", "Site"];
const failed = (n: number) => names.slice(0, n).map((name, i) => ({ id: `p${i}`, name }));
/** An agent that is created but not added to the first `n` projects. */
const partly = (n: number) => ({
  ...createdRoutes(),
  ...projectsRoute(twoProjects()),
  "POST /api/agents": () =>
    json({ agent: agentSummary({ handle: "dev" }), notAdded: failed(n) }, 201),
});
const toastText = (list: string, them = "them") =>
  `@dev was created, but couldn't be added to ${list}. Add ${them} in Configure.`;

test.each([
  [1, "Brow⟨U+202E⟩nie", "it"],
  [2, "Brow⟨U+202E⟩nie and Mindmount", "them"],
  [5, "Brow⟨U+202E⟩nie, Mindmount and 3 more", "them"],
])(
  "%i projects that couldn't be added: the chat opens and a toast stays",
  async (n, list, them) => {
    const { router } = await open({ extra: partly(n) });
    await pickProjects("Brownie");
    await userEvent.type(displayName(), "dev{Enter}");
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(`/agents/${refFor("dev")}/chat`),
    );
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "New agent" })).toBeNull());
    expect(notify).toHaveBeenCalledExactlyOnceWith({
      text: toastText(list, them),
      durationMs: Number.POSITIVE_INFINITY,
      action: { label: "Configure", run: expect.any(Function) },
    });
  },
);

test("the toast's Configure opens the agent's Configure at Identity", async () => {
  const { router } = await open({ extra: partly(1) });
  await pickProjects("Brownie");
  await userEvent.type(displayName(), "dev{Enter}");
  await waitFor(() => expect(notify).toHaveBeenCalled());
  act(() => vi.mocked(notify).mock.calls[0]?.[0].action?.run());
  await waitFor(() =>
    expect(router.state.location.pathname).toBe(`/agents/${refFor("dev")}/config`),
  );
  expect(router.state.location.search).toEqual({ section: "identity" });
});

/** A create held until `release`, after the sheet was closed. */
async function closedBeforeAnswer(n: number) {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const routes = partly(n);
  const utils = await open({
    extra: {
      ...routes,
      "POST /api/agents": async () => {
        await gate;
        return routes["POST /api/agents"]();
      },
    },
  });
  await pickProjects("Brownie");
  await userEvent.type(displayName(), "dev{Enter}");
  await waitFor(() => expect(posts(utils.api)).toHaveLength(1));
  act(() => closeSheet());
  return { ...utils, release };
}

test("closed before the answer: that toast comes in place of Created", async () => {
  const { release, router, queryClient } = await closedBeforeAnswer(2);
  release();
  await waitFor(() => expect(notify).toHaveBeenCalled());
  await arrivalsSettled();
  expect(notify).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      text: toastText("Brow⟨U+202E⟩nie and Mindmount"),
      durationMs: Number.POSITIVE_INFINITY,
    }),
  );
  expect(router.state.location.pathname).toBe("/agents");
  // Nothing shows the list now: its next use reads it again.
  expect(queryClient.getQueryState(["projects"])?.isInvalidated).toBe(true);
});

test("signed out before the answer: no toast", async () => {
  const { release } = await closedBeforeAnswer(2);
  act(() => resetDrafts());
  release();
  await new Promise((r) => setTimeout(r, 50));
  await arrivalsSettled();
  expect(notify).not.toHaveBeenCalled();
});
