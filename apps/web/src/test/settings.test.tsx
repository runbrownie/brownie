import type { CredentialSummary, SecretSummary } from "@brownie/shared";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { TOASTER_LABEL } from "@/components/ui/toaster";
import { getSheetState, resetSheets } from "@/features/sheets/sheet-store";
import { teamSettings } from "@/test/agent-screens-fixtures";
import { principal } from "@/test/chat-fixtures";
import { endAnimation } from "@/test/end-animation";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { longPress } from "@/test/long-press";
import { type Handler, json, mockApi } from "@/test/mock-api";
import { refFor } from "@/test/refs";
import { alice, renderApp } from "@/test/render-app";
import { runnersBody } from "@/test/session-fixtures";

vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
let pushFrame: (m: unknown) => void = () => {};
vi.mock("@/lib/ws", () => ({
  connectWs: (o: { onMessage?: (m: unknown) => void }) => {
    pushFrame = (m) => o.onMessage?.(m);
    return { close() {}, status: () => "open", send: () => true };
  },
}));
afterEach(() => {
  resetSheets();
  vi.unstubAllGlobals();
});

const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
const cred = (o: Partial<CredentialSummary> = {}): CredentialSummary => ({
  name: "work",
  harness: "claude",
  kind: "oauth_token",
  lastVerifiedAt: hoursAgo(2),
  lastError: null,
  expiresAt: null,
  rejected: false,
  usedBy: [],
  archivedUsedBy: [],
  profilesUsing: 0,
  createdBy: null,
  createdAt: "2026-11-01T00:00:00.000Z",
  rateLimit: null,
  ...o,
});
const secret = (o: Partial<SecretSummary> = {}): SecretSummary => ({
  key: "github-token",
  displayName: "GitHub token",
  updatedAt: hoursAgo(3),
  usedBy: { kits: [], profiles: [], agents: [] },
  ...o,
});

type World = {
  credentials?: CredentialSummary[];
  secrets?: SecretSummary[];
  extra?: Record<string, Handler>;
};
/** Lists are live arrays: mutation handlers push or splice, and the refetch sees it. */
function world(w: World = {}) {
  const state = {
    credentials: w.credentials ?? [],
    secrets: w.secrets ?? [],
  };
  const api = mockApi({
    "GET /api/host": () => json({ platform: "linux", hostname: "box", home: "/home/or" }),
    "GET /api/credentials": () => json({ credentials: state.credentials }),
    "GET /api/secrets": () => json({ secrets: state.secrets }),
    "GET /api/runners": () => json(runnersBody()),
    "GET /api/principals": () => json({ principals: [principal(refFor("lead"), "lead")] }),
    ...w.extra,
  });
  return { api, state };
}
const settingsCalls = (api: { calls: { method: string; url: string }[] }) =>
  api.calls
    .filter((c) =>
      /^\/api\/(credentials|secrets|runners|users|invites|settings\/team)$/.test(c.url),
    )
    .map((c) => `${c.method} ${c.url}`);
const section = (name: string) => screen.findByRole("region", { name });
const row = (region: HTMLElement, name: string) =>
  within(region)
    .getAllByRole("listitem")
    .find((li) => li.getAttribute("data-name") === name) as HTMLElement;
