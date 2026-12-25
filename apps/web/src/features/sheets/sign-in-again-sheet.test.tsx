import { type AttemptView, type CredentialSummary, MSG } from "@brownie/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { notify } from "@/components/ui/toaster";
import { inboxQueryKey } from "@/features/inbox/api";
import { credentialsQueryOptions } from "@/features/settings/api";
import { resetSignIn } from "@/features/settings/sign-in/use-sign-in";
import { FORM_MSG } from "@/lib/form-messages";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { sheetBodies } from "./sheet-bodies";
import SignInAgainSheet from "./sign-in-again-sheet";

vi.mock("@/components/ui/toaster", () => ({ notify: vi.fn() }));

// Synthetic values only: no real sign-in URL, code or token ever appears in a test.
const SYN_URL = "https://claude.com/cai/oauth/authorize?code=true&state=SYNTHETIC";
const SYN_CODE = "SYNTHETIC-code#SYNTHETIC-state";
const soon = () => new Date(Date.now() + 9 * 60_000).toISOString();
const ready = (o: Partial<AttemptView> = {}): AttemptView => ({
  attemptId: "a1",
  state: "awaiting_code",
  url: SYN_URL,
  codeDeadline: soon(),
  purpose: "replace",
  name: "work",
  ...o,
});
const cred = (o: Partial<CredentialSummary> = {}): CredentialSummary => ({
  name: "work",
  harness: "claude",
  kind: "oauth_token",
  lastVerifiedAt: "2026-11-23T12:00:00Z",
  lastError: null,
  expiresAt: "2027-11-23T12:00:00Z",
  rejected: false,
  usedBy: [],
  archivedUsedBy: [],
  profilesUsing: 0,
  createdBy: null,
  createdAt: "2026-11-01T00:00:00.000Z",
  rateLimit: null,
  ...o,
});
const ok = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

const GET = "GET /api/claude-sign-in";
const START = "POST /api/claude-sign-in";
const CODE = "POST /api/claude-sign-in/code";
type Call = { method: string; url: string; body: unknown };
let calls: Call[] = [];
let routes: Record<string, () => Response | Promise<Response>> = {};
const count = (key: string) => calls.filter((c) => `${c.method} ${c.url}` === key).length;
const bodyOf = (key: string) => calls.find((c) => `${c.method} ${c.url}` === key)?.body;

beforeEach(() => {
  fakeMatchMedia.install(false);
  resetSignIn();
  vi.mocked(notify).mockClear();
  calls = [];
  routes = {
    [GET]: () => ok({ available: true, attempt: null }),
    "GET /api/credentials": () => ok({ credentials: [cred()] }),
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body });
      const h = routes[`${method} ${url}`];
      return h ? h() : ok({ error: { code: "not_found", message: url } }, 404);
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  resetSignIn();
});

function renderSheet(opts: { seed?: AttemptView | null; credential?: CredentialSummary } = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // The host prefetches the credentials, so the body picks its kind on mount.
  const credential = opts.credential ?? cred();
  qc.setQueryData(credentialsQueryOptions.queryKey, [credential]);
  routes["GET /api/credentials"] = () => ok({ credentials: [credential] });
  if (opts.seed !== undefined)
    qc.setQueryData(["claude-sign-in"], { available: true, attempt: opts.seed });
  const close = vi.fn();
  const invalidate = vi.spyOn(qc, "invalidateQueries");
  render(
    <QueryClientProvider client={qc}>
      <Sheet open onOpenChange={() => {}}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>Sign in again</SheetTitle>
          </SheetHeader>
          <SignInAgainSheet
            spec={{ kind: "sign-in-again", name: "work" }}
            sheetId={1}
            close={close}
          />
        </SheetContent>
      </Sheet>
    </QueryClientProvider>,
  );
  return { qc, close, invalidate, dialog: screen.getByRole("dialog", { name: "Sign in again" }) };
}
const primary = (dialog: HTMLElement) =>
  dialog.querySelector<HTMLButtonElement>('button[type="submit"]') as HTMLButtonElement;

it("registers the title and the credential name as a mono description", () => {
  const entry = sheetBodies["sign-in-again"];
  expect(entry?.title).toBe("Sign in again");
  expect(entry?.description?.({ kind: "sign-in-again", name: "work" })).toBe("work");
  expect(entry?.descriptionClass).toBe("font-mono");
});

it("prefetch warms credentials and sign-in status together", () => {
  const entry = sheetBodies["sign-in-again"];
  const qc = new QueryClient();
  const spy = vi.spyOn(qc, "prefetchQuery").mockResolvedValue();
  entry?.prefetch(qc, { kind: "sign-in-again", name: "work" });
  expect(spy.mock.calls.map((c) => c[0].queryKey)).toEqual([
    credentialsQueryOptions.queryKey,
    ["claude-sign-in"],
  ]);
});

