import {
  type AttemptView,
  type CodexAttemptView,
  type CredentialSummary,
  HARNESSES,
  nameSchema,
  type Onboarding,
} from "@brownie/shared";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, test, vi } from "vitest";
import { suggestName } from "@/features/onboarding/onboarding-connect";
import { resetSignIn } from "@/features/settings/sign-in/use-sign-in";
import type { Session } from "@/lib/session";
import { agentSummary, credential, harnessesBothBody } from "@/test/agent-screens-fixtures";
import { type Handler, json, type MockApi, mockApi } from "@/test/mock-api";
import { refFor } from "@/test/refs";
import { alice, renderApp } from "@/test/render-app";
import { dockerRunner, hostRunner, runnersBody, sshHostRunner } from "@/test/session-fixtures";

const auth = vi.hoisted(() => ({ signOut: vi.fn(async () => ({ data: null, error: null })) }));
vi.mock("@/lib/auth-client", () => ({ authClient: auth }));
const connectWs = vi.hoisted(() =>
  vi.fn(() => ({ close: vi.fn(), status: () => "open", send: () => true })),
);
vi.mock("@/lib/ws", () => ({ connectWs }));

const as = (onboarding: Session["user"]["onboarding"]): Session => ({
  user: { ...alice.user, onboarding },
});
const pending = as("pending");

const preview: Onboarding = {
  chief: { ref: refFor("alice-chief-of-staff") },
  defaultName: "Chief of Staff",
  handle: "alice-chief-of-staff",
  options: {
    harnesses: ["claude"],
    models: [{ id: "opus" }],
    efforts: [],
    runner: dockerRunner,
  },
};

/** A request that never answers: the step stays loading. */
const never: Handler = () => new Promise<Response>(() => {});

let api: MockApi;
beforeEach(() => {
  resetSignIn();
  connectWs.mockClear();
  auth.signOut.mockClear();
  api = mockApi({
    "GET /api/credentials": () => json({ credentials: [credential("work")] }),
    "GET /api/claude-sign-in": () => json({ available: true, attempt: null }),
    "GET /api/codex-sign-in": () => json({ available: false, attempt: null }),
    "GET /api/onboarding?": () => json(preview),
  });
});

const heading = (name: string) => screen.findByRole("heading", { level: 1, name });
/** Step 1's heading (design §3.1, §3.2): a first account to connect, or a choice among the team's. */
const CONNECT = "Connect your AI account";
const WHICH = "Which AI account should it use?";

test("a pending user opening /tasks lands on /onboarding?next=/tasks", async () => {
  const { router } = renderApp("/tasks", pending);
  await waitFor(() => expect(router.state.location.pathname).toBe("/onboarding"));
  expect(router.state.location.search).toEqual({ next: "/tasks" });
  expect(await heading(WHICH)).toBeInTheDocument();
  expect(screen.getByText("Step 1 of 2")).toBeInTheDocument();
  // The shell never mounted behind the gate.
  expect(connectWs).not.toHaveBeenCalled();
});

test("the gate keeps the search of the page the pending user opened", async () => {
  const { router } = renderApp("/agents/abc/chat?tail=1", pending);
  await waitFor(() => expect(router.state.location.pathname).toBe("/onboarding"));
  expect(router.state.location.search).toEqual({ next: "/agents/abc/chat?tail=1" });
});

test.each(["done", "skipped"] as const)("a %s user opening /tasks stays on /tasks", async (o) => {
  const { router } = renderApp("/tasks", as(o));
  await waitFor(() => expect(router.state.status).toBe("idle"));
  expect(router.state.location.pathname).toBe("/tasks");
});

test("a skipped user can open /onboarding and stays on it", async () => {
  const { router } = renderApp("/onboarding?step=2&credential=work", as("skipped"));
  expect(await heading("Meet your Chief of Staff")).toBeInTheDocument();
  expect(router.state.location.pathname).toBe("/onboarding");
});

test("a visit to /onboarding from inside the app checks a session older than a few seconds again: done elsewhere goes on", async () => {
  const { router, queryClient } = renderApp("/tasks", as("skipped"));
  await waitFor(() => expect(router.state.status).toBe("idle"));
  // The tab's session was read a minute ago; meanwhile the Chief of Staff was met in another tab.
  queryClient.setQueryData(["session"], as("skipped"), { updatedAt: Date.now() - 60_000 });
  api.on("GET /api/me", () =>
    json({
      ...alice.user,
      onboarding: "done",
      chiefOfStaff: { ref: refFor("alice-cos"), displayName: "Chief of Staff" },
    }),
  );
  await router.navigate({ to: "/onboarding" });
  await waitFor(() => expect(router.state.location.pathname).toBe("/inbox"));
});

test("signed out, /onboarding redirects to /sign-in", async () => {
  api.on("GET /api/auth/sign-up-state", () => json({ bootstrap: false, invite: "missing" }));
  const { router } = renderApp("/onboarding", null);
  await waitFor(() => expect(router.state.location.pathname).toBe("/sign-in"));
});

test("a done user opening /onboarding goes to next", async () => {
  const { router } = renderApp(`/onboarding?next=${encodeURIComponent("/tasks?x=1")}`, alice);
  await waitFor(() => expect(router.state.location.pathname).toBe("/tasks"));
  expect(router.state.location.search).toEqual({ x: 1 });
});

test("a done user opening /onboarding with no next goes to /inbox", async () => {
  const { router } = renderApp("/onboarding", alice);
  await waitFor(() => expect(router.state.location.pathname).toBe("/inbox"));
});

test.each([
  "https://evil.example",
  "//evil.example",
  "///evil.example",
  "/\\evil.example",
  "\\\\evil.example",
  "\\/evil.example",
  "/\t/evil.example",
  " //evil.example",
  "javascript:alert(1)",
  "JaVaScRiPt:alert(1)",
  "data:text/html,<script>alert(1)</script>",
  "%2F%2Fevil.example",
  "/%2F%2Fevil.example",
  "/%2Fevil.example",
  "/%5Cevil.example",
  "/%252F%252Fevil.example",
  "evil.example",
  "/onboarding",
  "/onboarding?step=2",
  "123",
  "/.//evil.example",
  "/..//evil.example",
  "/a/..//evil.example",
  "/%2e//evil.example",
  "/.\\/evil.example",
  "/x\\..\\..\\/evil.example",
  "/a/%2e%2e//evil",
  "/.%2f/evil",
  "/%2f%2fevil%",
  "/%5c%5cevil%",
  "/%6fnboarding%",
])("next=%s falls back to /inbox", async (next) => {
  const { router } = renderApp(`/onboarding?next=${encodeURIComponent(next)}`, alice);
  await waitFor(() => expect(router.state.location.pathname).toBe("/inbox"));
  expect(router.state.location.href).toBe("/inbox");
});

test.each([
  ["/tasks?x=1#h", "/tasks?x=1#h"],
  ["/a/../tasks", "/tasks"],
])("a safe next %s is followed as %s", async (next, landed) => {
  const { router } = renderApp(`/onboarding?next=${encodeURIComponent(next)}`, alice);
  await waitFor(() =>
    expect(router.state.location.pathname).toBe(new URL(landed, "http://x").pathname),
  );
  expect(router.state.location.href).toBe(landed);
});

test("extra object and array search keys don't make the cleanup redirect again and again", async () => {
  const extra = encodeURIComponent(JSON.stringify({ a: [1, 2], b: { c: 1 } }));
  const { router } = renderApp(
    `/onboarding?tags=${encodeURIComponent("[1,2]")}&obj=${extra}&next=%2Ftasks`,
    pending,
  );
  let navigations = 0;
  router.subscribe("onResolved", () => {
    navigations += 1;
  });
  expect(await heading(WHICH)).toBeInTheDocument();
  await new Promise((r) => setTimeout(r, 300));
  expect(navigations).toBeLessThanOrEqual(2);
  expect(router.state.location.search).toMatchObject({ next: "/tasks", tags: [1, 2] });
});

test("next=https://evil.example falls back to /inbox", async () => {
  // The pending user's step keeps no hostile `next` either: a later finish can't follow it.
  const { router } = renderApp("/onboarding?next=https://evil.example", pending);
  expect(await heading(WHICH)).toBeInTheDocument();
  expect(router.state.location.search).toEqual({});
});

test.each([
  ["/onboarding", WHICH, "Step 1 of 2"],
  ["/onboarding?step=2&credential=work", "Meet your Chief of Staff", "Step 2 of 2"],
])("focus is on the heading on arrival (%s)", async (path, name, step) => {
  renderApp(path, pending);
  const h = await heading(name);
  await waitFor(() => expect(h).toHaveFocus());
  expect(screen.getByText(step)).toBeInTheDocument();
  expect(document.title).toBe("Set up · Brownie");
});

