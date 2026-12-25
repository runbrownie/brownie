import { AGY_SIGN_IN_COPY, type AgySignInView, type CredentialSummary, MSG } from "@brownie/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { notify } from "@/components/ui/toaster";
import { AddCredentialForm } from "@/features/settings/forms/add-credential-form";
import { fakeMatchMedia } from "@/test/fake-match-media";

vi.mock("@/components/ui/toaster", () => ({ notify: vi.fn() }));

// Synthetic values only: no real sign-in URL, code, email or token ever appears in a test.
const SYN_URL = "https://accounts.example.com/o/oauth2/auth?state=SYNTHETIC";
const SYN_CODE = "4/SYNTHETIC-code";
const soon = () => new Date(Date.now() + 9 * 60_000).toISOString();
const waiting = (): AgySignInView => ({ state: "waiting_code", url: SYN_URL, expiresAt: soon() });
const cred = (o: Partial<CredentialSummary> = {}): CredentialSummary => ({
  name: "person-example-com",
  harness: "antigravity",
  kind: "google",
  lastVerifiedAt: "2026-12-24T12:00:00Z",
  lastError: null,
  expiresAt: null,
  rejected: false,
  usedBy: [],
  archivedUsedBy: [],
  profilesUsing: 0,
  createdBy: null,
  createdAt: "2026-12-24T12:00:00.000Z",
  rateLimit: null,
  ...o,
});
const ok = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

const GET = "GET /api/agy-sign-in";
const START = "POST /api/agy-sign-in";
const CODE = "POST /api/agy-sign-in/code";
const CANCEL = "DELETE /api/agy-sign-in";
type Call = { method: string; url: string; body: unknown };
let calls: Call[] = [];
let routes: Record<string, () => Response | Promise<Response>> = {};
const count = (key: string) => calls.filter((c) => `${c.method} ${c.url}` === key).length;