it("the primary is Start sign-in, then Sign in and replace; no Name or Method", async () => {
  routes[START] = () => ok({ attempt: ready() });
  const { dialog } = renderSheet();
  await waitFor(() => expect(count(GET)).toBe(1));
  expect(primary(dialog)).toHaveTextContent("Start sign-in");
  expect(within(dialog).queryByLabelText("Name")).toBeNull();
  expect(within(dialog).queryByText("Method")).toBeNull();
  fireEvent.click(primary(dialog));
  expect(await within(dialog).findByRole("link", { name: "Open sign-in page" })).toBeVisible();
  expect(primary(dialog)).toHaveTextContent("Sign in and replace");
  expect(bodyOf(START)).toEqual({ replace: "work" });
});

it("without python3 on the server: the reason on the panel and no primary (no dead Start sign-in)", async () => {
  routes[GET] = () => ok({ available: false, attempt: null });
  const { dialog } = renderSheet();
  expect(await within(dialog).findByText(MSG.signInUnavailable)).toBeVisible();
  expect(dialog.querySelector('button[type="submit"]')).toBeNull();
  fireEvent.submit(dialog.querySelector("form") as HTMLFormElement);
  expect(count(START)).toBe(0);
});

it("success closes the sheet with one toast and the restart note, and refetches credentials and the inbox", async () => {
  routes[START] = () => ok({ attempt: ready() });
  routes[CODE] = () =>
    ok(
      { credential: cred({ usedBy: ["a", "b", "c", "d"], expiresAt: "2028-11-23T12:00:00Z" }) },
      201,
    );
  const { dialog, close, invalidate } = renderSheet();
  await waitFor(() => expect(count(GET)).toBe(1));
  fireEvent.click(primary(dialog));
  await within(dialog).findByRole("link", { name: "Open sign-in page" });
  fireEvent.change(within(dialog).getByRole("textbox", { name: "Code" }), {
    target: { value: SYN_CODE },
  });
  fireEvent.click(primary(dialog));
  await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  expect(bodyOf(CODE)).toEqual({ attemptId: "a1", code: SYN_CODE });
  expect(notify).toHaveBeenCalledTimes(1);
  expect(notify).toHaveBeenCalledWith({
    text: "Signed in again: work. @a, @b, @c +1 more restart when idle to use it. Their crons from this session stop.",
  });
  const keys = invalidate.mock.calls.map((c) => c[0]?.queryKey);
  expect(keys).toContainEqual(inboxQueryKey);
  expect(keys).toContainEqual(credentialsQueryOptions.queryKey);
});

it("success with no agents toasts only the headline", async () => {
  routes[START] = () => ok({ attempt: ready() });
  routes[CODE] = () => ok({ credential: cred() }, 201);
  const { dialog, close } = renderSheet();
  await waitFor(() => expect(count(GET)).toBe(1));
  fireEvent.click(primary(dialog));
  await within(dialog).findByRole("link", { name: "Open sign-in page" });
  fireEvent.change(within(dialog).getByRole("textbox", { name: "Code" }), {
    target: { value: SYN_CODE },
  });
  fireEvent.click(primary(dialog));
  await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  expect(notify).toHaveBeenCalledWith({ text: "Signed in again: work." });
});

it("a replace attempt for another name shows the other-panel line", async () => {
  renderSheet({ seed: ready({ name: "other" }) });
  expect(await screen.findByText(FORM_MSG.signInOtherPanel)).toBeInTheDocument();
  expect(screen.queryByRole("link", { name: "Open sign-in page" })).toBeNull();
});

it("a live attempt for this credential is restored: focus goes to Open sign-in page, not the primary", async () => {
  const { dialog } = renderSheet({ seed: ready() });
  const link = await within(dialog).findByRole("link", { name: "Open sign-in page" });
  await waitFor(() => expect(link).toHaveFocus());
  expect(primary(dialog)).toHaveTextContent("Sign in and replace");
});

it("Idle focuses the primary on open", async () => {
  const { dialog } = renderSheet({ seed: null });
  await waitFor(() => expect(primary(dialog)).toHaveFocus());
});

it("a refused code keeps the sheet open with the Code error", async () => {
  routes[START] = () => ok({ attempt: ready() });
  routes[CODE] = () =>
    ok(
      {
        error: { code: "validation_error", message: "Invalid.", fields: { code: MSG.signInCode } },
      },
      400,
    );
  const { dialog, close } = renderSheet();
  await waitFor(() => expect(count(GET)).toBe(1));
  fireEvent.click(primary(dialog));
  await within(dialog).findByRole("link", { name: "Open sign-in page" });
  fireEvent.change(within(dialog).getByRole("textbox", { name: "Code" }), {
    target: { value: SYN_CODE },
  });
  fireEvent.click(primary(dialog));
  await waitFor(() => expect(within(dialog).getByText(MSG.signInCode)).toBeInTheDocument());
  expect(close).not.toHaveBeenCalled();
  expect(notify).not.toHaveBeenCalled();
});