test("moving from step 2 back to step 1 moves focus to the new heading", async () => {
  const { router } = renderApp("/onboarding?step=2&credential=work", pending);
  await waitFor(async () => expect(await heading("Meet your Chief of Staff")).toHaveFocus());
  await userEvent.setup().click(screen.getByRole("link", { name: "Back" }));
  const h = await heading(WHICH);
  await waitFor(() => expect(h).toHaveFocus());
  expect(router.state.location.search).toEqual({ credential: "work" });
});

test("Back from step 2 keeps the credential step 2 used when none was named", async () => {
  api.on("GET /api/credentials", () =>
    json({ credentials: [{ ...credential("old"), rejected: true }, credential("work")] }),
  );
  const { router } = renderApp("/onboarding?step=2&next=%2Ftasks", pending);
  await userEvent.setup().click(await screen.findByRole("link", { name: "Back" }));
  expect(await heading(WHICH)).toBeInTheDocument();
  expect(router.state.location.search).toEqual({ credential: "work", next: "/tasks" });
});

test.each([
  ["GET /api/credentials", "/onboarding", "Continue"],
  ["GET /api/claude-sign-in", "/onboarding", "Continue"],
  ["GET /api/codex-sign-in", "/onboarding", "Continue"],
  ["GET /api/credentials", "/onboarding?step=2&credential=work", "Start"],
  ["GET /api/onboarding?", "/onboarding?step=2&credential=work", "Start"],
])(
  "while queries load, Continue is disabled and no method rows show (%s on %s)",
  async (key, path, primary) => {
    api.on(key, never);
    renderApp(path, pending);
    expect(await screen.findByRole("button", { name: primary })).toBeDisabled();
    expect(screen.getByRole("status", { name: "Loading" })).toBeInTheDocument();
    for (const row of [/Sign in with Claude/, /Sign in with ChatGPT/, /API key/])
      expect(screen.queryByRole("button", { name: row })).not.toBeInTheDocument();
    // The heading and Sign out stay while the step loads.
    expect(screen.getByRole("heading", { level: 1 })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign out" })).toBeInTheDocument();
  },
);

test.each([
  ["GET /api/credentials", "/onboarding", "Connect your AI account"],
  ["GET /api/credentials", "/onboarding?step=2&credential=work", "Meet your Chief of Staff"],
  ["GET /api/onboarding?", "/onboarding?step=2&credential=work", "Meet your Chief of Staff"],
])(
  "a failed load shows 'Couldn't load this step.' and Retry (%s on %s)",
  async (key, path, name) => {
    let fail = true;
    const ok = key === "GET /api/credentials" ? { credentials: [credential("work")] } : preview;
    api.on(key, () =>
      fail ? json({ error: { code: "internal", message: "boom" } }, 500) : json(ok),
    );
    renderApp(path, pending);
    expect(await screen.findByText("Couldn't load this step.")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign out" })).toBeInTheDocument();
    fail = false;
    await userEvent.setup().click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(screen.queryByText("Couldn't load this step.")).not.toBeInTheDocument(),
    );
    expect(screen.queryByRole("status", { name: "Loading" })).not.toBeInTheDocument();
  },
);

test.each([
  ["no credential exists", [], "/onboarding?step=2", CONNECT],
  [
    "the named credential doesn't exist",
    [credential("work")],
    "/onboarding?step=2&credential=gone",
    WHICH,
  ],
  [
    "the only credential was rejected",
    [{ ...credential("work"), rejected: true }],
    "/onboarding?step=2",
    CONNECT,
  ],
])("step 2 when %s goes to step 1, keeping next", async (_, credentials, path, title) => {
  api.on("GET /api/credentials", () => json({ credentials }));
  const { router } = renderApp(`${path}&next=${encodeURIComponent("/tasks")}`, pending);
  expect(await heading(title)).toBeInTheDocument();
  expect(router.state.location.search).toEqual({ next: "/tasks" });
  expect(api.calls.some((c) => c.url.startsWith("/api/onboarding"))).toBe(false);
});

test("step 2 without a credential previews the first usable one", async () => {
  api.on("GET /api/credentials", () =>
    json({ credentials: [{ ...credential("old"), rejected: true }, credential("work")] }),
  );
  renderApp("/onboarding?step=2", pending);
  expect(await heading("Meet your Chief of Staff")).toBeInTheDocument();
  await waitFor(() =>
    expect(api.calls.map((c) => c.url)).toContain("/api/onboarding?credential=work"),
  );
});

test("step 2 without a credential never previews a Google sign-in (M3 own-only), even the first usable one", async () => {
  api.on("GET /api/credentials", () =>
    json({
      credentials: [
        { ...credential("gem"), harness: "antigravity", kind: "google" },
        credential("work"),
      ],
    }),
  );
  renderApp("/onboarding?step=2", pending);
  expect(await heading("Meet your Chief of Staff")).toBeInTheDocument();
  await waitFor(() =>
    expect(api.calls.map((c) => c.url)).toContain("/api/onboarding?credential=work"),
  );
  expect(api.calls.map((c) => c.url)).not.toContain("/api/onboarding?credential=gem");
});

test("step 2 with only a Google sign-in and none named goes back to step 1", async () => {
  api.on("GET /api/credentials", () =>
    json({ credentials: [{ ...credential("gem"), harness: "antigravity", kind: "google" }] }),
  );
  renderApp("/onboarding?step=2", pending);
  expect(await heading(CONNECT)).toBeInTheDocument();
});

test.each([
  ["/onboarding", WHICH],
  ["/onboarding?step=2&credential=work", "Meet your Chief of Staff"],
])(
  "on %s the Wordmark and Sign out share one line at the top of the step column",
  async (url, title) => {
    renderApp(url, pending);
    const h1 = await heading(title);
    const signOut = screen.getByRole("button", { name: "Sign out" });
    const header = signOut.closest("header") as HTMLElement;
    // One line: the Wordmark (an svg) and Sign out, nothing else.
    expect(header.querySelector("svg")).not.toBeNull();
    expect(header.children).toHaveLength(2);
    // In the column itself, before the step line, as the auth pages' Wordmark is.
    const column = h1.parentElement as HTMLElement;
    expect(column.firstElementChild).toBe(header);
    expect(column).toHaveClass("max-w-[28rem]");
  },
);

test("Sign out ends the session and goes to /sign-in", async () => {
  api.on("GET /api/auth/sign-up-state", () => json({ bootstrap: false, invite: "missing" }));
  const { router } = renderApp("/onboarding", pending);
  await heading(WHICH);
  api.on("GET /api/me", () => json({ error: { code: "unauthorized", message: "no" } }, 401));
  await userEvent.setup().click(screen.getByRole("button", { name: "Sign out" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/sign-in"));
  expect(auth.signOut).toHaveBeenCalledOnce();
});

test("Sign out forgets step 2's preview, so the next person can't see this one's face or handle", async () => {
  api.on("GET /api/auth/sign-up-state", () => json({ bootstrap: false, invite: "missing" }));
  const { router, queryClient } = renderApp(STEP_TWO, pending);
  expect(await heading("Meet your Chief of Staff")).toBeInTheDocument();
  await waitFor(() =>
    expect(queryClient.getQueryCache().findAll({ queryKey: ["onboarding"] })).not.toHaveLength(0),
  );
  api.on("GET /api/me", () => json({ error: { code: "unauthorized", message: "no" } }, 401));
  await userEvent.setup().click(screen.getByRole("button", { name: "Sign out" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/sign-in"));
  expect(queryClient.getQueryCache().findAll({ queryKey: ["onboarding"] })).toHaveLength(0);
});

// Step 1's body (spec §7.4). Synthetic values only: no real sign-in URL or code.
const SYN_URL = "https://claude.com/cai/oauth/authorize?state=SYNTHETIC";
const liveClaude = (o: Partial<AttemptView> = {}): AttemptView => ({
  attemptId: "a1",
  state: "awaiting_code",
  url: SYN_URL,
  codeDeadline: new Date(Date.now() + 9 * 60_000).toISOString(),
  purpose: "create",
  ...o,
});
const methodRow = (name: RegExp) => screen.findByRole("button", { name });
const CLAUDE = /Sign in with Claude/;
const CHATGPT = /Sign in with ChatGPT/;
const KEY = "Use an API key or token";

test.each([
  ["no credential", []],
  ["a team credential", [credential("work")]],
])(
  "with a live Claude attempt, step 1 opens on 'Waiting for you to finish signing in' (%s)",
  async (_, credentials) => {
    api.on("GET /api/credentials", () => json({ credentials }));
    api.on("GET /api/claude-sign-in", () => json({ available: true, attempt: liveClaude() }));
    renderApp("/onboarding", pending);
    expect(await screen.findByText("Waiting for you to finish signing in")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open sign-in page" })).toHaveAttribute(
      "href",
      SYN_URL,
    );
    expect(screen.queryByRole("button", { name: CLAUDE })).not.toBeInTheDocument();
  },
);

test("with a live ChatGPT attempt, step 1 opens on waiting with its code", async () => {
  const attempt: CodexAttemptView = {
    attemptId: "c1",
    state: "awaiting_approval",
    verificationUrl: "https://auth.openai.com/codex/device",
    userCode: "ABCD-EFGH",
    purpose: "create",
  };
  api.on("GET /api/credentials", () => json({ credentials: [] }));
  api.on("GET /api/codex-sign-in", () => json({ available: true, attempt }));
  api.on("POST /api/codex-sign-in/wait", never);
  renderApp("/onboarding", pending);
  expect(await screen.findByText("Waiting for you to finish signing in")).toBeInTheDocument();
  expect(screen.getByText("A B C D - E F G H")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: CHATGPT })).not.toBeInTheDocument();
});

test("pressing Sign in with Claude disables the other rows", async () => {
  api.on("GET /api/credentials", () => json({ credentials: [] }));
  api.on("GET /api/codex-sign-in", () => json({ available: true, attempt: null }));
  api.on("POST /api/claude-sign-in", never);
  renderApp("/onboarding", pending);
  await userEvent.setup().click(await methodRow(CLAUDE));
  const pressed = screen.getByRole("button", { name: CLAUDE });
  expect(within(pressed).getByText("Starting…")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: CHATGPT })).toBeDisabled();
  expect(screen.getByRole("button", { name: KEY })).toBeDisabled();
  // A second press starts nothing more.
  await userEvent.setup().click(pressed);
  expect(
    api.calls.filter((c) => c.method === "POST" && c.url === "/api/claude-sign-in"),
  ).toHaveLength(1);
});

test("a Claude sign-in that can't reach the server says so above the rows, which stay", async () => {
  api.on("GET /api/credentials", () => json({ credentials: [] }));
  api.on("POST /api/claude-sign-in", () => {
    throw new TypeError("Failed to fetch");
  });
  renderApp("/onboarding", pending);
  await userEvent.setup().click(await methodRow(CLAUDE));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Couldn't reach the server. Try again.",
  );
  expect(screen.getByRole("button", { name: CLAUDE })).toBeEnabled();
});

test("Connected shows 'Connected as …' and Continue takes focus, with no auto-advance", async () => {
  let credentials: CredentialSummary[] = [];
  api.on("GET /api/credentials", () => json({ credentials }));
  api.on("POST /api/claude-sign-in", () => json({ attempt: liveClaude() }));
  api.on("POST /api/claude-sign-in/code", () => {
    credentials = [{ ...credential("alice-claude"), createdBy: "u1" }];
    return json({ credential: credentials[0] });
  });
  const { router } = renderApp("/onboarding?next=%2Ftasks", pending);
  const user = userEvent.setup();
  await user.click(await methodRow(CLAUDE));
  expect(await screen.findByText("Waiting for you to finish signing in")).toBeInTheDocument();
  await user.type(screen.getByRole("textbox", { name: "Code" }), "SYNTHETIC-code");
  await user.click(screen.getByRole("button", { name: "Connect" }));
  expect(await screen.findByText("Connected as alice-claude")).toBeInTheDocument();
  // The credential is named for the person, since the row asks for no name.
  expect(api.calls.find((c) => c.url === "/api/claude-sign-in/code")?.body).toMatchObject({
    name: "alice-claude",
  });
  const cont = screen.getByRole("button", { name: "Continue" });
  await waitFor(() => expect(cont).toHaveFocus());
  await new Promise((r) => setTimeout(r, 200));
  expect(router.state.location.search).toEqual({ next: "/tasks" });
  // The first account is connected, not chosen among others: the heading doesn't change under the person.
  expect(screen.getByRole("heading", { level: 1, name: CONNECT })).toBeInTheDocument();
  await user.click(cont);
  await waitFor(() =>
    expect(router.state.location.search).toEqual({
      step: 2,
      credential: "alice-claude",
      next: "/tasks",
    }),
  );
});

test("Continue after connecting an API key opens step 2 on that credential, not step 1 again", async () => {
  // The list the step opened with is stale once the key is saved, and the server's new list never arrives: step 2
  // has only what connecting told the page.
  let saved = false;
  api.on("GET /api/credentials", () =>
    saved ? new Promise<Response>(() => {}) : json({ credentials: [] }),
  );
  api.on("GET /api/claude-sign-in", () => json({ available: false, attempt: null }));
  api.on("POST /api/credentials", () => {
    saved = true;
    return json({ credential: { ...credential("alice-key"), createdBy: "u1" } }, 201);
  });
  const { router } = renderApp("/onboarding", pending);
  const user = userEvent.setup();
  await heading(CONNECT);
  await user.type(await screen.findByLabelText("Token"), "sk-ant-oat01-SYNTHETIC");
  await user.click(screen.getByRole("button", { name: "Connect" }));
  await user.click(await screen.findByRole("button", { name: "Continue" }));
  expect(await heading("Meet your Chief of Staff")).toBeInTheDocument();
  await ready();
  expect(api.calls.map((c) => c.url)).toContain("/api/onboarding?credential=alice-key");
  await new Promise((r) => setTimeout(r, 150));
  expect(router.state.location.search).toEqual({ step: 2, credential: "alice-key" });
  expect(screen.queryByRole("heading", { level: 1, name: CONNECT })).not.toBeInTheDocument();
});

test("step 2 doesn't send the person back to step 1 while a stale credentials list refetches", async () => {
  const { router } = renderApp("/onboarding", pending);
  await heading(WHICH);
  // The cache holds only "work"; the refetch step 2 starts has the new credential and is still in flight.
  let answer: (r: Response) => void = () => {};
  api.on("GET /api/credentials", () => new Promise<Response>((r) => (answer = r)));
  await router.navigate({ to: "/onboarding", search: { step: 2, credential: "fresh" } });
  await new Promise((r) => setTimeout(r, 100));
  expect(router.state.location.search).toEqual({ step: 2, credential: "fresh" });
  expect(screen.queryByRole("heading", { level: 1, name: WHICH })).not.toBeInTheDocument();
  answer(json({ credentials: [credential("work"), credential("fresh")] }));
  expect(await heading("Meet your Chief of Staff")).toBeInTheDocument();
  await ready();
  expect(api.calls.map((c) => c.url)).toContain("/api/onboarding?credential=fresh");
  expect(router.state.location.search).toEqual({ step: 2, credential: "fresh" });
});

test("Cancel returns to the rows", async () => {
  api.on("GET /api/credentials", () => json({ credentials: [] }));
  api.on("GET /api/claude-sign-in", () => json({ available: true, attempt: liveClaude() }));
  api.on("DELETE /api/claude-sign-in/a1", () => new Response(null, { status: 204 }));
  renderApp("/onboarding", pending);
  await userEvent.setup().click(await screen.findByRole("button", { name: "Cancel" }));
  expect(await methodRow(CLAUDE)).toBeEnabled();
  expect(screen.queryByText("Waiting for you to finish signing in")).not.toBeInTheDocument();
  expect(api.calls.some((c) => c.method === "DELETE" && c.url === "/api/claude-sign-in/a1")).toBe(
    true,
  );
});

// Focus never drops to <body> when the block holding it is replaced (DESIGN.md: focus follows the change).
const liveChatgpt = (o: Partial<CodexAttemptView> = {}): CodexAttemptView => ({
  attemptId: "c1",
  state: "awaiting_approval",
  verificationUrl: "https://auth.openai.com/codex/device",
  userCode: "ABCD-EFGH",
  purpose: "create",
  ...o,
});
/** No credential yet, both sign-ins offered: the rows are the step's body. */
function bothRows() {
  api.on("GET /api/credentials", () => json({ credentials: [] }));
  api.on("GET /api/codex-sign-in", () => json({ available: true, attempt: null }));
}
const failClaudeCode: Handler = () =>
  json({ error: { code: "sign_in_failed", message: "That sign-in didn't work." } }, 422);

test.each([
  [
    "Claude Cancel",
    async (user: ReturnType<typeof userEvent.setup>) => {
      api.on("GET /api/claude-sign-in", () => json({ available: true, attempt: liveClaude() }));
      api.on("DELETE /api/claude-sign-in/a1", () => new Response(null, { status: 204 }));
      await user.click(await screen.findByRole("button", { name: "Cancel" }));
    },
  ],
  [
    "a failed Claude code",
    async (user: ReturnType<typeof userEvent.setup>) => {
      api.on("GET /api/claude-sign-in", () => json({ available: true, attempt: liveClaude() }));
      api.on("POST /api/claude-sign-in/code", failClaudeCode);
      await user.type(await screen.findByRole("textbox", { name: "Code" }), "SYNTHETIC-code");
      await user.click(screen.getByRole("button", { name: "Connect" }));
      expect(await screen.findByText("That sign-in didn't work.")).toBeInTheDocument();
    },
  ],
  [
    "ChatGPT Cancel",
    async (user: ReturnType<typeof userEvent.setup>) => {
      api.on("POST /api/codex-sign-in", () => json({ attempt: liveChatgpt() }));
      api.on("POST /api/codex-sign-in/wait", never);
      api.on("DELETE /api/codex-sign-in/c1", () => new Response(null, { status: 204 }));
      await user.click(await methodRow(CHATGPT));
      await user.click(await screen.findByRole("button", { name: "Cancel" }));
    },
  ],
  [
    "a failed ChatGPT sign-in",
    async (user: ReturnType<typeof userEvent.setup>) => {
      api.on("POST /api/codex-sign-in", () => json({ attempt: liveChatgpt() }));
      let answered = false;
      api.on("POST /api/codex-sign-in/wait", () => {
        if (answered) return new Promise<Response>(() => {});
        answered = true;
        return json({ attempt: { attemptId: "c1", state: "failed", purpose: "create" } });
      });
      await user.click(await methodRow(CHATGPT));
      expect(await screen.findByText(/didn't produce a usable login/)).toBeInTheDocument();
    },
  ],
])("after %s the rows return and the first one has focus", async (_, act) => {
  bothRows();
  renderApp("/onboarding", pending);
  const user = userEvent.setup();
  await act(user);
  const first = await methodRow(CLAUDE);
  await waitFor(() => expect(document.activeElement).toBe(first));
});

test("after a failed Claude code, no stale focus request fires when the next sign-in opens", async () => {
  bothRows();
  api.on("GET /api/claude-sign-in", () => json({ available: true, attempt: liveClaude() }));
  api.on("POST /api/claude-sign-in/code", failClaudeCode);
  renderApp("/onboarding", pending);
  const user = userEvent.setup();
  await user.type(await screen.findByRole("textbox", { name: "Code" }), "SYNTHETIC-code");
  await user.click(screen.getByRole("button", { name: "Connect" }));
  const row = await methodRow(CLAUDE);
  await waitFor(() => expect(document.activeElement).toBe(row));
  let answer!: (r: Response) => void;
  api.on("POST /api/claude-sign-in", () => new Promise<Response>((r) => (answer = r)));
  await user.click(row);
  // The person moves on while the start is in flight: the new Waiting must leave their focus alone.
  const signOut = screen.getByRole("button", { name: "Sign out" });
  signOut.focus();
  answer(json({ attempt: liveClaude({ attemptId: "a2" }) }));
  await screen.findByRole("link", { name: "Open sign-in page" });
  await new Promise((r) => setTimeout(r, 100));
  expect(document.activeElement).toBe(signOut);
});

test("a ChatGPT sign-in runs through to Connected, never showing the radios on the way", async () => {
  let credentials: CredentialSummary[] = [];
  api.on("GET /api/credentials", () => json({ credentials }));
  api.on("GET /api/codex-sign-in", () => json({ available: true, attempt: null }));
  api.on("POST /api/codex-sign-in", () => json({ attempt: liveChatgpt() }));
  let approve!: () => void;
  api.on(
    "POST /api/codex-sign-in/wait",
    () =>
      new Promise<Response>((r) => {
        approve = () => {
          credentials = [
            { ...credential("alice-chatgpt"), harness: "codex", kind: "chatgpt", createdBy: "u1" },
          ];
          r(
            json({
              attempt: {
                attemptId: "c1",
                state: "settled",
                purpose: "create",
                name: "alice-chatgpt",
                outcome: "added",
              },
            }),
          );
        };
      }),
  );
  const { router } = renderApp("/onboarding", pending);
  await userEvent.setup().click(await methodRow(CHATGPT));
  await screen.findByText("Waiting for you to finish signing in");
  expect(
    api.calls.find((c) => c.url === "/api/codex-sign-in" && c.method === "POST")?.body,
  ).toEqual({ name: "alice-chatgpt" });
  // Anything the invalidated list draws between the settle and Connected is caught here.
  let radios = false;
  const seen = new MutationObserver(() => {
    radios ||= document.querySelector('[role="radio"]') !== null;
  });
  seen.observe(document.body, { childList: true, subtree: true });
  approve();
  expect(await screen.findByText("Connected as alice-chatgpt")).toBeInTheDocument();
  await new Promise((r) => setTimeout(r, 100));
  seen.disconnect();
  expect(radios).toBe(false);
  await userEvent.setup().click(screen.getByRole("button", { name: "Continue" }));
  await waitFor(() =>
    expect(router.state.location.search).toEqual({ step: 2, credential: "alice-chatgpt" }),
  );
});

test("ChatGPT Starting → Waiting moves focus from the pressed row to the ChatGPT link", async () => {
  bothRows();
  api.on("POST /api/codex-sign-in", () => json({ attempt: liveChatgpt() }));
  api.on("POST /api/codex-sign-in/wait", never);
  renderApp("/onboarding", pending);
  await userEvent.setup().click(await methodRow(CHATGPT));
  const link = await screen.findByRole("link", { name: "https://auth.openai.com/codex/device" });
  await waitFor(() => expect(document.activeElement).toBe(link));
});

test("with a live ChatGPT attempt on arrival, the heading keeps focus", async () => {
  api.on("GET /api/credentials", () => json({ credentials: [] }));
  api.on("GET /api/codex-sign-in", () => json({ available: true, attempt: liveChatgpt() }));
  api.on("POST /api/codex-sign-in/wait", never);
  renderApp("/onboarding", pending);
  const h = await heading("Connect your AI account");
  await screen.findByText("Waiting for you to finish signing in");
  await waitFor(() => expect(h).toHaveFocus());
});

test("with the API-key form open, Connect is the only primary", async () => {
  api.on("GET /api/credentials", () => json({ credentials: [] }));
  renderApp("/onboarding", pending);
  await userEvent.setup().click(await screen.findByRole("button", { name: KEY }));
  expect(await screen.findByRole("button", { name: "Connect" })).toBeInTheDocument();
  const primaries = screen
    .getAllByRole("button")
    .filter((b) => b.getAttribute("data-variant") === "default");
  expect(primaries.map((b) => b.textContent)).toEqual(["Connect"]);
  expect(screen.queryByRole("button", { name: "Continue" })).not.toBeInTheDocument();
});

test("with one team credential, its radio is preselected and Continue goes to step 2 with it", async () => {
  const { router } = renderApp("/onboarding?next=%2Ftasks", pending);
  const sharedRadio = await screen.findByRole("radio", {
    name: "Use the team's Claude account",
  });
  expect(sharedRadio).toBeChecked();
  expect(screen.getByRole("radio", { name: "Add my own" })).not.toBeChecked();
  // The methods stay hidden until "Add my own".
  expect(screen.queryByRole("button", { name: CLAUDE })).not.toBeInTheDocument();
  await userEvent.setup().click(screen.getByRole("button", { name: "Continue" }));
  await waitFor(() =>
    expect(router.state.location.search).toEqual({ step: 2, credential: "work", next: "/tasks" }),
  );
});

test.each([
  ["Claude", [credential("work")], "Use the team's Claude account"],
  [
    "ChatGPT",
    [{ ...credential("work"), harness: "codex" as const, kind: "api_key" as const }],
    "Use the team's Codex account",
  ],
  [
    "Gemini API key",
    [{ ...credential("work"), harness: "antigravity" as const, kind: "api_key" as const }],
    "Use the team's Gemini API key",
  ],
  [
    "mixed",
    [credential("a"), { ...credential("b"), harness: "codex" as const, kind: "api_key" as const }],
    "Use a team account",
  ],
])(
  "with %s team credentials, step 1 asks which account, the team option checked",
  async (_, credentials, option) => {
    api.on("GET /api/credentials", () => json({ credentials }));
    renderApp("/onboarding", pending);
    expect(await heading(WHICH)).toBeInTheDocument();
    expect(await screen.findByRole("radio", { name: option })).toBeChecked();
  },
);

test("with no credential, step 1 is headed Connect your AI account and shows the rows", async () => {
  api.on("GET /api/credentials", () => json({ credentials: [] }));
  renderApp("/onboarding", pending);
  expect(await heading(CONNECT)).toBeInTheDocument();
  expect(await methodRow(CLAUDE)).toBeInTheDocument();
  expect(screen.queryByRole("radio")).not.toBeInTheDocument();
});

test("Add my own reveals the methods and drops Continue until something is connected", async () => {
  renderApp("/onboarding", pending);
  await userEvent.setup().click(await screen.findByRole("radio", { name: "Add my own" }));
  expect(await methodRow(CLAUDE)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Continue" })).not.toBeInTheDocument();
});

/** Continue once the radios show (the loading skeleton has a disabled Continue of its own). */
async function continueFromRadios() {
  await screen.findByRole("radio", { name: /Use the team's/ });
  await userEvent.setup().click(screen.getByRole("button", { name: "Continue" }));
}
const at = (iso: string) => `2026-11-${iso}T00:00:00.000Z`;
test.each([
  ["the address names one", "?credential=b", "b"],
  ["none named, the newest the viewer added", "", "c"],
])("with several credentials, the preselected one is %s", async (_, query, chosen) => {
  api.on("GET /api/credentials", () =>
    json({
      credentials: [
        { ...credential("a"), createdBy: "u2", createdAt: at("09") },
        { ...credential("b"), createdBy: "u1", createdAt: at("01") },
        { ...credential("c"), createdBy: "u1", createdAt: at("05") },
      ],
    }),
  );
  const { router } = renderApp(`/onboarding${query}`, pending);
  await continueFromRadios();
  await waitFor(() =>
    expect(router.state.location.search).toMatchObject({ step: 2, credential: chosen }),
  );
});

test("with several credentials and none the viewer added, the first is preselected", async () => {
  api.on("GET /api/credentials", () =>
    json({ credentials: [credential("a"), { ...credential("b"), createdBy: "u2" }] }),
  );
  const { router } = renderApp("/onboarding", pending);
  await continueFromRadios();
  await waitFor(() => expect(router.state.location.search).toMatchObject({ credential: "a" }));
});

const bob = {
  id: "u2",
  ref: refFor("bob"),
  kind: "human",
  handle: "bob",
  name: "Bob Stone",
  state: "live",
  avatar: null,
};
test.each([
  [null, null],
  ["u2", "Added by Bob Stone"],
  ["u1", "Added by you"],
])("a credential with createdBy %s shows %s", async (createdBy, line) => {
  api.on("GET /api/credentials", () =>
    json({ credentials: [{ ...credential("work"), createdBy }] }),
  );
  api.on("GET /api/principals", () => json({ principals: [bob] }));
  renderApp("/onboarding", pending);
  expect(await screen.findByRole("radio", { name: /Use the team's/ })).toBeInTheDocument();
  if (line) {
    expect(await screen.findByText(line)).toBeInTheDocument();
    // The line describes the radio it belongs to, so it is heard with it.
    expect(screen.getByRole("radio", { name: /Use the team's/ })).toHaveAccessibleDescription(line);
  } else {
    await new Promise((r) => setTimeout(r, 100));
    expect(screen.queryByText(/Added by/)).not.toBeInTheDocument();
    // No line, so nothing to point at: no dangling reference.
    expect(screen.getByRole("radio", { name: /Use the team's/ })).not.toHaveAttribute(
      "aria-describedby",
    );
  }
  // Never an email.
  expect(document.body.textContent).not.toContain("@example.com");
});

const STEP_ONE_HELP_LINE =
  "Your Chief of Staff and the agents you build run on this account. Everyone on this team can use it.";
test.each([
  ["no credential: the help line shows", [], CONNECT, true],
  ["a team credential: no help line", [credential("work")], WHICH, false],
])("step 1 with %s", async (_, credentials, title, shown) => {
  api.on("GET /api/credentials", () => json({ credentials }));
  renderApp("/onboarding", pending);
  expect(await heading(title)).toBeInTheDocument();
  await screen.findByRole("button", { name: shown ? CLAUDE : "Continue" });
  if (shown) expect(screen.getByText(STEP_ONE_HELP_LINE)).toBeInTheDocument();
  else expect(screen.queryByText(STEP_ONE_HELP_LINE)).not.toBeInTheDocument();
});

test("while a Google row is shown, step 1's help scopes who can use the account", async () => {
  api.on("GET /api/credentials", () => json({ credentials: [] }));
  api.on("GET /api/agy-sign-in", () => json({ available: true, attempt: { state: "idle" } }));
  renderApp("/onboarding", pending);
  expect(await heading(CONNECT)).toBeInTheDocument();
  expect(await methodRow(/Sign in with Google/)).toBeInTheDocument();
  expect(
    screen.getByText(
      "Your Chief of Staff and the agents you build run on this account. Everyone on this team can use it, except a Google account, which is only for your agents.",
    ),
  ).toBeInTheDocument();
  expect(screen.queryByText(STEP_ONE_HELP_LINE)).not.toBeInTheDocument();
});

const googleCred = (name: string, createdBy: string | null) => ({
  ...credential(name),
  harness: "antigravity" as const,
  kind: "google" as const,
  createdBy,
});

test.each([
  ["someone else's", "u2"],
  ["the viewer's own", "u1"],
])(
  "a Google sign-in (%s) is never offered as the team's account (M3 own-only): step 1 shows the rows",
  async (_, createdBy) => {
    api.on("GET /api/credentials", () => json({ credentials: [googleCred("gem", createdBy)] }));
    renderApp("/onboarding", pending);
    expect(await heading(CONNECT)).toBeInTheDocument();
    expect(await methodRow(CLAUDE)).toBeInTheDocument();
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
  },
);

// Spec §16 M3: step 2 runs on a named Google sign-in only when it is the viewer's own (just connected in step 1).
test("step 2 naming the viewer's own Google sign-in previews it", async () => {
  api.on("GET /api/credentials", () => json({ credentials: [googleCred("gem", "u1")] }));
  renderApp("/onboarding?step=2&credential=gem", pending);
  expect(await heading("Meet your Chief of Staff")).toBeInTheDocument();
  await waitFor(() =>
    expect(api.calls.map((c) => c.url)).toContain("/api/onboarding?credential=gem"),
  );
});

test("step 2 naming another person's Google sign-in goes back to step 1", async () => {
  api.on("GET /api/credentials", () => json({ credentials: [googleCred("gem", "u2")] }));
  renderApp("/onboarding?step=2&credential=gem", pending);
  expect(await heading(CONNECT)).toBeInTheDocument();
  expect(api.calls.map((c) => c.url)).not.toContain("/api/onboarding?credential=gem");
});

test("beside a team key, a Google sign-in is left out of the team's accounts (M3 own-only)", async () => {
  api.on("GET /api/credentials", () =>
    json({
      credentials: [
        googleCred("gem", "u2"),
        { ...credential("gem-key"), harness: "antigravity" as const, kind: "api_key" as const },
      ],
    }),
  );
  const { router } = renderApp("/onboarding", pending);
  expect(await heading(WHICH)).toBeInTheDocument();
  expect(await screen.findByRole("radio", { name: "Use the team's Gemini API key" })).toBeChecked();
  // One team account left: no list to pick from, so the Google sign-in can't be chosen.
  expect(screen.queryByRole("combobox", { name: "Team account" })).not.toBeInTheDocument();
  await userEvent.setup().click(screen.getByRole("button", { name: "Continue" }));
  await waitFor(() =>
    expect(router.state.location.search).toMatchObject({ step: 2, credential: "gem-key" }),
  );
});

test("while a Google row can be added, Add my own isn't described as shared with everyone (M3 own-only)", async () => {
  api.on("GET /api/agy-sign-in", () => json({ available: true, attempt: { state: "idle" } }));
  renderApp("/onboarding", pending);
  expect(await screen.findByRole("radio", { name: "Add my own" })).toHaveAccessibleDescription(
    "Everyone on this team can use it, except a Google account, which is only for your agents.",
  );
  expect(screen.queryByText("Shared with everyone on this team")).not.toBeInTheDocument();
});

test("'Shared with everyone on this team' describes Add my own", async () => {
  renderApp("/onboarding", pending);
  expect(await screen.findByRole("radio", { name: "Add my own" })).toHaveAccessibleDescription(
    "Shared with everyone on this team",
  );
});

test("when neither sign-in can run here, the API-key form is open from the start, focus staying on the heading", async () => {
  api.on("GET /api/credentials", () => json({ credentials: [] }));
  api.on("GET /api/claude-sign-in", () => json({ available: false, attempt: null }));
  renderApp("/onboarding", pending);
  const h = await heading(CONNECT);
  expect(await screen.findByRole("button", { name: "Connect" })).toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("alice-key");
  expect(screen.queryByRole("button", { name: CLAUDE })).not.toBeInTheDocument();
  await new Promise((r) => setTimeout(r, 100));
  expect(h).toHaveFocus();
});

test("ChatGPT's Waiting announces one status, the waiting line", async () => {
  bothRows();
  api.on("POST /api/codex-sign-in", () => json({ attempt: liveChatgpt() }));
  api.on("POST /api/codex-sign-in/wait", never);
  renderApp("/onboarding", pending);
  await userEvent.setup().click(await methodRow(CHATGPT));
  await screen.findByText("ABCD-EFGH".split("").join(" "));
  const statuses = screen.getAllByRole("status");
  expect(statuses.map((s) => s.textContent)).toEqual(["Waiting for you to finish signing in"]);
});

const taken = (base: string, upTo: number) => [
  base,
  ...Array.from({ length: upTo - 1 }, (_, i) => `${base}-${i + 2}`),
];
test.each([
  ["a long handle, its base and -2 to -99 taken", "a".repeat(40), "claude", 99],
  ["a long handle, -2 to -999 taken", "b".repeat(40), "chatgpt", 999],
  ["a long handle, -2 to -1000 taken", "c".repeat(40), "key", 1000],
])("suggestName stays a valid, free name: %s", (_, handle, word, upTo) => {
  const existing = taken(suggestName(handle, word, []), upTo);
  const name = suggestName(handle, word, existing);
  expect(nameSchema.safeParse(name).success).toBe(true);
  expect(existing).not.toContain(name);
});

// Step 2: Meet your Chief of Staff (spec §7.5).
const STEP_TWO = "/onboarding?step=2&credential=work";
const chiefRef = preview.chief.ref;
const withOptions = (o: Partial<Onboarding["options"]>): Onboarding => ({
  ...preview,
  options: { ...preview.options, ...o },
});
/** The session `GET /api/me` answers once the Chief of Staff exists (or the user skipped). */
const after = (o: Partial<Session["user"]>) => () => json({ ...alice.user, ...o });
const created = after({
  onboarding: "done",
  chiefOfStaff: { ref: chiefRef, displayName: "Chief of Staff" },
});
const creates = () => api.calls.filter((c) => c.method === "POST" && c.url === CREATE);
const CREATE = "/api/me/chief-of-staff";
/** Step 2 once its preview has loaded (the skeleton's Start is disabled-shaped, not this one). */
const ready = async () => {
  await screen.findByRole("textbox", { name: "Name" });
  return screen.getByRole("button", { name: "Start" });
};
const NO_ENGINE = "This machine has no Docker Engine.";
/** The Chief of Staff's runner when it would be Host: ready, not sandboxed. */
const onHost = { runner: hostRunner };

test("committing a name refetches the handle and shows the server's suffix", async () => {
  api.on("GET /api/onboarding?", (_, url) =>
    json({
      ...preview,
      handle:
        new URL(url, "http://x").searchParams.get("name") === "Ops"
          ? "alice-ops-2"
          : preview.handle,
    }),
  );
  renderApp(STEP_TWO, pending);
  await ready();
  const name = screen.getByRole("textbox", { name: "Name" });
  expect(name).toHaveAccessibleDescription("@alice-chief-of-staff");
  const user = userEvent.setup();
  await user.clear(name);
  await user.type(name, "Ops");
  // Never per keystroke.
  expect(api.calls.some((c) => c.url.includes("name="))).toBe(false);
  await user.keyboard("{Enter}");
  await waitFor(() => expect(name).toHaveAccessibleDescription("@alice-ops-2"));
  expect(api.calls.map((c) => c.url)).toContain("/api/onboarding?credential=work&name=Ops");
});

test.each([
  ["while the new handle loads", never],
  ["when it can't be loaded", () => json({ error: { code: "internal", message: "boom" } }, 500)],
] as const)("the old handle doesn't describe a new name %s", async (_, answer) => {
  api.on("GET /api/onboarding?", (req, url) =>
    new URL(url, "http://x").searchParams.get("name") === "Ops" ? answer(req, url) : json(preview),
  );
  renderApp(STEP_TWO, pending);
  await ready();
  const name = screen.getByRole("textbox", { name: "Name" });
  const user = userEvent.setup();
  await user.clear(name);
  await user.type(name, "Ops{Enter}");
  await waitFor(() =>
    expect(api.calls.map((c) => c.url)).toContain("/api/onboarding?credential=work&name=Ops"),
  );
  await waitFor(() => expect(name).not.toHaveAccessibleDescription(/alice-chief-of-staff/));
});

test.each([
  ["Esc", "Ops{Escape}"],
  ["an empty name", "{Enter}"],
])("%s puts the default name back", async (_, keys) => {
  renderApp(STEP_TWO, pending);
  await ready();
  const name = screen.getByRole("textbox", { name: "Name" });
  const user = userEvent.setup();
  await user.clear(name);
  await user.type(name, keys);
  expect(name).toHaveValue("Chief of Staff");
  expect(api.calls.some((c) => c.url.includes("name="))).toBe(false);
});

test.each([
  ["Enter", "Ops{Enter}", "Ops", true],
  ["Esc", "Ops{Escape}", "Chief of Staff", false],
])("%s ends the edit on Rename, with the name it settled on", async (_, keys, value, looked) => {
  renderApp(STEP_TWO, pending);
  await ready();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Rename" }));
  const name = screen.getByRole("textbox", { name: "Name" });
  expect(name).toHaveFocus();
  await user.keyboard(keys);
  expect(screen.getByRole("button", { name: "Rename" })).toHaveFocus();
  expect(name).toHaveValue(value);
  // Only a committed name looks its handle up.
  await waitFor(() => expect(api.calls.some((c) => c.url.includes("name=Ops"))).toBe(looked));
});

test("a name over 80 characters shows the length rule and isn't committed", async () => {
  renderApp(STEP_TWO, pending);
  await ready();
  const name = screen.getByRole("textbox", { name: "Name" });
  const user = userEvent.setup();
  await user.clear(name);
  await user.type(name, `${"x".repeat(81)}{Enter}`);
  expect(await screen.findByText("Use 80 characters or fewer.")).toBeInTheDocument();
  expect(name).toHaveAccessibleDescription(expect.stringContaining("Use 80 characters or fewer."));
  expect(api.calls.some((c) => c.url.includes("name="))).toBe(false);
});

test.each([
  ["no model and one harness", false, { models: [] }, undefined],
  // One model is still a choice: the harness's default or that model, as in the New agent form.
  ["one model", true, {}, undefined],
  ["two models", true, { models: [{ id: "opus" }, { id: "sonnet" }] }, undefined],
  ["two harnesses", true, { harnesses: ["claude", "codex"] as const }, undefined],
  [
    "a default model with two efforts and its default effort",
    true,
    {
      models: [{ id: "gpt", default: true, efforts: ["low", "high"], defaultEffort: "high" }],
      efforts: ["low", "high"],
    },
    "Default (high)",
  ],
  // Claude's models carry no efforts: they are the harness's (the preview's `efforts`).
  [
    "Claude: Effort drawn",
    true,
    { models: [{ id: "opus" }], efforts: [...HARNESSES.claude.efforts] },
    "Model default",
  ],
])("with %s, the Options disclosure is drawn: %s", async (_, drawn, o, effort) => {
  api.on("GET /api/onboarding?", () => json(withOptions(o as Partial<Onboarding["options"]>)));
  renderApp(STEP_TWO, pending);
  await ready();
  expect(screen.queryByRole("button", { name: "Options" }) !== null).toBe(drawn);
  if (effort === undefined) return;
  await userEvent.setup().click(screen.getByRole("button", { name: "Options" }));
  // Never a blank trigger: the New agent form's unset row, naming the default model's effort when it has one.
  expect(await screen.findByRole("combobox", { name: "Effort" })).toHaveTextContent(effort);
});

const LOCAL_RISK_TEXT =
  "Docker isn't available on this server, so your Chief of Staff will run directly on this machine with full access. It has no sandbox, and it can do anything on this machine that the user running Brownie can. You can move it to Docker later, once Docker is installed.";
test("on a Host runner, Start with the box unticked shows 'Tick this to continue.' in the checkbox note, focuses the checkbox and creates nothing; Start stays enabled", async () => {
  api.on("GET /api/onboarding?", () => json(withOptions(onHost)));
  renderApp(STEP_TWO, pending);
  const start = await ready();
  expect(
    screen.getByText(
      (_, el) =>
        el?.tagName === "P" && el.textContent === "Runner · This machine (Host) full access",
    ),
  ).toBeInTheDocument();
  expect(screen.getByRole("img", { name: "Warning" })).toBeInTheDocument();
  const box = screen.getByRole("checkbox");
  // The risk paragraph is what the box consents to: heard with it from the start.
  expect(box).toHaveAccessibleDescription(LOCAL_RISK_TEXT);
  await userEvent.setup().click(start);
  await waitFor(() => expect(box).toHaveFocus());
  expect(box).toHaveAccessibleDescription(`${LOCAL_RISK_TEXT} Tick this to continue.`);
  expect(start).toBeEnabled();
  expect(creates()).toHaveLength(0);
});

const SSH_COS_RISK =
  "Your team's default runner is gpu-box, a Host runner, so your Chief of Staff will run directly on gpu-box as ubuntu, with no sandbox: it can do anything there that ubuntu can. You can move it to a Docker runner later.";
const SSH_ACK = "I understand this agent can read and change anything on gpu-box that ubuntu can.";

test("on an SSH Host runner whose name doesn't say Host, the runner line reads 'Host · full access'", async () => {
  api.on("GET /api/onboarding?", () =>
    json(withOptions({ runner: sshHostRunner, harnesses: ["claude"] })),
  );
  api.on("GET /api/runners", () => json(runnersBody()));
  renderApp(STEP_TWO, pending);
  await ready();
  await screen.findByRole("checkbox", { name: SSH_ACK });
  expect(
    screen.getByText(
      (_, el) => el?.tagName === "P" && /^Runner · gpu-box/.test(el.textContent ?? ""),
    ),
  ).toHaveTextContent("Runner · gpu-box Host · full access");
});

test.each([
  ["Claude Code", ["claude"]],
  ["Codex", ["codex"]],
  ["no harness known", []],
] as const)(
  "on an SSH Host runner the Chief of Staff's risk is the same for %s, and its checkbox gates Start",
  async (_label, harnesses) => {
    api.on("GET /api/onboarding?", () =>
      json(withOptions({ runner: sshHostRunner, harnesses: [...harnesses] })),
    );
    api.on("GET /api/runners", () => json(runnersBody()));
    renderApp(STEP_TWO, pending);
    const start = await ready();
    const box = screen.getByRole("checkbox", { name: SSH_ACK });
    expect(box).toHaveAccessibleDescription(SSH_COS_RISK);
    expect(screen.queryByText(/approval prompts/)).not.toBeInTheDocument();
    await userEvent.setup().click(start);
    expect(await screen.findByText("Tick this to continue.")).toBeInTheDocument();
    expect(creates()).toHaveLength(0);
  },
);

test("with the runner unavailable, there is no risk checkbox and Start shows its reason without creating", async () => {
  api.on("GET /api/onboarding?", () =>
    json(
      withOptions({
        runner: { ...dockerRunner, status: "unavailable", reason: NO_ENGINE },
      }),
    ),
  );
  renderApp(STEP_TWO, pending);
  const start = await ready();
  expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
  expect(screen.queryByText(/full access/)).not.toBeInTheDocument();
  await userEvent.setup().click(start);
  expect(await screen.findByRole("alert")).toHaveTextContent(NO_ENGINE);
  expect(start).toBeEnabled();
  expect(creates()).toHaveLength(0);
});

test.each([
  ["docker", "claude", undefined],
  ["host", "claude", "local"],
  ["host", "codex", "codex-local"],
] as const)("Start navigates to the new chat (runner %s, %s)", async (on, harness, ack) => {
  api.on("GET /api/harnesses", () => json(harnessesBothBody));
  api.on("GET /api/onboarding?", () =>
    json(
      withOptions({
        runner: on === "host" ? hostRunner : dockerRunner,
        harnesses: [harness],
        models: [{ id: "m1" }],
      }),
    ),
  );
  api.on(`POST ${CREATE}`, () =>
    json(
      {
        agent: agentSummary({ ref: chiefRef, handle: "alice-chief-of-staff", chiefOfStaff: true }),
      },
      201,
    ),
  );
  api.on("GET /api/me", created);
  const { router } = renderApp(STEP_TWO, pending);
  const start = await ready();
  const user = userEvent.setup();
  if (on === "host") await user.click(screen.getByRole("checkbox"));
  await user.click(start);
  await waitFor(() => expect(router.state.location.pathname).toBe(`/agents/${chiefRef}/chat`));
  expect(creates().map((c) => c.body)).toEqual([
    {
      displayName: "Chief of Staff",
      credential: "work",
      harness,
      ...(ack ? { acknowledgedRisk: ack } : {}),
    },
  ]);
});

test("a double click on Start sends one create, and Codex local acknowledges 'codex-local' without waiting on /api/harnesses", async () => {
  api.on("GET /api/harnesses", never);
  api.on("GET /api/onboarding?", () =>
    json(withOptions({ ...onHost, harnesses: ["codex"], models: [{ id: "m1" }] })),
  );
  api.on(`POST ${CREATE}`, never);
  renderApp(STEP_TWO, pending);
  const start = await ready();
  const user = userEvent.setup();
  await user.click(screen.getByRole("checkbox"));
  await user.dblClick(start);
  await waitFor(() => expect(creates()).toHaveLength(1));
  expect(creates()[0]?.body).toMatchObject({ acknowledgedRisk: "codex-local" });
});

test("a 409 chief_of_staff_exists navigates to the existing chat", async () => {
  const existing = refFor("alice-chief-of-staff-other-tab");
  api.on(`POST ${CREATE}`, () =>
    json({ error: { code: "chief_of_staff_exists", message: "exists" } }, 409),
  );
  api.on(
    "GET /api/me",
    after({ onboarding: "done", chiefOfStaff: { ref: existing, displayName: "Chief of Staff" } }),
  );
  const { router } = renderApp(STEP_TWO, pending);
  await userEvent.setup().click(await ready());
  await waitFor(() => expect(router.state.location.pathname).toBe(`/agents/${existing}/chat`));
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

test("a rejected credential shows 'That AI account was rejected.' with the link 'Choose another account', and reloads the accounts", async () => {
  api.on(`POST ${CREATE}`, () =>
    json({ error: { code: "credential_rejected", message: "invalid x-api-key" } }, 422),
  );
  const { router } = renderApp(`${STEP_TWO}&next=%2Ftasks`, pending);
  const start = await ready();
  const credentialLoads = () => api.calls.filter((c) => c.url === "/api/credentials").length;
  const loadsBefore = credentialLoads();
  await userEvent.setup().click(start);
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("That AI account was rejected. Choose another account");
  // The list step 1 shows again must be fresh, so it can't offer the rejected account as it was.
  await waitFor(() => expect(credentialLoads()).toBeGreaterThan(loadsBefore));
  // One "Back" on the page: the frame's.
  expect(screen.getAllByRole("link", { name: /Back/ })).toHaveLength(1);
  const back = within(alert).getByRole("link", { name: "Choose another account" });
  await waitFor(() => expect(back).toHaveFocus());
  await userEvent.setup().click(back);
  expect(await heading(WHICH)).toBeInTheDocument();
  expect(router.state.location.search).toEqual({ next: "/tasks" });
});

test("when the reloaded accounts mark it rejected, step 2 stays with the alert and its focused link", async () => {
  api.on(`POST ${CREATE}`, () => {
    // The server has marked it rejected by the time the list is reloaded.
    api.on("GET /api/credentials", () =>
      json({ credentials: [{ ...credential("work"), rejected: true }] }),
    );
    return json({ error: { code: "credential_rejected", message: "rejected" } }, 422);
  });
  const { router } = renderApp(STEP_TWO, pending);
  await userEvent.setup().click(await ready());
  const alert = await screen.findByRole("alert");
  const back = within(alert).getByRole("link", { name: "Choose another account" });
  await waitFor(() => expect(back).toHaveFocus());
  // Long enough for the reload to land and any redirect to step 1 to happen.
  await waitFor(() =>
    expect(api.calls.filter((c) => c.url === "/api/credentials").length).toBeGreaterThan(1),
  );
  await new Promise((r) => setTimeout(r, 200));
  expect(router.state.location.search).toMatchObject({ step: 2 });
  expect(screen.getByRole("alert")).toHaveTextContent(
    "That AI account was rejected. Choose another account",
  );
  expect(screen.getByRole("link", { name: "Choose another account" })).toHaveFocus();
});

test.each([
  ["409 docker_unavailable", 409, "docker_unavailable", NO_ENGINE, NO_ENGINE],
  ["a 500", 500, "internal", "boom", "Couldn't start your Chief of Staff. Try again."],
])(
  "%s shows its sentence under Start, the name kept, and Start retries",
  async (_, status, code, message, shown) => {
    let fail = true;
    api.on(`POST ${CREATE}`, () =>
      fail
        ? json({ error: { code, message } }, status)
        : json({ agent: agentSummary({ ref: chiefRef, chiefOfStaff: true }) }, 201),
    );
    api.on("GET /api/me", created);
    const { router } = renderApp(STEP_TWO, pending);
    const start = await ready();
    const user = userEvent.setup();
    const name = screen.getByRole("textbox", { name: "Name" });
    await user.clear(name);
    await user.type(name, "Ops{Enter}");
    await user.click(start);
    expect(await screen.findByRole("alert")).toHaveTextContent(shown);
    await waitFor(() => expect(start).toHaveFocus());
    expect(name).toHaveValue("Ops");
    fail = false;
    await user.click(start);
    await waitFor(() => expect(router.state.location.pathname).toBe(`/agents/${chiefRef}/chat`));
    expect(creates().map((c) => (c.body as { displayName: string }).displayName)).toEqual([
      "Ops",
      "Ops",
    ]);
  },
);

test("while Start is pending, Skip, Back and the name are disabled", async () => {
  api.on(`POST ${CREATE}`, never);
  renderApp(STEP_TWO, pending);
  const start = await ready();
  await userEvent.setup().click(start);
  await waitFor(() => expect(start).toHaveTextContent("Starting…"));
  expect(screen.getByRole("button", { name: "Skip for now" })).toBeDisabled();
  expect(screen.getByRole("link", { name: "Back" })).toHaveAttribute("aria-disabled", "true");
  expect(screen.getByRole("textbox", { name: "Name" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Rename" })).toBeDisabled();
});

test.each([
  ["/tasks?x=1", "/tasks"],
  [undefined, "/inbox"],
])("Skip goes to next (%s)", async (next, path) => {
  api.on("POST /api/onboarding/skip", () => json(null, 204));
  api.on("GET /api/me", after({ onboarding: "skipped" }));
  const { router } = renderApp(
    next ? `${STEP_TWO}&next=${encodeURIComponent(next)}` : STEP_TWO,
    pending,
  );
  await ready();
  await userEvent.setup().click(screen.getByRole("button", { name: "Skip for now" }));
  await waitFor(() => expect(router.state.location.pathname).toBe(path));
  expect(api.calls.filter((c) => c.url === "/api/onboarding/skip")).toHaveLength(1);
  expect(creates()).toHaveLength(0);
});

test("a failed Skip says so and focuses Skip, the retry", async () => {
  api.on("POST /api/onboarding/skip", () =>
    json({ error: { code: "internal", message: "boom" } }, 500),
  );
  const { router } = renderApp(STEP_TWO, pending);
  await ready();
  const skip = screen.getByRole("button", { name: "Skip for now" });
  await userEvent.setup().click(skip);
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't skip for now. Try again.");
  await waitFor(() => expect(skip).toHaveFocus());
  expect(router.state.location.pathname).toBe("/onboarding");
});

test("a 400 on acknowledgedRisk asks for the tick again: the checkbox focused and 'Tick this to continue.'", async () => {
  api.on("GET /api/onboarding?", () => json(withOptions(onHost)));
  api.on(`POST ${CREATE}`, () =>
    json(
      {
        error: {
          code: "validation_failed",
          message: "Acknowledge the risk.",
          fields: { acknowledgedRisk: "Acknowledge the risk." },
        },
      },
      400,
    ),
  );
  renderApp(STEP_TWO, pending);
  const start = await ready();
  const user = userEvent.setup();
  const box = screen.getByRole("checkbox");
  await user.click(box);
  await user.click(start);
  await waitFor(() => expect(box).toHaveFocus());
  expect(box).toHaveAccessibleDescription(`${LOCAL_RISK_TEXT} Tick this to continue.`);
  expect(creates()).toHaveLength(1);
});

test("the checkbox's focus is asked for once: a later generic failure leaves focus on Start", async () => {
  api.on("GET /api/onboarding?", () => json(withOptions(onHost)));
  api.on(`POST ${CREATE}`, () => json({ error: { code: "internal", message: "boom" } }, 500));
  renderApp(STEP_TWO, pending);
  const start = await ready();
  const user = userEvent.setup();
  const box = screen.getByRole("checkbox");
  await user.click(start);
  await waitFor(() => expect(box).toHaveFocus());
  await user.click(box);
  await user.click(start);
  await screen.findByRole("alert");
  await waitFor(() => expect(start).toHaveFocus());
  expect(creates()).toHaveLength(1);
});

test("a failed Skip after the checkbox was asked for leaves focus on Skip", async () => {
  api.on("GET /api/onboarding?", () => json(withOptions(onHost)));
  api.on("POST /api/onboarding/skip", () =>
    json({ error: { code: "internal", message: "boom" } }, 500),
  );
  renderApp(STEP_TWO, pending);
  const start = await ready();
  const user = userEvent.setup();
  const box = screen.getByRole("checkbox");
  await user.click(start);
  await waitFor(() => expect(box).toHaveFocus());
  const skip = screen.getByRole("button", { name: "Skip for now" });
  await user.click(skip);
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't skip for now. Try again.");
  await waitFor(() => expect(skip).toHaveFocus());
});

test("choosing the default effort again sends no effort field", async () => {
  api.on("GET /api/onboarding?", () =>
    json(
      withOptions({
        models: [{ id: "opus" }],
        efforts: [...HARNESSES.claude.efforts],
      }),
    ),
  );
  api.on(`POST ${CREATE}`, never);
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  Element.prototype.releasePointerCapture = vi.fn();
  renderApp(STEP_TWO, pending);
  const start = await ready();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Options" }));
  await user.click(await screen.findByRole("combobox", { name: "Effort" }));
  await user.click(
    (await screen.findAllByRole("option")).find(
      (o) => o.textContent !== "Model default",
    ) as HTMLElement,
  );
  await user.click(await screen.findByRole("combobox", { name: "Effort" }));
  await user.click(await screen.findByRole("option", { name: "Model default" }));
  await user.click(start);
  await waitFor(() => expect(creates()).toHaveLength(1));
  expect(creates()[0]?.body).not.toHaveProperty("effort");
});

const pickerStubs = () => {
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  Element.prototype.releasePointerCapture = vi.fn();
};

test("Start without touching Options sends no model and no effort: the Chief of Staff runs on the harness's defaults", async () => {
  // Fable first and nothing marked default: the list's first model must never be picked for the human.
  api.on("GET /api/onboarding?", () =>
    json(
      withOptions({
        models: [{ id: "fable" }, { id: "opus" }],
        efforts: [...HARNESSES.claude.efforts],
      }),
    ),
  );
  api.on(`POST ${CREATE}`, never);
  renderApp(STEP_TWO, pending);
  const start = await ready();
  await userEvent.setup().click(start);
  await waitFor(() => expect(creates()).toHaveLength(1));
  expect(creates()[0]?.body).not.toHaveProperty("model");
  expect(creates()[0]?.body).not.toHaveProperty("effort");
});

test.each([
  // Claude's list marks no default: the New agent form's words for that.
  ["Claude", [{ id: "fable" }, { id: "opus" }], "Model default", "Model default"],
  // Codex marks its default model and that model's effort.
  [
    "Codex",
    [
      { id: "gpt-a", efforts: ["low", "high"] },
      { id: "gpt-b", default: true, efforts: ["low", "high"], defaultEffort: "high" },
    ],
    "Default (gpt-b)",
    "Default (high)",
  ],
  // Antigravity words both rows as its own default.
  ["Antigravity", [{ id: "gemini-a" }], "Antigravity default", "Antigravity default"],
] satisfies [string, Onboarding["options"]["models"], string, string][])(
  "%s: Model and Effort start on the New agent form's unset rows",
  async (name, models, model, effort) => {
    api.on("GET /api/onboarding?", () =>
      json(
        withOptions({
          models,
          efforts: [...HARNESSES.claude.efforts],
          ...(name === "Antigravity" ? { harnesses: ["antigravity"] } : {}),
        }),
      ),
    );
    renderApp(STEP_TWO, pending);
    await ready();
    await userEvent.setup().click(screen.getByRole("button", { name: "Options" }));
    expect(await screen.findByRole("combobox", { name: "Model" })).toHaveTextContent(model);
    expect(screen.getByRole("combobox", { name: "Effort" })).toHaveTextContent(effort);
  },
);

test("a model picked and then put back on the default sends no model", async () => {
  api.on("GET /api/onboarding?", () =>
    json(withOptions({ models: [{ id: "fable" }, { id: "opus" }] })),
  );
  api.on(`POST ${CREATE}`, never);
  pickerStubs();
  renderApp(STEP_TWO, pending);
  const start = await ready();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Options" }));
  await user.click(await screen.findByRole("combobox", { name: "Model" }));
  await user.click(await screen.findByRole("option", { name: "opus" }));
  await user.click(await screen.findByRole("combobox", { name: "Model" }));
  await user.click(await screen.findByRole("option", { name: "Model default" }));
  await user.click(start);
  await waitFor(() => expect(creates()).toHaveLength(1));
  expect(creates()[0]?.body).not.toHaveProperty("model");
});

test("a picked model is sent", async () => {
  api.on("GET /api/onboarding?", () =>
    json(withOptions({ models: [{ id: "fable" }, { id: "opus" }] })),
  );
  api.on(`POST ${CREATE}`, never);
  pickerStubs();
  renderApp(STEP_TWO, pending);
  const start = await ready();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Options" }));
  await user.click(await screen.findByRole("combobox", { name: "Model" }));
  await user.click(await screen.findByRole("option", { name: "opus" }));
  await user.click(start);
  await waitFor(() => expect(creates()).toHaveLength(1));
  expect(creates()[0]?.body).toMatchObject({ model: "opus" });
});
