import {
  type AttemptView,
  CHATGPT_SIGN_IN_LOST,
  type CredentialSummary,
  GOOGLE_SIGN_IN_LOST,
  HARNESSES,
  MSG,
} from "@brownie/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Profiler } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { notify } from "@/components/ui/toaster";
import { credentialsQueryOptions, harnessesQueryOptions } from "@/features/settings/api";
import { bindSheetQueryClient, sheetBodies } from "@/features/sheets/sheet-bodies";
import { sessionQueryOptions } from "@/lib/session";
import { json, mockApi } from "@/test/mock-api";
import { CredentialsSection } from "./credentials-section";
import { signInQueryOptions } from "./sign-in/api";
import { resetSignIn } from "./sign-in/use-sign-in";

const navigate = vi.fn();
const openSheet = vi.fn();
const expirySpy = vi.fn();

vi.mock("@/components/ui/toaster", () => ({ notify: vi.fn() }));
vi.mock("@tanstack/react-router", async (orig) => ({
  ...(await orig<typeof import("@tanstack/react-router")>()),
  useNavigate: () => navigate,
}));
vi.mock("@/features/sheets/sheet-store", async (orig) => ({
  ...(await orig<typeof import("@/features/sheets/sheet-store")>()),
  openSheet: (...a: unknown[]) => openSheet(...a),
}));
vi.mock("./sign-in/expiry", async (orig) => {
  const m = await orig<typeof import("./sign-in/expiry")>();
  return {
    ...m,
    expiryState: (...a: Parameters<typeof m.expiryState>) => {
      expirySpy();
      // A fixed locale and zone: the machine's own would change the text.
      return m.expiryState(a[0], a[1], "en-GB", "UTC");
    },
  };
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2027-11-03T12:00:00Z"));
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  resetSignIn();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  bindSheetQueryClient(undefined);
});