it("a chatgpt credential opens the ChatGPT panel in replace mode and closes with the Updated toast", async () => {
  const attempt = {
    attemptId: "c1",
    state: "awaiting_approval",
    verificationUrl: "https://auth.openai.com/codex/device",
    userCode: "ABCD-EFGH5",
    purpose: "replace",
    name: "work",
  };
  routes["POST /api/codex-sign-in"] = () => ok({ attempt });
  routes["POST /api/codex-sign-in/wait"] = () =>
    ok({
      attempt: {
        attemptId: "c1",
        state: "settled",
        purpose: "replace",
        name: "work",
        outcome: "updated",
      },
    });
  const { dialog, close } = renderSheet({
    credential: cred({ harness: "codex", kind: "chatgpt" }),
  });
  const startBtn = await within(dialog).findByRole("button", { name: "Start sign-in" });
  // No Method list here, so the panel itself states the beta step.
  expect(within(dialog).getByText(/Device sign-in is beta: turn it on in ChatGPT/)).toBeVisible();
  fireEvent.click(startBtn);
  await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  expect(bodyOf("POST /api/codex-sign-in")).toEqual({ replace: "work" });
  expect(notify).toHaveBeenCalledWith({ text: "Updated work" });
  expect(count(START)).toBe(0);
});

it("an api_key credential opens a key field labelled Replace key and saves it", async () => {
  routes["PUT /api/credentials/work/value"] = () => ok({ credential: cred({ kind: "api_key" }) });
  const { dialog, close } = renderSheet({ credential: cred({ kind: "api_key" }) });
  const field = await within(dialog).findByLabelText("Replace key");
  fireEvent.change(field, { target: { value: "sk-test-FAKE-0000" } });
  fireEvent.click(primary(dialog));
  await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  expect(bodyOf("PUT /api/credentials/work/value")).toEqual({ value: "sk-test-FAKE-0000" });
});

it("a failed credentials read shows a fixed message and Close, not the skeleton", async () => {
  routes["GET /api/credentials"] = () => ok({ error: { code: "boom", message: "x" } }, 500);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const close = vi.fn();
  render(
    <QueryClientProvider client={qc}>
      <Sheet open onOpenChange={() => {}}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>Sign in again</SheetTitle>
          </SheetHeader>
          <SignInAgainSheet
            spec={{ kind: "sign-in-again", name: "work" }}
            sheetId={1}
            close={close}
          />
        </SheetContent>
      </Sheet>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Couldn't load this credential.")).toBeVisible();
  fireEvent.click(screen.getAllByRole("button", { name: "Close" }).at(-1) as HTMLElement);
  expect(close).toHaveBeenCalledTimes(1);
});

it("a google credential signs in again with Google (replace), with no consent note, and toasts Signed in as", async () => {
  const google = cred({ harness: "antigravity", kind: "google", expiresAt: null, usedBy: ["ada"] });
  routes["GET /api/agy-sign-in"] = () => ok({ available: true, attempt: { state: "idle" } });
  routes["POST /api/agy-sign-in"] = () =>
    ok({
      attempt: {
        state: "waiting_code",
        url: "https://accounts.example.com/o/oauth2/auth?state=SYNTHETIC",
        expiresAt: soon(),
      },
    });
  routes["POST /api/agy-sign-in/code"] = () =>
    ok({
      attempt: { state: "done", credential: google, email: "p@example.com", outcome: "updated" },
    });
  const { dialog, close } = renderSheet({ credential: google });
  await waitFor(() => expect(primary(dialog)).toHaveTextContent("Start sign-in"));
  expect(within(dialog).queryByText(/Google's terms/)).toBeNull();
  fireEvent.click(primary(dialog));
  const field = await within(dialog).findByLabelText("Code or address");
  expect(bodyOf("POST /api/agy-sign-in")).toEqual({ replace: "work" });
  expect(primary(dialog)).toHaveTextContent("Sign in and replace");
  fireEvent.change(field, { target: { value: "4/SYNTHETIC" } });
  fireEvent.click(primary(dialog));
  await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  expect(notify).toHaveBeenCalledTimes(1);
  expect(notify).toHaveBeenCalledWith({
    text: expect.stringMatching(/^Signed in as p@example\.com\. /),
  });
});

it("a google sign-in again with another account says so, from the CPO's copy", async () => {
  const google = cred({ harness: "antigravity", kind: "google", expiresAt: null });
  routes["GET /api/agy-sign-in"] = () => ok({ available: true, attempt: { state: "idle" } });
  routes["POST /api/agy-sign-in"] = () =>
    ok({
      attempt: {
        state: "waiting_code",
        url: "https://accounts.example.com/o/oauth2/auth?state=SYNTHETIC",
        expiresAt: soon(),
      },
    });
  routes["POST /api/agy-sign-in/code"] = () =>
    ok({ attempt: { state: "failed", reason: "account_mismatch" } });
  const { dialog, close } = renderSheet({ credential: google });
  await waitFor(() => expect(primary(dialog)).toHaveTextContent("Start sign-in"));
  fireEvent.click(primary(dialog));
  fireEvent.change(await within(dialog).findByLabelText("Code or address"), {
    target: { value: "4/SYNTHETIC" },
  });
  fireEvent.click(primary(dialog));
  expect(
    await within(dialog).findByText(
      "That was a different Google account. Sign in with the same one to replace this credential.",
    ),
  ).toBeInTheDocument();
  expect(close).not.toHaveBeenCalled();
});