const describedText = (el: HTMLElement) =>
  (el.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .map((id) => document.getElementById(id)?.textContent ?? "")
    .join(" ");

test("add credential: method radios, a password field, Verifying…, a rejected token under the field, then the row", async () => {
  let release: (r: Response) => void = () => {};
  const { api, state } = world({
    extra: {
      "POST /api/credentials": () =>
        new Promise<Response>((r) => {
          release = r;
        }),
    },
  });
  renderApp("/settings/credentials", alice);
  const region = await section("Credentials");
  await userEvent.click(within(region).getByRole("button", { name: "Add credential" }));
  expect(within(region).getByLabelText("Name")).toHaveFocus();
  await userEvent.click(within(region).getByRole("radio", { name: "Paste a token" }));
  expect(within(region).getByRole("radio", { name: "Paste a token" })).toBeChecked();
  expect(within(region).getByRole("radio", { name: "Paste an API key" })).not.toBeChecked();
  const name = within(region).getByLabelText("Name");
  const token = within(region).getByLabelText("Token");
  expect(token).toHaveAttribute("type", "password");
  expect(token).toHaveAttribute("autocomplete", "new-password");
  await userEvent.type(name, "work");
  await userEvent.type(token, "sk-bad");
  await userEvent.click(within(region).getByRole("button", { name: "Verify and add" }));
  expect(await within(region).findByRole("button", { name: /Verifying…/ })).toBeInTheDocument();
  release(
    json(
      {
        error: {
          code: "credential_rejected",
          message: "Claude rejected this token. Create a new one with `claude setup-token`.",
        },
      },
      422,
    ),
  );
  await waitFor(() => expect(token).toHaveAttribute("aria-invalid", "true"));
  expect(describedText(token)).toBe(
    "Claude rejected this token. Create a new one with claude setup-token.",
  );
  expect(token).toHaveFocus();
  // Second try succeeds.
  api.on("POST /api/credentials", (body) => {
    const c = cred({ name: (body as { name: string }).name });
    state.credentials.push(c);
    return json({ credential: c }, 201);
  });
  await userEvent.clear(token);
  await userEvent.type(token, "sk-good");
  await userEvent.click(within(region).getByRole("button", { name: "Verify and add" }));
  await waitFor(() => expect(row(region, "work")).toBeDefined());
  expect(row(region, "work")).toHaveTextContent("OAuth token");
  expect(row(region, "work")).toHaveTextContent("Verified 2 hours ago");
  expect(api.calls.find((c) => c.method === "POST")?.body).toEqual({
    name: "work",
    harness: "claude",
    kind: "oauth_token",
    value: "sk-bad",
  });
});

test("Replace token: an unverifiable check warns under the token and announces a failure line", async () => {
  world({
    credentials: [cred({ name: "work" })],
    extra: {
      "PUT /api/credentials/work/value": () =>
        json(
          {
            error: {
              code: "credential_unverifiable",
              message: "Couldn't reach Claude to verify. Try again.",
            },
          },
          422,
        ),
    },
  });
  renderApp("/settings/credentials", alice);
  const u = userEvent.setup();
  const creds = await section("Credentials");
  await waitFor(() => expect(row(creds, "work")).toBeDefined());
  await u.click(within(row(creds, "work")).getByRole("button", { name: "Actions for work" }));
  await u.click(await screen.findByRole("menuitem", { name: "Replace token" }));
  const token = within(creds).getByLabelText("New token");
  await u.type(token, "sk-new");
  await u.click(within(creds).getByRole("button", { name: "Verify and save" }));
  const line = await within(creds).findByText("Couldn't replace the token.");
  expect(line.closest("[role=alert]")).not.toBeNull();
  expect(describedText(token)).toContain("Couldn't reach Claude to verify. Try again.");
  expect(token).not.toHaveAttribute("aria-invalid");
  expect(token).toHaveValue("sk-new");
});

test.each([
  [
    "Replace token",
    "/settings/credentials",
    "Credentials",
    async (u: ReturnType<typeof userEvent.setup>, region: HTMLElement) => {
      await waitFor(() => expect(row(region, "work")).toBeDefined());
      await u.click(within(row(region, "work")).getByRole("button", { name: "Actions for work" }));
      await u.click(await screen.findByRole("menuitem", { name: "Replace token" }));
      return within(region).getByLabelText("New token");
    },
    "Enter the token.",
  ],
  [
    "Replace value",
    "/settings/secrets",
    "Secrets",
    async (u: ReturnType<typeof userEvent.setup>, region: HTMLElement) => {
      await waitFor(() => expect(row(region, "github-token")).toBeDefined());
      await u.click(
        within(row(region, "github-token")).getByRole("button", { name: "Replace value" }),
      );
      return screen.findByLabelText("New value"); // in the sheet over the page
    },
    "Enter a value.",
  ],
])("%s validates on blur of a changed field", async (_name, path, title, open, message) => {
  world({
    credentials: [cred({ name: "work" })],
    secrets: [secret()],
  });
  renderApp(path, alice);
  const u = userEvent.setup();
  const field = await open(u, await section(title));
  await u.type(field, "a");
  await u.clear(field);
  await u.tab();
  expect(describedText(field)).toBe(message);
});

test("credential row: Verify visible, Replace token and Delete… in the menu; used ones can't be deleted", async () => {
  const { api } = world({
    credentials: [
      cred({ name: "work", usedBy: ["lead"] }),
      cred({ name: "old", archivedUsedBy: ["c"], lastError: "Claude rejected this token." }),
      cred({ name: "spare" }),
    ],
    extra: {
      "POST /api/credentials/spare/verify": () => json({ credential: cred({ name: "spare" }) }),
    },
  });
  renderApp("/settings/credentials", alice);
  const region = await section("Credentials");
  await waitFor(() => expect(row(region, "work")).toBeDefined());
  expect(row(region, "work")).toHaveTextContent("Used by @lead");
  expect(row(region, "old")).toHaveTextContent("Last check failed: Claude rejected this token.");
  expect(row(region, "old")).toHaveTextContent("Not used · archived: @c");
  // §6.3 names Verify as a secondary (outline) action; the icon-only menu trigger stays ghost.
  expect(within(row(region, "work")).getByRole("button", { name: "Verify" })).toHaveAttribute(
    "data-variant",
    "outline",
  );
  // Decision 20: a section-header action sits inside its section, so it is ghost.
  expect(within(region).getByRole("button", { name: "Add credential" })).toHaveAttribute(
    "data-variant",
    "ghost",
  );
  expect(within(row(region, "work")).getByRole("link", { name: "@lead" })).toHaveAttribute(
    "href",
    `/agents/${refFor("lead")}/chat`,
  );

  await userEvent.click(
    within(row(region, "work")).getByRole("button", { name: "Actions for work" }),
  );
  expect(screen.getByRole("menuitem", { name: "Replace token" })).toBeInTheDocument();
  expect(screen.getByRole("menuitem", { name: "Delete (used by @lead)" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  expect(screen.getByRole("menuitem", { name: "Delete (used by @lead)" })).toHaveAttribute(
    "data-variant",
    "destructive",
  );
  await userEvent.keyboard("{Escape}");

  await userEvent.click(
    within(row(region, "old")).getByRole("button", { name: "Actions for old" }),
  );
  expect(
    screen.getByRole("menuitem", { name: "Delete (archived @c still uses it)" }),
  ).toHaveAttribute("aria-disabled", "true");
  await userEvent.keyboard("{Escape}");

  await userEvent.click(within(row(region, "spare")).getByRole("button", { name: "Verify" }));
  expect(await within(region).findByText("Verified.")).toBeInTheDocument();
  expect(api.calls.some((c) => c.url === "/api/credentials/spare/verify")).toBe(true);
});

test.each([
  ["google", "Sign in with Google"],
  ["chatgpt", "Sign in with ChatGPT"],
])("deleting a %s credential tells to add it again with %s", async (kind, method) => {
  world({ credentials: [cred({ name: "work", kind } as Partial<CredentialSummary>)] });
  renderApp("/settings/credentials", alice);
  const region = await section("Credentials");
  await waitFor(() => expect(row(region, "work")).toBeDefined());
  await userEvent.click(
    within(row(region, "work")).getByRole("button", { name: "Actions for work" }),
  );
  await userEvent.click(screen.getByRole("menuitem", { name: "Delete…" }));
  expect(screen.getByRole("alertdialog", { name: "Delete credential work?" })).toHaveTextContent(
    `Its token is erased and can't be shown again. To use it later, add it again with ${method}.`,
  );
});

test("deleting an unused credential confirms, then calls DELETE", async () => {
  const { api, state } = world({
    credentials: [cred({ name: "work" })],
    extra: {
      "DELETE /api/credentials/work": () => {
        state.credentials = [];
        return json(null, 204);
      },
    },
  });
  renderApp("/settings/credentials", alice);
  const region = await section("Credentials");
  await waitFor(() => expect(row(region, "work")).toBeDefined());
  await userEvent.click(
    within(row(region, "work")).getByRole("button", { name: "Actions for work" }),
  );
  await userEvent.click(screen.getByRole("menuitem", { name: "Delete…" }));
  const dialog = screen.getByRole("alertdialog", { name: "Delete credential work?" });
  expect(dialog).toHaveTextContent(
    "Its token is erased and can't be shown again. To use it later, add it again with Sign in with Claude.",
  );
  expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
  await userEvent.click(within(dialog).getByRole("button", { name: "Delete work" }));
  expect(await within(region).findByText("Deleted work.")).toBeInTheDocument();
  expect(api.calls.some((c) => c.method === "DELETE" && c.url === "/api/credentials/work")).toBe(
    true,
  );
});

test("a credential taken while the dialog was open shows a crimson row line linking the agents", async () => {
  world({
    credentials: [cred({ name: "work" })],
    extra: {
      "DELETE /api/credentials/work": () =>
        json(
          {
            error: {
              code: "credential_in_use",
              message: "Used by @lead. Change their credential first.",
              usedBy: ["lead"],
              archivedUsedBy: [],
              profiles: [],
            },
          },
          409,
        ),
    },
  });
  const { router } = renderApp("/settings/credentials", alice);
  const region = await section("Credentials");
  await waitFor(() => expect(row(region, "work")).toBeDefined());
  await userEvent.click(
    within(row(region, "work")).getByRole("button", { name: "Actions for work" }),
  );
  await userEvent.click(screen.getByRole("menuitem", { name: "Delete…" }));
  await userEvent.click(
    within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete work" }),
  );
  await within(row(region, "work")).findByText(/Change their credential first\./);
  const alert = within(row(region, "work"))
    .getAllByRole("alert")
    .find((a) => a.textContent?.includes("Change their credential first.")) as HTMLElement;
  expect(alert).toHaveTextContent("Used by @lead. Change their credential first.");
  await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
  // The agent's handle goes to its Configuration page at Run settings, where the fix is made; no sheet opens.
  const handle = within(alert).getByRole("link", { name: "@lead" });
  expect(handle).toHaveAttribute("href", `/agents/${refFor("lead")}/config?section=run-settings`);
  await userEvent.click(handle);
  await waitFor(() => {
    expect(router.state.location.pathname).toBe(`/agents/${refFor("lead")}/config`);
    expect(router.state.location.search).toEqual({ section: "run-settings" });
  });
  expect(getSheetState().parent).toBeUndefined();
});

test("a credential carried only by a Chief of Staff the viewer can't see: the refusal names its owner label", async () => {
  world({
    credentials: [cred({ name: "work" })],
    extra: {
      "DELETE /api/credentials/work": () =>
        json(
          {
            error: {
              code: "credential_in_use",
              message: "Carried by: Or's Chief of Staff.",
              usedBy: [],
              archivedUsedBy: [],
              profiles: [],
              chiefsOfStaff: ["Or's Chief of Staff"],
            },
          },
          409,
        ),
    },
  });
  renderApp("/settings/credentials", alice);
  const region = await section("Credentials");
  await waitFor(() => expect(row(region, "work")).toBeDefined());
  await userEvent.click(
    within(row(region, "work")).getByRole("button", { name: "Actions for work" }),
  );
  await userEvent.click(screen.getByRole("menuitem", { name: "Delete…" }));
  await userEvent.click(
    within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete work" }),
  );
  const alert = await waitFor(() => {
    const a = within(row(region, "work"))
      .getAllByRole("alert")
      .find((x) => x.textContent?.includes("Or's Chief of Staff"));
    expect(a).toBeDefined();
    return a as HTMLElement;
  });
  expect(alert).toHaveTextContent(/^Carried by: Or's Chief of Staff\.$/);
  expect(within(alert).queryByRole("link")).toBeNull();
});

test.each([["credentials", "Credentials", "work"]] as const)(
  "after principal_updated, the %s section shows the agent's new handle",
  async (page, title, name) => {
    const { state } = world({
      credentials: [cred({ name: "work", usedBy: ["lead"] })],
    });
    renderApp(`/settings/${page}`, alice);
    const region = await section(title);
    await waitFor(() => expect(row(region, name)).toHaveTextContent("Used by @lead"));
    state.credentials = [cred({ name: "work", usedBy: ["builder"] })];
    act(() =>
      pushFrame({
        type: "principal_updated",
        principal: { ...principal(refFor("lead"), "builder"), kind: "agent" },
      }),
    );
    await waitFor(() => expect(row(region, name)).toHaveTextContent("Used by @builder"));
  },
);

test.each([false, true])(
  "credentials: a Delete blocked by many agents names three and counts the rest (drawer %s)",
  async (phone) => {
    const original = window.matchMedia;
    if (phone) fakeMatchMedia.install(true, { coarse: true });
    try {
      const many = ["ada", "bob", "ceo", ...Array.from({ length: 211 }, (_, i) => `agent-${i}`)];
      world({
        credentials: [
          cred({ name: "work", usedBy: many }),
          cred({ name: "old", archivedUsedBy: many.slice(0, 5) }),
          cred({ name: "few", usedBy: ["ada", "bob", "ceo"] }),
        ],
      });
      renderApp("/settings/credentials", alice);
      const region = await section("Credentials");
      await waitFor(() => expect(row(region, "work")).toBeDefined());
      const item = phone ? "button" : "menuitem";
      const open = async (name: string) => {
        const t = within(row(region, name)).getByRole("button", { name: `Actions for ${name}` });
        if (phone) {
          fireEvent.pointerDown(t, { button: 0, pointerType: "touch" });
          fireEvent.click(t);
          return screen.findByRole("dialog", { name });
        }
        await userEvent.click(t);
        return screen.findByRole("menu");
      };
      const close = async (surface: HTMLElement) => {
        if (phone) {
          fireEvent.click(within(surface).getByRole("button", { name: "Cancel" }));
          endAnimation(surface);
          await waitFor(() =>
            expect(document.querySelector("[data-slot=drawer-content]")).toBeNull(),
          );
        } else await userEvent.keyboard("{Escape}");
      };
      let surface = await open("work");
      expect(
        within(surface).getByRole(item, { name: "Delete (used by @ada, @bob, @ceo +211 more)" }),
      ).toHaveAttribute("aria-disabled", "true");
      await close(surface);
      surface = await open("old");
      expect(
        within(surface).getByRole(item, {
          name: "Delete (archived @ada, @bob, @ceo +2 more still use it)",
        }),
      ).toBeInTheDocument();
      await close(surface);
      surface = await open("few");
      expect(
        within(surface).getByRole(item, { name: "Delete (used by @ada, @bob, @ceo)" }),
      ).toBeInTheDocument();
      // The row's own Usage line still names everyone.
      expect(row(region, "work")).toHaveTextContent("@agent-210");
    } finally {
      window.matchMedia = original;
    }
  },
);

test("Add secret waits for the secrets list: a failed load shows no add button or form", async () => {
  mockApi({
    "GET /api/credentials": () => json({ credentials: [] }),
    "GET /api/secrets": () => json({ error: { code: "internal", message: "boom" } }, 500),
  });
  renderApp("/settings/secrets?addSecret=GH_TOKEN", alice);
  const region = await section("Secrets");
  expect(within(region).queryByRole("button", { name: "Add secret" })).not.toBeInTheDocument();
  expect(within(region).queryByLabelText("Display name")).not.toBeInTheDocument();
});

test("a failing section shows its own error line, with Retry", async () => {
  let fail = true;
  world({
    extra: {
      "GET /api/credentials": () =>
        fail
          ? json({ error: { code: "internal", message: "boom" } }, 500)
          : json({ credentials: [cred()] }),
    },
  });
  renderApp("/settings/credentials", alice);
  const region = await section("Credentials");
  const text = await within(region).findByText("Couldn't load credentials.");
  const line = text.parentElement as HTMLElement;
  const icon = line.querySelector("svg");
  expect(icon).toHaveAttribute("aria-hidden", "true");
  // The route loader's failure is the section's error, never the route's.
  expect(screen.queryByText("Couldn't load settings.")).not.toBeInTheDocument();
  fail = false;
  await userEvent.click(within(line).getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(row(region, "work")).toBeInTheDocument());
  expect(within(region).queryByText("Couldn't load credentials.")).not.toBeInTheDocument();
});

test("secrets and runners show their own error lines", async () => {
  world({
    extra: {
      "GET /api/secrets": () => json({ error: { code: "internal", message: "boom" } }, 500),
      "GET /api/runners": () => json({ error: { code: "internal", message: "boom" } }, 500),
    },
  });
  renderApp("/settings/secrets", alice);
  expect(
    await within(await section("Secrets")).findByText("Couldn't load secrets."),
  ).toBeInTheDocument();
  await userEvent.click(
    within(screen.getByRole("navigation", { name: "Settings" })).getByRole("link", {
      name: "Runners",
    }),
  );
  expect(
    await within(await section("Runners")).findByText("Couldn't load runners."),
  ).toBeInTheDocument();
});

test("rate-limit lines refetch every minute while the Credentials page is open", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const { api } = world();
    renderApp("/settings/credentials", alice);
    await section("Credentials");
    const count = (url: string) => api.calls.filter((c) => c.url === url).length;
    const creds = count("/api/credentials");
    vi.advanceTimersByTime(60_000);
    await waitFor(() => expect(count("/api/credentials")).toBe(creds + 1));
  } finally {
    vi.useRealTimers();
  }
});

test("credential rows show the rate-limit line", async () => {
  const until = new Date(Date.now() + 2 * 3_600_000);
  world({
    credentials: [
      cred({ name: "work", rateLimit: null }),
      cred({ name: "paused", rateLimit: null, pausedUntil: until.toISOString(), pauseExact: true }),
      cred({
        name: "fine",
        rateLimit: {
          status: "allowed",
          type: "five_hour",
          utilization: 0.1,
          resetsAt: null,
          observedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
        },
      }),
    ],
  });
  renderApp("/settings/credentials", alice);
  const region = await section("Credentials");
  await waitFor(() => expect(row(region, "work")).toBeInTheDocument());
  expect(row(region, "work")).toHaveTextContent("No rate-limit data yet");
  expect(row(region, "paused")).toHaveTextContent(/Rate-limited until .*\d\d:\d\d/);
  expect(row(region, "fine")).toHaveTextContent("Within limits · seen 5 minutes ago");
});

test.each([
  ["/settings/credentials", ["GET /api/credentials"]],
  ["/settings/secrets", ["GET /api/secrets"]],
  ["/settings/runners", ["GET /api/runners"]],
  ["/settings/users", ["GET /api/users", "GET /api/invites"]],
  ["/settings/team", ["GET /api/settings/team"]],
])("%s loads only its own queries", async (path, expected) => {
  const { api } = world({
    extra: {
      "GET /api/users": () => json({ users: [] }),
      "GET /api/invites": () => json({ invites: [] }),
      "GET /api/settings/team": () => json(teamSettings({ warmWindowMinutes: 70 })),
    },
  });
  renderApp(path, alice);
  await screen.findByRole("navigation", { name: "Settings" });
  await waitFor(() => expect(settingsCalls(api)).toEqual(expect.arrayContaining(expected)));
  await screen.findAllByRole("region", { name: (n) => !n.startsWith(TOASTER_LABEL) });
  // Not deduplicated: the loader fetches, and the section skips its own mount fetch.
  expect(settingsCalls(api).sort()).toEqual([...expected].sort());
});

test("a hover preload warms a list once; entering the page then reuses it", async () => {
  const { api } = world({ credentials: [cred()] });
  const { router } = renderApp("/settings/secrets", alice);
  await section("Secrets");
  api.calls.length = 0;
  await router.preloadRoute({ to: "/settings/credentials" });
  expect(settingsCalls(api)).toEqual(["GET /api/credentials"]);
  await router.preloadRoute({ to: "/settings/credentials" });
  expect(settingsCalls(api)).toEqual(["GET /api/credentials"]);
});

test("sub-nav lists the five pages; the current one is aria-current", async () => {
  world();
  renderApp("/settings/runners", alice);
  const nav = await screen.findByRole("navigation", { name: "Settings" });
  const links = within(nav).getAllByRole("link");
  expect(links.map((l) => l.textContent)).toEqual([
    "Credentials",
    "Secrets",
    "Runners",
    "Users",
    "Team",
  ]);
  const current = links.filter((l) => l.getAttribute("aria-current") === "page");
  expect(current.map((l) => l.textContent)).toEqual(["Runners"]);
  await userEvent.click(within(nav).getByRole("link", { name: "Secrets" }));
  expect(await section("Secrets")).toBeInTheDocument();
  expect(within(nav).getByRole("link", { name: "Secrets" })).toHaveAttribute(
    "aria-current",
    "page",
  );
});

test("Runners lists every runner by its label, with its status and what it is", async () => {
  world({
    extra: {
      "GET /api/runners": () =>
        json(
          runnersBody({
            host: { status: "unavailable", reason: "Host runners are turned off on this server." },
          }),
        ),
    },
  });
  renderApp("/settings/runners", alice);
  const region = await section("Runners");
  await waitFor(() => expect(row(region, "this-machine-docker")).toBeDefined());
  expect(row(region, "this-machine-docker")).toHaveTextContent(
    "This machine (Docker)ReadyThis machine · Docker0 agents",
  );
  expect(row(region, "this-machine-host")).toHaveTextContent(
    "This machine (Host)UnavailableThis machine · Host0 agents",
  );
});

test("the Section select shows the current page, and picking another navigates", async () => {
  world();
  const { router } = renderApp("/settings/secrets", alice);
  // jsdom has no layout: which of the nav and the select shows at a width is the browser pass's.
  const select = await screen.findByRole("combobox", { name: "Section" });
  expect(select).toHaveTextContent("Secrets");
  await userEvent.click(select);
  await userEvent.click(await screen.findByRole("option", { name: "Runners" }));
  expect(await section("Runners")).toBeInTheDocument();
  expect(router.state.location.pathname).toBe("/settings/runners");
});

test.each([["credentials", "Credentials", "work", ["Replace token", "Delete…"]]] as const)(
  "phone: a %s row's menu is a drawer titled with its name",
  async (path, name, item, items) => {
    const original = window.matchMedia;
    fakeMatchMedia.install(true, { coarse: true });
    try {
      world({ credentials: [cred({ name: "work" })] });
      renderApp(`/settings/${path}`, alice);
      const region = await section(name);
      await waitFor(() => expect(row(region, item)).toBeDefined());
      const trigger = within(row(region, item)).getByRole("button", {
        name: `Actions for ${item}`,
      });
      fireEvent.pointerDown(trigger, { button: 0, pointerType: "touch" });
      fireEvent.click(trigger);
      const drawer = await screen.findByRole("dialog", { name: item });
      for (const label of items)
        expect(within(drawer).getByRole("button", { name: label })).toBeInTheDocument();
    } finally {
      window.matchMedia = original;
    }
  },
);

test.each([["credentials", "Credentials", "work"]] as const)(
  "touch: a 500ms press on a %s row opens its menu at the point",
  async (path, name, item) => {
    world({ credentials: [cred({ name: "work" })] });
    renderApp(`/settings/${path}`, alice);
    const region = await section(name);
    await waitFor(() => expect(row(region, item)).toBeDefined());
    const li = row(region, item);
    expect(li).toHaveAttribute("data-longpress-region");
    longPress(within(li).getByText(item), { x: 15, y: 35 });
    expect(await screen.findByRole("menu", { name: item })).toBeInTheDocument();
    expect(document.querySelector<HTMLElement>("[data-menu-stand-in].size-0")?.style.top).toBe(
      "35px",
    );
    // The ⋯ still opens it from its own edge afterwards.
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await userEvent.click(within(li).getByRole("button", { name: `Actions for ${item}` }));
    expect(await screen.findByRole("menu")).toBeInTheDocument();
    expect(document.querySelector("[data-menu-stand-in].size-0")).toBeNull();
  },
);

test.each([
  ["credentials", "Credentials", "work", false],
  ["credentials", "Credentials", "work", true],
] as const)(
  "touch: closing a long-pressed %s row's menu returns focus to its ⋯, not <body> (%s %s, drawer %s)",
  async (path, name, item, phone) => {
    const original = window.matchMedia;
    if (phone) fakeMatchMedia.install(true, { coarse: true });
    try {
      world({ credentials: [cred({ name: "work" })] });
      renderApp(`/settings/${path}`, alice);
      const region = await section(name);
      await waitFor(() => expect(row(region, item)).toBeDefined());
      const li = row(region, item);
      longPress(within(li).getByText(item), { x: 15, y: 35 });
      if (phone) {
        const drawer = await screen.findByRole("dialog", { name: item });
        fireEvent.click(within(drawer).getByRole("button", { name: "Cancel" }));
        endAnimation(drawer);
        await waitFor(() =>
          expect(document.querySelector("[data-slot=drawer-content]")).toBeNull(),
        );
      } else {
        fireEvent.keyDown(await screen.findByRole("menu", { name: item }), { key: "Escape" });
        await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      }
      await waitFor(() =>
        expect(within(li).getByRole("button", { name: `Actions for ${item}` })).toHaveFocus(),
      );
    } finally {
      window.matchMedia = original;
    }
  },
);

test("a press that starts in a row's inline field never opens the menu", async () => {
  world({ credentials: [cred({ name: "work" })] });
  renderApp("/settings/credentials", alice);
  const region = await section("Credentials");
  await waitFor(() => expect(row(region, "work")).toBeDefined());
  const u = userEvent.setup();
  await u.click(within(row(region, "work")).getByRole("button", { name: "Actions for work" }));
  await u.click(await screen.findByRole("menuitem", { name: /Replace/ }));
  const field = await waitFor(() => {
    const input = row(region, "work").querySelector("input");
    expect(input).not.toBeNull();
    return input as HTMLInputElement;
  });
  longPress(field);
  expect(screen.queryByRole("menu")).toBeNull();
});