const cred = (o: Partial<CredentialSummary> = {}): CredentialSummary => ({
  name: "work",
  harness: "claude",
  kind: "oauth_token",
  lastVerifiedAt: "2027-11-03T10:00:00Z",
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

/** The signed-in viewer's user id. */
const ME = "u-me";

function renderSection(list: CredentialSummary[], props: { arriveAt?: string } = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(credentialsQueryOptions.queryKey, list);
  qc.setQueryData(sessionQueryOptions.queryKey, { user: { id: ME } } as never);
  const ui = (p: { arriveAt?: string }) => (
    <QueryClientProvider client={qc}>
      <CredentialsSection {...p} />
    </QueryClientProvider>
  );
  const r = render(ui(props));
  return { qc, rerender: (p: { arriveAt?: string }) => r.rerender(ui(p)) };
}

const signIn = () => screen.queryByRole("button", { name: "Sign in again" });

test.each([
  [{ expiresAt: "2028-01-15T00:00:00Z" }, "Expires Jan 2028", false],
  [{ expiresAt: "2027-11-12T00:00:00Z" }, "Expires in 9 days", true],
  [{ expiresAt: "2027-11-01T00:00:00Z" }, "Expired 1 Nov 2027", true],
  [{ expiresAt: null }, null, false],
] as const)("row state %#", (patch, text, button) => {
  renderSection([cred({ kind: "oauth_token", ...patch })]);
  if (text) expect(screen.getByText(text)).toBeInTheDocument();
  expect(!!signIn()).toBe(button);
});

test("a rejected OAuth credential shows Sign in again after its failure line", () => {
  renderSection([cred({ rejected: true, lastError: "Claude rejected this token." })]);
  const failure = screen.getByText(/Last check failed/);
  const button = screen.getByRole("button", { name: "Sign in again" });
  expect(failure.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

test("an api key never shows Sign in again", async () => {
  renderSection([cred({ kind: "api_key", rejected: true, expiresAt: "2027-11-01T00:00:00Z" })]);
  expect(signIn()).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Actions for work" }));
  expect(screen.queryByRole("menuitem", { name: "Sign in again" })).toBeNull();
});

test("an expired credential whose last check failed shows no failure line, only the expiry", () => {
  renderSection([
    cred({ expiresAt: "2027-11-01T00:00:00Z", lastError: "Claude rejected this token." }),
  ]);
  expect(screen.queryByText(/Last check failed/)).toBeNull();
  expect(screen.getByText("Expired 1 Nov 2027")).toBeInTheDocument();
});

test("a rejected credential with a far expiry puts Sign in again right after the failure line", () => {
  renderSection([
    cred({
      rejected: true,
      lastError: "Claude rejected this token.",
      expiresAt: "2028-01-15T00:00:00Z",
    }),
  ]);
  const failure = screen.getByText(/Last check failed/);
  const button = screen.getByRole("button", { name: "Sign in again" });
  const expiry = screen.getByText(/^Expires /);
  expect(failure.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(button.compareDocumentPosition(expiry) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

test("the menu has Sign in again for OAuth only, above Replace token", async () => {
  renderSection([cred()]);
  await userEvent.click(screen.getByRole("button", { name: "Actions for work" }));
  const items = screen.getAllByRole("menuitem").map((i) => i.textContent);
  expect(items.slice(0, 2)).toEqual(["Sign in again", "Replace token"]);
});

test("Sign in again (button and menu item) opens the sign-in-again sheet", async () => {
  renderSection([cred({ expiresAt: "2027-11-01T00:00:00Z" })]);
  await userEvent.click(screen.getByRole("button", { name: "Sign in again" }));
  expect(openSheet).toHaveBeenLastCalledWith({ kind: "sign-in-again", name: "work" });
  openSheet.mockClear();
  await userEvent.click(screen.getByRole("button", { name: "Actions for work" }));
  await userEvent.click(screen.getByRole("menuitem", { name: "Sign in again" }));
  expect(openSheet).toHaveBeenCalledWith({ kind: "sign-in-again", name: "work" });
});

test("?credential=work arrives on that row once, after the list loaded, then clears the param", async () => {
  renderSection([cred({ expiresAt: "2027-11-01T00:00:00Z" })], { arriveAt: "work" });
  const row = document.querySelector<HTMLElement>('[data-name="work"]');
  await waitFor(() => expect(row).toHaveAttribute("data-arrived"));
  expect(screen.getByRole("button", { name: "Sign in again" })).toHaveFocus();
  expect(Element.prototype.scrollIntoView).toHaveBeenCalledTimes(1);
  expect(navigate).toHaveBeenCalledTimes(1);
  expect(navigate).toHaveBeenCalledWith({
    to: "/settings/credentials",
    search: {},
    replace: true,
  });
});

test("?credential= on a row without a button focuses the row", async () => {
  renderSection([cred()], { arriveAt: "work" });
  const row = document.querySelector<HTMLElement>('[data-name="work"]');
  await waitFor(() => expect(row).toHaveFocus());
});

test("?credential=gone (no such row) still clears the param and moves nothing", async () => {
  renderSection([cred()], { arriveAt: "gone" });
  await waitFor(() => expect(navigate).toHaveBeenCalledTimes(1));
  expect(document.querySelector("[data-arrived]")).toBeNull();
  expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();
  expect(document.body).toHaveFocus();
});

test("Sign in again buttons and the menu item carry sheetIntent (prefetch on hover, focus, pointerdown)", async () => {
  const { qc } = renderSection([cred({ expiresAt: "2027-11-01T00:00:00Z" })]);
  bindSheetQueryClient(qc);
  const entry = sheetBodies["sign-in-again"];
  if (!entry) throw new Error("sign-in-again is not registered");
  const prefetch = vi.spyOn(entry, "prefetch").mockImplementation(() => {});
  const spec = { kind: "sign-in-again", name: "work" };
  const button = screen.getByRole("button", { name: "Sign in again" });
  await userEvent.hover(button);
  expect(prefetch).toHaveBeenLastCalledWith(qc, spec);
  prefetch.mockClear();
  act(() => button.focus());
  expect(prefetch).toHaveBeenCalledWith(qc, spec);
  prefetch.mockClear();
  fireEvent.pointerDown(button);
  expect(prefetch).toHaveBeenCalledWith(qc, spec);
  prefetch.mockClear();
  await userEvent.click(screen.getByRole("button", { name: "Actions for work" }));
  await userEvent.hover(screen.getByRole("menuitem", { name: "Sign in again" }));
  expect(prefetch).toHaveBeenCalledWith(qc, spec);
});

test("a refetch with unchanged data, and a section re-render, do not re-render the rows", async () => {
  const list = [cred({ name: "a" }), cred({ name: "b" })];
  mockApi({ "GET /api/credentials": () => json({ credentials: list }) });
  const { qc } = renderSection(list);
  const before = expirySpy.mock.calls.length;
  expect(before).toBe(2);
  await act(() => qc.refetchQueries({ queryKey: credentialsQueryOptions.queryKey }));
  // A state change in the section (the add form opens) renders the section, not its rows.
  await userEvent.click(screen.getByRole("button", { name: "Add credential" }));
  expect(within(screen.getByRole("region")).getByLabelText("Name")).toBeInTheDocument();
  expect(expirySpy.mock.calls.length).toBe(before);
});

// Synthetic values only (spec §6): never a real sign-in URL or code.
const attempt = (o: Partial<AttemptView> = {}): AttemptView => ({
  attemptId: "a1",
  state: "awaiting_code",
  url: "https://claude.com/cai/oauth/authorize?state=SYNTHETIC",
  codeDeadline: new Date(Date.now() + 9 * 60_000).toISOString(),
  purpose: "create",
  ...o,
});
const never = () => new Promise<Response>(() => {});

test.each(["awaiting_code", "submitting", "exchanging", "verifying"] as const)(
  "Settings opens the inline form when GET has a live create attempt (%s)",
  async (state) => {
    mockApi({
      "GET /api/credentials": () => json({ credentials: [] }),
      "GET /api/claude-sign-in": () => json({ available: true, attempt: attempt({ state }) }),
      "POST /api/claude-sign-in/code/wait": never,
    });
    renderSection([]);
    expect(await screen.findByRole("form", { name: "Add credential" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add credential" })).toBeNull();
  },
);

test.each([
  ["settled", attempt({ state: "settled" })],
  ["replace", attempt({ purpose: "replace", name: "work" })],
] as const)("Settings never opens the inline form for a %s attempt", async (_, a) => {
  const api = mockApi({
    "GET /api/credentials": () => json({ credentials: [] }),
    "GET /api/claude-sign-in": () => json({ available: true, attempt: a }),
  });
  renderSection([]);
  await waitFor(() => expect(api.calls.some((c) => c.url === "/api/claude-sign-in")).toBe(true));
  await act(async () => {});
  expect(screen.queryByRole("form", { name: "Add credential" })).toBeNull();
  expect(screen.getByRole("button", { name: "Add credential" })).toBeInTheDocument();
});

test("the restored inline form keeps its mount focus off; Ready focuses Open sign-in page", async () => {
  mockApi({
    "GET /api/credentials": () => json({ credentials: [] }),
    "GET /api/claude-sign-in": () => json({ available: true, attempt: attempt() }),
  });
  renderSection([]);
  const link = await screen.findByRole("link", { name: "Open sign-in page" });
  await waitFor(() => expect(link).toHaveFocus());
  expect(screen.getByLabelText("Name")).not.toHaveFocus();
});

test("inline Cancel cancels the attempt (D13) and closes the form", async () => {
  let deleted = 0;
  mockApi({
    "GET /api/credentials": () => json({ credentials: [] }),
    "GET /api/claude-sign-in": () => json({ available: true, attempt: deleted ? null : attempt() }),
    "DELETE /api/claude-sign-in/a1": () => {
      deleted++;
      return new Response(null, { status: 204 });
    },
  });
  const { qc } = renderSection([]);
  await screen.findByRole("link", { name: "Open sign-in page" });
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(deleted).toBe(1));
  expect(screen.queryByRole("form", { name: "Add credential" })).toBeNull();
  await waitFor(() =>
    expect(qc.getQueryData(signInQueryOptions.queryKey)?.attempt ?? null).toBeNull(),
  );
  expect(screen.getByRole("button", { name: "Add credential" })).toBeInTheDocument();
});

test("a sign-in attempt change does not re-render the Settings section (select narrows to isLiveCreate)", async () => {
  mockApi({ "GET /api/credentials": () => json({ credentials: [] }) });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(credentialsQueryOptions.queryKey, []);
  const other = attempt({ purpose: "replace", name: "work" });
  qc.setQueryData(signInQueryOptions.queryKey, { available: true, attempt: other });
  let renders = 0;
  render(
    <QueryClientProvider client={qc}>
      <Profiler id="section" onRender={() => renders++}>
        <CredentialsSection />
      </Profiler>
    </QueryClientProvider>,
  );
  // The query cache notifies on a 0 ms timeout: let each write reach the observers before counting.
  const settle = () => act(() => new Promise((r) => setTimeout(r, 10)));
  await settle();
  const before = renders;
  await act(async () => {
    qc.setQueryData(signInQueryOptions.queryKey, {
      available: true,
      attempt: { ...other, state: "exchanging" },
    });
  });
  await act(async () => {
    qc.setQueryData(signInQueryOptions.queryKey, { available: true, attempt: null });
  });
  await settle();
  expect(renders).toBe(before);
});

test("a create attempt appearing after load does not open the inline form", async () => {
  let live = false;
  mockApi({
    "GET /api/credentials": () => json({ credentials: [] }),
    "GET /api/claude-sign-in": () => json({ available: true, attempt: live ? attempt() : null }),
  });
  const { qc } = renderSection([]);
  await waitFor(() => expect(qc.getQueryData(signInQueryOptions.queryKey)).toBeDefined());
  live = true;
  await act(() => qc.refetchQueries({ queryKey: signInQueryOptions.queryKey }));
  expect(screen.queryByRole("form", { name: "Add credential" })).toBeNull();
  expect(screen.getByRole("button", { name: "Add credential" })).toBeInTheDocument();
});

test("a form opened for a restored attempt stays open, with the ending line, when the attempt ends", async () => {
  let ended = false;
  mockApi({
    "GET /api/credentials": () => json({ credentials: [] }),
    "GET /api/claude-sign-in": () => json({ available: true, attempt: ended ? null : attempt() }),
  });
  const { qc } = renderSection([]);
  await screen.findByRole("link", { name: "Open sign-in page" });
  ended = true;
  await act(() => qc.refetchQueries({ queryKey: signInQueryOptions.queryKey }));
  expect(screen.getByRole("form", { name: "Add credential" })).toBeInTheDocument();
  await waitFor(() => expect(screen.queryByRole("link", { name: "Open sign-in page" })).toBeNull());
  expect(await screen.findByText(MSG.signInEnded)).toBeInTheDocument();
});

// T-23 spec §16 M3 (CPO 8): everyone's Google sign-ins are listed; another person's says whose it is.
test("another person's Google sign-in says who added it and that only their agents can use it", () => {
  renderSection([
    google({ name: "or-google", createdBy: "u-or", addedBy: { id: "u-or", name: "Or" } }),
    google({ name: "my-google", addedBy: { id: ME, name: "Me" } }),
    google({ name: "orphan-google", createdBy: null, addedBy: null }),
    google({ name: "older-google", createdBy: "u-or" }),
    cred({
      name: "gem-key",
      harness: "antigravity",
      kind: "api_key",
      createdBy: "u-or",
      addedBy: { id: "u-or", name: "Or" },
    }),
  ]);
  const line = screen.getByText("Added by Or · only their agents can use it");
  expect(line.closest("[data-credential-row]")).toHaveAttribute("data-name", "or-google");
  // Not on the viewer's own (it would read as someone else's), nor without a named adder, nor on an API key.
  expect(screen.getAllByText(/only their agents can use it/)).toHaveLength(1);
});

test("another person's lost or rejected Google sign-in names who can sign in again; no known adder says only the state", () => {
  renderSection([
    google({
      name: "or-google",
      createdBy: "u-or",
      addedBy: { id: "u-or", name: "Or" },
      rejected: true,
      lastError: GOOGLE_SIGN_IN_LOST,
    }),
    google({
      name: "dana-google",
      createdBy: "u-dana",
      addedBy: { id: "u-dana", name: "Dana" },
      rejected: true,
      lastError: "invalid_grant",
    }),
    google({
      name: "orphan-google",
      createdBy: null,
      rejected: true,
      lastError: GOOGLE_SIGN_IN_LOST,
    }),
    google({ name: "my-google", rejected: true, lastError: GOOGLE_SIGN_IN_LOST }),
  ]);
  const row = (name: string) =>
    screen.getByText(name).closest("[data-credential-row]") as HTMLElement;
  expect(
    within(row("or-google")).getByText("Expired · only Or can sign in again"),
  ).toBeInTheDocument();
  expect(
    within(row("dana-google")).getByText("Rejected · only Dana can sign in again"),
  ).toBeInTheDocument();
  expect(within(row("orphan-google")).getByText("Expired")).toBeInTheDocument();
  expect(within(row("my-google")).getByText("Expired · sign in again")).toBeInTheDocument();
});

test("another person's Google row's menu lists only Delete, with no empty strip; the viewer's own lists Sign in again then Delete", async () => {
  renderSection([
    google({ name: "or-google", createdBy: "u-or", addedBy: { id: "u-or", name: "Or" } }),
    google({ name: "my-google" }),
  ]);
  await userEvent.click(screen.getByRole("button", { name: "Actions for or-google" }));
  expect(screen.getAllByRole("menuitem").map((i) => i.textContent)).toEqual(["Delete…"]);
  expect(screen.queryAllByRole("separator")).toHaveLength(0);
  await userEvent.keyboard("{Escape}");
  await userEvent.click(screen.getByRole("button", { name: "Actions for my-google" }));
  expect(screen.getAllByRole("menuitem").map((i) => i.textContent)).toEqual([
    "Sign in again",
    "Delete…",
  ]);
  expect(screen.getAllByRole("separator")).toHaveLength(1);
});

test("another person's Google sign-in offers no Sign in again, even lost; the viewer's own does", async () => {
  renderSection([
    google({
      name: "or-google",
      createdBy: "u-or",
      addedBy: { id: "u-or", name: "Or" },
      rejected: true,
      lastError: GOOGLE_SIGN_IN_LOST,
    }),
    google({
      name: "orphan-google",
      createdBy: null,
      rejected: true,
      lastError: GOOGLE_SIGN_IN_LOST,
    }),
    google({ name: "my-google", rejected: true, lastError: GOOGLE_SIGN_IN_LOST }),
  ]);
  const row = (name: string) =>
    screen.getByText(name).closest("[data-credential-row]") as HTMLElement;
  expect(within(row("or-google")).queryByRole("button", { name: "Sign in again" })).toBeNull();
  expect(within(row("orphan-google")).queryByRole("button", { name: "Sign in again" })).toBeNull();
  expect(
    within(row("my-google")).getByRole("button", { name: "Sign in again" }),
  ).toBeInTheDocument();
  for (const [name, has] of [
    ["or-google", false],
    ["orphan-google", false],
    ["my-google", true],
  ] as const) {
    await userEvent.click(screen.getByRole("button", { name: `Actions for ${name}` }));
    const items = screen.getAllByRole("menuitem").map((i) => i.textContent);
    expect(items.includes("Sign in again")).toBe(has);
    // A Google sign-in is never replaced by a pasted value (the server refuses it).
    expect(items.some((t) => t?.startsWith("Replace"))).toBe(false);
    await userEvent.keyboard("{Escape}");
  }
});

test("Credentials are grouped under the harness label with a count", () => {
  renderSection([cred({ name: "work" }), cred({ name: "home" })]);
  expect(screen.getByText("Claude Code · 2")).toBeInTheDocument();
});

test("a harness that isn't installed gets a muted note under its group header", async () => {
  const harness = (installed: boolean) => ({
    id: "claude" as const,
    label: "Claude Code",
    installed,
    harnessCapabilities: HARNESSES.claude.capabilities,
    credentialKinds: [...HARNESSES.claude.credentialKinds],
  });
  const note = "Claude Code isn't installed on this server, so agents can't run on it.";
  mockApi({ "GET /api/harnesses": () => json({ harnesses: [harness(true)] }) });
  const first = renderSection([cred()]);
  await waitFor(() => expect(first.qc.getQueryData(harnessesQueryOptions.queryKey)).toBeDefined());
  expect(screen.queryByText(note)).toBeNull();
  cleanup();

  mockApi({ "GET /api/harnesses": () => json({ harnesses: [harness(false)] }) });
  renderSection([cred()]);
  const found = await screen.findByText(note);
  const header = screen.getByRole("heading", { name: /Claude Code · 1/ });
  expect(header.compareDocumentPosition(found) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  // A warning icon plus the words, once for the group (not per row).
  expect(found.closest("p")).toHaveAttribute("data-tone", "warning");
  expect(found.closest("p")?.querySelector("svg")).not.toBeNull();
});

test("the section intro is harness-neutral", () => {
  renderSection([cred()]);
  expect(
    screen.getByText("Sign-ins and API keys agents run with. Each agent picks one."),
  ).toBeInTheDocument();
});

test("a harness that isn't installed is noted even with no credentials at all", async () => {
  mockApi({
    "GET /api/harnesses": () =>
      json({
        harnesses: [
          {
            id: "claude",
            label: "Claude Code",
            installed: false,
            harnessCapabilities: HARNESSES.claude.capabilities,
            credentialKinds: [...HARNESSES.claude.credentialKinds],
          },
        ],
      }),
  });
  renderSection([]);
  expect(await screen.findByText("No credentials yet.")).toBeInTheDocument();
  expect(
    await screen.findByText(
      "Claude Code isn't installed on this server, so agents can't run on it.",
    ),
  ).toBeInTheDocument();
});

const meta = (id: "claude" | "codex") => ({
  id,
  label: HARNESSES[id].label,
  installed: true,
  harnessCapabilities: HARNESSES[id].capabilities,
  credentialKinds: [...HARNESSES[id].credentialKinds],
});

test("an empty harness group says so, named by the harness label", async () => {
  mockApi({
    "GET /api/harnesses": () => json({ harnesses: [meta("claude"), meta("codex")] }),
  });
  renderSection([cred()]);
  expect(await screen.findByText("No Codex credentials.")).toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "Codex · 0" })).toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "Claude Code · 1" })).toBeInTheDocument();
  expect(screen.queryByText("No Claude Code credentials.")).toBeNull();
});

test("a rejected Codex key says so and offers Replace key, which opens the replace form", async () => {
  renderSection([
    cred({
      name: "oai",
      harness: "codex",
      kind: "api_key",
      rejected: true,
      lastError: "OpenAI rejected this key.",
    }),
  ]);
  const failure = screen.getByText("OpenAI rejected this key.");
  const button = screen.getByRole("button", { name: "Replace key" });
  expect(failure.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(signIn()).toBeNull();
  await userEvent.click(button);
  expect(await screen.findByRole("form", { name: "Replace key for oai" })).toBeInTheDocument();
});

test("a ChatGPT credential whose sign-in is lost says Expired, not Rejected", () => {
  renderSection([
    cred({
      name: "gpt",
      harness: "codex",
      kind: "chatgpt",
      rejected: true,
      lastError: CHATGPT_SIGN_IN_LOST,
    }),
  ]);
  expect(screen.getByText("Expired · sign in again")).toBeInTheDocument();
  expect(screen.queryByText(/Rejected/)).toBeNull();
});

test("a rejected ChatGPT credential offers Sign in again (opening the sheet), not Replace key", async () => {
  renderSection([
    cred({
      name: "gpt",
      harness: "codex",
      kind: "chatgpt",
      rejected: true,
      lastError: "ChatGPT rejected this login.",
    }),
  ]);
  // Icon and words, in place of "Verified …" and "Last check failed".
  const failure = screen.getByText("Rejected · sign in again");
  expect(screen.queryByText(/Verified/)).toBeNull();
  expect(screen.queryByText(/Last check failed/)).toBeNull();
  const button = screen.getByRole("button", { name: "Sign in again" });
  expect(button).toHaveAttribute("data-variant", "outline");
  expect(failure.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^Replace/ })).toBeNull();
  await userEvent.click(button);
  expect(openSheet).toHaveBeenCalledWith({ kind: "sign-in-again", name: "gpt" });
  expect(screen.queryByRole("form", { name: /^Replace/ })).toBeNull();
});

/** A Google sign-in the viewer added (spec §16 M3: only the adder may sign in again). */
const google = (o: Partial<CredentialSummary> = {}) =>
  cred({ name: "gem", harness: "antigravity", kind: "google", createdBy: ME, ...o });

test("a google row: Google account, menu has Sign in again and no Replace", async () => {
  renderSection([google()]);
  const row = screen.getByText("gem").closest("[data-credential-row]") as HTMLElement;
  expect(within(row).getByText("Google account")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Actions for gem" }));
  const items = screen.getAllByRole("menuitem").map((i) => i.textContent);
  expect(items).toContain("Sign in again");
  expect(items.some((t) => t?.startsWith("Replace"))).toBe(false);
  await userEvent.click(screen.getByRole("menuitem", { name: "Sign in again" }));
  expect(openSheet).toHaveBeenCalledWith({ kind: "sign-in-again", name: "gem" });
});

test("a lost google row reads Expired · sign in again, with the button and no Replace key", () => {
  renderSection([google({ rejected: true, lastError: GOOGLE_SIGN_IN_LOST })]);
  const failure = screen.getByText("Expired · sign in again");
  expect(screen.queryByText(/Rejected|Last check failed/)).toBeNull();
  const button = screen.getByRole("button", { name: "Sign in again" });
  expect(failure.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^Replace/ })).toBeNull();
});

test("no rate-limit line for Antigravity rows; a refusal's pause still shows (M8)", () => {
  renderSection([
    google(),
    cred({ name: "gem-key", harness: "antigravity", kind: "api_key" }),
    cred({
      name: "gem-paused",
      harness: "antigravity",
      kind: "api_key",
      pausedUntil: "2027-11-03T14:30:00Z",
      pauseExact: true,
    }),
    cred({ name: "claude-work" }),
  ]);
  const row = (name: string) =>
    screen.getByText(name).closest("[data-credential-row]") as HTMLElement;
  for (const name of ["gem", "gem-key"])
    expect(row(name)).not.toHaveTextContent(/rate-limit|Rate-limited|Within limits/i);
  expect(row("gem-paused")).toHaveTextContent(/Rate-limited/);
  expect(row("claude-work")).toHaveTextContent("No rate-limit data yet");
});

test("a Google sign-in added in Settings says so in one inline line, with the account's email, and no toast", async () => {
  const added = google({ name: "dana-google" });
  mockApi({
    "GET /api/harnesses": () =>
      json({
        harnesses: [
          {
            id: "antigravity",
            label: HARNESSES.antigravity.label,
            installed: true,
            harnessCapabilities: HARNESSES.antigravity.capabilities,
            credentialKinds: [...HARNESSES.antigravity.credentialKinds],
          },
        ],
      }),
    "GET /api/credentials": () => json({ credentials: [added] }),
    "GET /api/agy-sign-in": () => json({ available: true, attempt: { state: "idle" } }),
    "POST /api/agy-sign-in": () =>
      json({
        attempt: {
          state: "waiting_code",
          url: "https://accounts.example.com/o/oauth2/auth?state=SYNTHETIC",
          expiresAt: new Date(Date.now() + 9 * 60_000).toISOString(),
        },
      }),
    "POST /api/agy-sign-in/code": () =>
      json({
        attempt: { state: "done", credential: added, email: "dana@example.com", outcome: "added" },
      }),
  });
  renderSection([]);
  await userEvent.click(screen.getByRole("button", { name: "Add credential" }));
  const form = await screen.findByRole("form", { name: "Add credential" });
  await userEvent.click(await within(form).findByRole("button", { name: "Start sign-in" }));
  await userEvent.type(await within(form).findByLabelText("Code or address"), "4/SYNTHETIC");
  await userEvent.click(within(form).getByRole("button", { name: "Sign in and add" }));
  const line = await screen.findByText("Added dana-google · signed in as dana@example.com");
  expect(line).toBeInTheDocument();
  expect(screen.getAllByText(/dana@example\.com/)).toHaveLength(1);
  expect(notify).not.toHaveBeenCalled();
});

test("?credential= names an Antigravity credential a refusal named: its row is scrolled to, tinted and focused", async () => {
  renderSection(
    [
      cred(),
      google({ rejected: true, lastError: GOOGLE_SIGN_IN_LOST }),
      google({ name: "gem-key", kind: "api_key" }),
    ],
    { arriveAt: "gem" },
  );
  const row = document.querySelector<HTMLElement>('[data-name="gem"]');
  await waitFor(() => expect(row).toHaveAttribute("data-arrived"));
  expect(within(row as HTMLElement).getByRole("button", { name: "Sign in again" })).toHaveFocus();
  expect(Element.prototype.scrollIntoView).toHaveBeenCalledTimes(1);
  expect(document.querySelectorAll("[data-arrived]")).toHaveLength(1);
});