beforeEach(() => {
  fakeMatchMedia.install(false);
  vi.mocked(notify).mockClear();
  calls = [];
  routes = {
    [GET]: () => ok({ available: true, attempt: { state: "idle" } }),
    [START]: () => ok({ attempt: waiting() }),
    [CANCEL]: () => new Response(null, { status: 204 }),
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
});

const ANTIGRAVITY = { id: "antigravity", credentialKinds: ["google", "api_key"] } as const;

function renderForm(onDone = vi.fn()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const r = render(
    <QueryClientProvider client={qc}>
      <AddCredentialForm
        frame="inline"
        existing={[]}
        harness={ANTIGRAVITY}
        onDone={onDone}
        onCancel={() => {}}
      />
    </QueryClientProvider>,
  );
  const form = screen.getByRole("form", { name: "Add credential" });
  return { onDone, form, unmount: r.unmount };
}
const primary = (form: HTMLElement) =>
  form.querySelector<HTMLButtonElement>('button[type="submit"]') as HTMLButtonElement;

/** Start, then the link and the Code or address field. */
async function startSignIn(form: HTMLElement) {
  await userEvent.click(await within(form).findByRole("button", { name: "Start sign-in" }));
  return within(form).findByRole("link", { name: /Open sign-in page/ });
}

test("the idle help line shows once above Start sign-in and is gone while waiting", async () => {
  const HELP = "Sign in with the Google account whose Antigravity plan your agents should use.";
  const { form } = renderForm();
  await within(form).findByRole("button", { name: "Start sign-in" });
  expect(await within(form).findAllByText(HELP)).toHaveLength(1);
  await startSignIn(form);
  expect(within(form).queryByText(HELP)).toBeNull();
});

test("Google sign-in: open page, paste code, the host gets the credential and the email it signed in as", async () => {
  routes[CODE] = () =>
    ok({
      attempt: {
        state: "done",
        credential: cred(),
        email: "person@example.com",
        outcome: "added",
      },
    });
  const { form, onDone } = renderForm();
  const link = await startSignIn(form);
  expect(link).toHaveAttribute("href", SYN_URL);
  expect(link).toHaveAttribute("target", "_blank");
  expect(within(form).getByRole("button", { name: "Copy link" })).toBeInTheDocument();
  const field = within(form).getByLabelText("Code or address");
  expect(field).toHaveAccessibleDescription(
    "After you sign in, copy the code, or the whole address if the page doesn't load.",
  );
  expect(primary(form)).toHaveTextContent("Sign in and add");
  await userEvent.type(field, SYN_CODE);
  await userEvent.click(primary(form));
  // The email goes to the host's one success line, with the name: shown once, no toast.
  await waitFor(() => expect(onDone).toHaveBeenCalledWith(cred(), "person@example.com"));
  expect(calls.find((c) => `${c.method} ${c.url}` === CODE)?.body).toEqual({ code: SYN_CODE });
  // The start names nothing for a new credential: the server names it from the account.
  expect(calls.find((c) => `${c.method} ${c.url}` === START)?.body).toEqual({});
  expect(notify).not.toHaveBeenCalled();
});

test.each([
  ["expired", {}, AGY_SIGN_IN_COPY.expired],
  ["code_rejected", {}, "Google didn't accept that code. Start sign-in again."],
  ["incomplete", {}, "Sign-in didn't complete. Try again."],
  ["duplicate", { name: "work-google" }, "This Google account is already added as work-google."],
  ["duplicate", { addedBy: "Dana Levi" }, "This Google account was already added by Dana Levi."],
  ["duplicate", {}, "This Google account is already added."],
] as const)("each failure shows its CPO sentence: %s %o", async (reason, fields, text) => {
  routes[CODE] = () => ok({ attempt: { state: "failed", reason, ...fields } });
  const { form, onDone } = renderForm();
  await startSignIn(form);
  await userEvent.type(within(form).getByLabelText("Code or address"), SYN_CODE);
  await userEvent.click(primary(form));
  expect(await within(form).findByText(text)).toBeInTheDocument();
  // The attempt is over: Start again, no link and no field left behind.
  expect(within(form).queryByRole("link", { name: /Open sign-in page/ })).toBeNull();
  expect(within(form).queryByLabelText("Code or address")).toBeNull();
  expect(primary(form)).toHaveTextContent("Start again");
  await waitFor(() => expect(primary(form)).toHaveFocus());
  expect(onDone).not.toHaveBeenCalled();
});

test("an empty code is refused on the field, with the attempt kept", async () => {
  const { form } = renderForm();
  await startSignIn(form);
  await userEvent.click(primary(form));
  const field = within(form).getByLabelText("Code or address");
  expect(field).toHaveAccessibleDescription(/Paste the code or the address\./);
  expect(count(CODE)).toBe(0);
  expect(within(form).getByRole("link", { name: /Open sign-in page/ })).toBeInTheDocument();
});

test("a start that fails says Couldn't start sign-in. Try again.", async () => {
  routes[START] = () => ok({ attempt: { state: "failed", reason: "start_failed" } });
  const { form } = renderForm();
  await userEvent.click(await within(form).findByRole("button", { name: "Start sign-in" }));
  expect(await within(form).findByText("Couldn't start sign-in. Try again.")).toBeInTheDocument();
});

test("while agy checks past the submit's wait, the form polls the view for the outcome", async () => {
  routes[CODE] = () => ok({ attempt: { state: "checking" } });
  const { form, onDone } = renderForm();
  await startSignIn(form);
  await userEvent.type(within(form).getByLabelText("Code or address"), SYN_CODE);
  routes[GET] = () =>
    ok({
      available: true,
      attempt: { state: "done", credential: cred(), email: "p@example.com", outcome: "added" },
    });
  await userEvent.click(primary(form));
  await waitFor(() => expect(onDone).toHaveBeenCalledWith(cred(), "p@example.com"), {
    timeout: 4000,
  });
});

test("closing the form while the page waits for a code cancels the attempt on the server", async () => {
  const { form, unmount } = renderForm();
  await startSignIn(form);
  unmount();
  await waitFor(() => expect(count(CANCEL)).toBe(1));
});

test("without agy on the server: Sign in with Google is disabled with its reason, the key preselected", async () => {
  routes[GET] = () => ok({ available: false, attempt: { state: "idle" } });
  const { form } = renderForm();
  await waitFor(() =>
    expect(within(form).getByRole("radio", { name: /Sign in with Google/ })).toBeDisabled(),
  );
  expect(within(form).getByRole("radio", { name: /Paste an API key/ })).toBeChecked();
  expect(within(form).getByText(MSG.agySignInUnavailable)).toBeInTheDocument();
});
