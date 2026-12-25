import { type AttemptView, type CredentialSummary, MSG } from "@brownie/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { resetSignIn } from "@/features/settings/sign-in/use-sign-in";
import { AddCredentialSheet } from "@/features/sheets/setup-sheets";
import { harnessesBothBody } from "@/test/agent-screens-fixtures";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { AddCredentialForm } from "./add-credential-form";

// Synthetic values only: no real sign-in URL, code or token ever appears in a test.
const SYN_URL = "https://claude.com/cai/oauth/authorize?code=true&state=SYNTHETIC";
const SYN_CODE = "SYNTHETIC-code#SYNTHETIC-state";
const soon = () => new Date(Date.now() + 9 * 60_000).toISOString();
const ready = (o: Partial<AttemptView> = {}): AttemptView => ({
  attemptId: "a1",
  state: "awaiting_code",
  url: SYN_URL,
  codeDeadline: soon(),
  purpose: "create",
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
function deferred() {
  let resolve!: (r: Response) => void;
  const promise = new Promise<Response>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const GET = "GET /api/claude-sign-in";
const START = "POST /api/claude-sign-in";
const CODE = "POST /api/claude-sign-in/code";
const WAIT = "POST /api/claude-sign-in/code/wait";
const CREATE = "POST /api/credentials";
type Call = { method: string; url: string; body: unknown };
let calls: Call[] = [];
let routes: Record<string, () => Response | Promise<Response>> = {};
const count = (key: string) => calls.filter((c) => `${c.method} ${c.url}` === key).length;
const bodyOf = (key: string) => calls.find((c) => `${c.method} ${c.url}` === key)?.body;

beforeEach(() => {
  fakeMatchMedia.install(false);
  resetSignIn();
  calls = [];
  routes = {
    [GET]: () => ok({ available: true, attempt: null }),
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

/**
 * The sheet frame, as the Add credential sheet renders it. `seed` puts a GET answer in the cache before mount.
 * `harnesses` are the installed ones the picker offers (`pick`); the form reads them from GET /api/harnesses.
 */
function renderSheet(
  opts: {
    seed?: { available: boolean; attempt: AttemptView | null };
    harness?: { id: "claude" | "codex"; credentialKinds: readonly ("oauth_token" | "api_key")[] };
    harnesses?: readonly ("claude" | "codex")[];
  } = {},
  onDone = vi.fn(),
  onCancel = vi.fn(),
) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (opts.seed) qc.setQueryData(["claude-sign-in"], opts.seed);
  if (opts.harnesses) {
    const ids = opts.harnesses;
    routes["GET /api/harnesses"] ??= () =>
      ok({ harnesses: harnessesBothBody.harnesses.filter((h) => ids.includes(h.id)) });
    routes["GET /api/credentials"] ??= () => ok({ credentials: [] });
  }
  render(
    <QueryClientProvider client={qc}>
      <Sheet open onOpenChange={() => {}}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>Add credential</SheetTitle>
          </SheetHeader>
          <AddCredentialForm
            frame="sheet"
            existing={[]}
            {...(opts.harness ? { harness: opts.harness } : {})}
            {...(opts.harnesses ? { pick: true as const } : {})}
            onDone={onDone}
            onCancel={onCancel}
          />
        </SheetContent>
      </Sheet>
    </QueryClientProvider>,
  );
  return { qc, onDone, onCancel, dialog: screen.getByRole("dialog", { name: "Add credential" }) };
}
const primary = (dialog: HTMLElement) =>
  dialog.querySelector<HTMLButtonElement>('button[type="submit"]') as HTMLButtonElement;
const radio = (dialog: HTMLElement, name: string) => within(dialog).getByRole("radio", { name });
const describedText = (el: HTMLElement) =>
  (el.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .map((id) => document.getElementById(id)?.textContent ?? "")
    .join(" ")
    .trim();

it("Method defaults to Sign in with Claude and the primary is Start sign-in", async () => {
  const { dialog } = renderSheet();
  expect(within(dialog).getByRole("radiogroup")).toBeInTheDocument();
  expect(within(dialog).getByText("Method")).toBeInTheDocument();
  await waitFor(() => expect(radio(dialog, "Sign in with Claude")).toBeChecked());
  expect(radio(dialog, "Paste a token")).not.toBeChecked();
  expect(primary(dialog)).toHaveTextContent("Start sign-in");
  expect(within(dialog).queryByLabelText("Token")).toBeNull();
});

it("Enter in Name starts sign-in and runs no field checks (R8)", async () => {
  routes[START] = () => ok({ attempt: ready() });
  const { dialog } = renderSheet();
  await waitFor(() => expect(count(GET)).toBe(1));
  const name = within(dialog).getByLabelText("Name");
  await userEvent.type(name, "{Enter}");
  await waitFor(() => expect(count(START)).toBe(1));
  expect(name).not.toHaveAttribute("aria-invalid");
  expect(await within(dialog).findByRole("link", { name: "Open sign-in page" })).toBeVisible();
});

it("at Ready the primary is Sign in and add; submit sends attemptId, code and name", async () => {
  routes[START] = () => ok({ attempt: ready() });
  routes[CODE] = () => ok({ credential: cred() }, 201);
  const { dialog, onDone } = renderSheet();
  await waitFor(() => expect(count(GET)).toBe(1));
  fireEvent.click(primary(dialog));
  await within(dialog).findByRole("link", { name: "Open sign-in page" });
  expect(primary(dialog)).toHaveTextContent("Sign in and add");
  // Name is checked at the code submit: an empty Name stops it, with no request.
  fireEvent.change(within(dialog).getByRole("textbox", { name: "Code" }), {
    target: { value: SYN_CODE },
  });
  fireEvent.click(primary(dialog));
  await waitFor(() =>
    expect(within(dialog).getByLabelText("Name")).toHaveAttribute("aria-invalid", "true"),
  );
  expect(count(CODE)).toBe(0);
  await userEvent.type(within(dialog).getByLabelText("Name"), "work");
  fireEvent.click(primary(dialog));
  await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
  expect(bodyOf(CODE)).toEqual({ attemptId: "a1", code: SYN_CODE, name: "work" });
  expect(count(CREATE)).toBe(0);
});

it("pending labels: Starting…, Signing in…, Verifying…", async () => {
  const start = deferred();
  const code = deferred();
  const wait = deferred();
  routes[START] = () => start.promise;
  routes[CODE] = () => code.promise;
  routes[WAIT] = () => wait.promise;
  const { dialog, onDone } = renderSheet();
  await waitFor(() => expect(count(GET)).toBe(1));
  fireEvent.click(primary(dialog));
  await waitFor(() => expect(primary(dialog)).toHaveTextContent("Starting…"));
  start.resolve(ok({ attempt: ready() }));
  await within(dialog).findByRole("link", { name: "Open sign-in page" });
  await userEvent.type(within(dialog).getByLabelText("Name"), "work");
  fireEvent.change(within(dialog).getByRole("textbox", { name: "Code" }), {
    target: { value: SYN_CODE },
  });
  fireEvent.click(primary(dialog));
  await waitFor(() => expect(primary(dialog)).toHaveTextContent("Signing in…"));
  // While exchanging, Name is readOnly and aria-disabled (not disabled: focus stays).
  const name = within(dialog).getByLabelText("Name");
  expect(name).toHaveAttribute("readonly");
  expect(name).toHaveAttribute("aria-disabled", "true");
  // Method is locked mid sign-in: a paste body must not replace a save that is still running.
  // The chosen harness card stays focusable (aria-disabled) so the lock note is reachable; the rest are disabled.
  for (const r of within(dialog).getAllByRole("radio"))
    expect(r.hasAttribute("disabled") || r.getAttribute("aria-disabled") === "true").toBe(true);
  code.resolve(ok({ attempt: { attemptId: "a1", state: "verifying", purpose: "create" } }, 202));
  await waitFor(() => expect(primary(dialog)).toHaveTextContent("Verifying…"));
  // The chosen harness card stays focusable (aria-disabled) so the lock note is reachable; the rest are disabled.
  for (const r of within(dialog).getAllByRole("radio"))
    expect(r.hasAttribute("disabled") || r.getAttribute("aria-disabled") === "true").toBe(true);
  wait.resolve(ok({ credential: cred() }, 201));
  await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
});

it("Paste a token shows the token field with the never-warned help; Verify and add posts expiresAt-less create", async () => {
  routes[CREATE] = () => ok({ credential: cred({ expiresAt: null }) }, 201);
  const { dialog, onDone } = renderSheet();
  await waitFor(() => expect(radio(dialog, "Sign in with Claude")).toBeChecked());
  await userEvent.type(within(dialog).getByLabelText("Name"), "work");
  await userEvent.click(radio(dialog, "Paste a token"));
  const token = within(dialog).getByLabelText("Token");
  expect(describedText(token)).toBe(
    "Create one with claude setup-token. You won't be warned before it expires.",
  );
  expect(primary(dialog)).toHaveTextContent("Verify and add");
  expect(within(dialog).queryByRole("link", { name: "Open sign-in page" })).toBeNull();
  await userEvent.type(token, "sk-ant-oat01-SYNTHETIC{Enter}");
  await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
  expect(bodyOf(CREATE)).toEqual({
    name: "work",
    harness: "claude",
    kind: "oauth_token",
    value: "sk-ant-oat01-SYNTHETIC",
  });
  expect(count(START)).toBe(0);
});

it("Paste an API key keeps today's field", async () => {
  routes[CREATE] = () => ok({ credential: cred({ kind: "api_key", expiresAt: null }) }, 201);
  const { dialog, onDone } = renderSheet();
  await userEvent.type(within(dialog).getByLabelText("Name"), "work");
  await userEvent.click(radio(dialog, "Paste a token"));
  await userEvent.type(within(dialog).getByLabelText("Token"), "tok");
  await userEvent.click(radio(dialog, "Paste an API key"));
  const key = within(dialog).getByLabelText("Key");
  expect(key).toHaveValue("");
  expect(key).not.toHaveAccessibleDescription();
  await userEvent.type(key, "sk-ant-api-SYNTHETIC");
  // Switching back keeps each method's own value.
  await userEvent.click(radio(dialog, "Paste a token"));
  expect(within(dialog).getByLabelText("Token")).toHaveValue("tok");
  await userEvent.click(radio(dialog, "Paste an API key"));
  expect(within(dialog).getByLabelText("Key")).toHaveValue("sk-ant-api-SYNTHETIC");
  expect(within(dialog).getByLabelText("Name")).toHaveValue("work");
  fireEvent.click(primary(dialog));
  await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
  expect(bodyOf(CREATE)).toEqual({
    name: "work",
    harness: "claude",
    kind: "api_key",
    value: "sk-ant-api-SYNTHETIC",
  });
});

it("python3 unavailable: default Paste a token, Sign in with Claude disabled with its reason", async () => {
  routes[GET] = () => ok({ available: false, attempt: null });
  const { dialog } = renderSheet();
  await waitFor(() => expect(radio(dialog, "Paste a token")).toBeChecked());
  const signIn = radio(dialog, "Sign in with Claude");
  expect(signIn).toBeDisabled();
  const group = within(dialog).getByRole("group", { name: "Method" });
  expect(describedText(group)).toBe(MSG.signInUnavailable);
  expect(primary(dialog)).toHaveTextContent("Verify and add");
  expect(within(dialog).getByLabelText("Token")).toBeInTheDocument();
});

it("sheet Close keeps the attempt (D13)", async () => {
  routes[GET] = () => ok({ available: true, attempt: ready() });
  const { dialog, onCancel } = renderSheet();
  await within(dialog).findByRole("link", { name: "Open sign-in page" });
  const close = within(dialog).getAllByRole("button", { name: "Close" }).at(-1) as HTMLElement;
  await userEvent.click(close);
  expect(onCancel).toHaveBeenCalledTimes(1);
  expect(calls.some((c) => c.method === "DELETE")).toBe(false);
});

it("mounting with a live attempt does not move focus (autoFocus false); Ready then focuses Open sign-in page", async () => {
  routes[GET] = () => ok({ available: true, attempt: ready() });
  const { dialog } = renderSheet({ seed: { available: true, attempt: ready() } });
  const link = await within(dialog).findByRole("link", { name: "Open sign-in page" });
  await waitFor(() => expect(link).toHaveFocus());
  // The frame's own mount focus (a setTimeout 0) must not take it back to Name.
  await new Promise((r) => setTimeout(r, 10));
  expect(link).toHaveFocus();
  expect(within(dialog).getByLabelText("Name")).not.toHaveFocus();
});

it("without an attempt the sheet focuses Name on open", async () => {
  const { dialog } = renderSheet({ seed: { available: true, attempt: null } });
  await waitFor(() => expect(within(dialog).getByLabelText("Name")).toHaveFocus());
});

it("for a harness with API keys only there is no Method to choose: a Key field, created for that harness", async () => {
  routes[CREATE] = () =>
    ok({ credential: cred({ name: "oai", harness: "codex", kind: "api_key" }) }, 201);
  const { dialog, onDone } = renderSheet({
    harness: { id: "codex", credentialKinds: ["api_key"] },
  });
  expect(within(dialog).queryByRole("radio")).toBeNull();
  expect(within(dialog).queryByText("Method")).toBeNull();
  await userEvent.type(within(dialog).getByLabelText("Name"), "oai");
  await userEvent.type(within(dialog).getByLabelText("Key"), "synthetic-value{Enter}");
  await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
  expect(bodyOf(CREATE)).toEqual({
    name: "oai",
    harness: "codex",
    kind: "api_key",
    value: "synthetic-value",
  });
  expect(count(START)).toBe(0);
});

const BOTH = ["claude", "codex"] as const;

it("with two harnesses a Harness radiogroup comes first and the kind list follows the choice", async () => {
  const { dialog } = renderSheet({ harnesses: BOTH });
  const group = await within(dialog).findByRole("radiogroup", { name: "Harness" });
  expect(within(group).getByRole("radio", { name: "Claude Code" })).toBeChecked();
  expect(within(dialog).getByRole("radio", { name: "Paste a token" })).toBeInTheDocument();
  await userEvent.click(within(group).getByRole("radio", { name: "Codex" }));
  expect(within(dialog).queryByRole("radio", { name: "Paste a token" })).toBeNull();
  const kinds = within(dialog).getByRole("group", { name: "Method" });
  expect(within(kinds).getAllByRole("radio")).toHaveLength(1);
  expect(within(kinds).getByRole("radio", { name: /^API key/ })).toBeChecked();
  expect(within(dialog).getByText("Recommended for large fleets")).toBeInTheDocument();
});

it("changing the harness clears a typed key, so one provider's key is never submitted to the other", async () => {
  const { dialog } = renderSheet({ harnesses: BOTH });
  await within(dialog).findByRole("radiogroup", { name: "Harness" });
  await userEvent.click(within(dialog).getByRole("radio", { name: "Paste an API key" }));
  fireEvent.change(within(dialog).getByLabelText("Key"), {
    target: { value: "sk-ant-api03-typed" },
  });
  await userEvent.click(await within(dialog).findByRole("radio", { name: "Codex" }));
  expect(within(dialog).getByLabelText("Key")).toHaveValue("");
  await userEvent.click(within(dialog).getByRole("radio", { name: "Claude Code" }));
  await userEvent.click(within(dialog).getByRole("radio", { name: "Paste an API key" }));
  expect(within(dialog).getByLabelText("Key")).toHaveValue("");
});

it("saving a Codex key posts harness codex and kind api_key", async () => {
  routes[CREATE] = () =>
    ok({ credential: cred({ name: "oai", harness: "codex", kind: "api_key" }) }, 201);
  const { dialog, onDone } = renderSheet({ harnesses: BOTH });
  await userEvent.click(await within(dialog).findByRole("radio", { name: "Codex" }));
  await userEvent.type(within(dialog).getByRole("textbox", { name: "Name" }), "oai");
  fireEvent.change(within(dialog).getByLabelText("Key"), {
    target: { value: "sk-test-FAKE-0000" },
  });
  await userEvent.click(primary(dialog));
  await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
  expect(bodyOf(CREATE)).toEqual({
    name: "oai",
    harness: "codex",
    kind: "api_key",
    value: "sk-test-FAKE-0000",
  });
});

it("with pick, nothing is asked for until the harness list lands", async () => {
  const gate = deferred();
  routes["GET /api/harnesses"] = () => gate.promise;
  const { dialog } = renderSheet({ harnesses: ["claude", "codex"] });
  expect(await within(dialog).findByLabelText("Loading harnesses")).toBeInTheDocument();
  expect(within(dialog).queryByText("Method")).toBeNull();
  expect(within(dialog).queryByRole("radio")).toBeNull();
  gate.resolve(ok({ harnesses: harnessesBothBody.harnesses }));
  expect(await within(dialog).findByText("Method")).toBeInTheDocument();
  expect(within(dialog).queryByLabelText("Loading harnesses")).toBeNull();
});

it("with one installed harness the harness is a read-only line, not a radiogroup", async () => {
  const { dialog } = renderSheet({ harnesses: ["codex"] });
  expect(await within(dialog).findByText("Harness · Codex")).toBeInTheDocument();
  expect(within(dialog).queryByRole("radiogroup", { name: "Harness" })).toBeNull();
  expect(within(dialog).getByText("Recommended for large fleets")).toBeInTheDocument();
});

it("Codex offers Sign in with ChatGPT first and preselected, then API key, with no footer primary", async () => {
  routes["GET /api/codex-sign-in"] = () => ok({ available: true, attempt: null });
  const { dialog } = renderSheet({ harnesses: ["codex"] });
  const method = await within(dialog).findByRole("radio", { name: /Sign in with ChatGPT/ });
  expect(
    within(dialog)
      .getAllByRole("radio")
      .map((r) => r.id),
  ).toEqual(["credential-method-chatgpt", "credential-method-api_key"]);
  // The help sits on the Method entry itself, and nothing calls the sign-in untested.
  expect(
    within(dialog).getByText(
      "Device sign-in is a ChatGPT beta: enable it in ChatGPT's security settings first.",
    ),
  ).toBeInTheDocument();
  expect(within(dialog).queryByText(/untested/i)).toBeNull();
  expect(method).toBeChecked();
  expect(await within(dialog).findByRole("button", { name: "Start sign-in" })).toBeVisible();
  // The panel doesn't repeat the beta step the Method hint states.
  expect(within(dialog).getAllByText(/Device sign-in is (a ChatGPT )?beta/)).toHaveLength(1);
  expect(primary(dialog)).toBeNull();
});

it("while a ChatGPT sign-in is live Name, Harness and Method are locked, with the lock described", async () => {
  routes["GET /api/codex-sign-in"] = () => ok({ available: true, attempt: null });
  routes["POST /api/codex-sign-in"] = () =>
    ok({
      attempt: {
        attemptId: "c1",
        state: "awaiting_approval",
        verificationUrl: "https://auth.openai.com/codex/device",
        userCode: "ABCD-EFGH5",
        purpose: "create",
        name: "gpt",
      },
    });
  routes["POST /api/codex-sign-in/wait"] = () => new Promise<Response>(() => {});
  routes["DELETE /api/codex-sign-in/c1"] = () => ok(null, 204);
  const { dialog } = renderSheet({ harnesses: BOTH });
  await userEvent.click(await within(dialog).findByRole("radio", { name: "Codex" }));
  await userEvent.type(within(dialog).getByRole("textbox", { name: "Name" }), "gpt");
  await userEvent.click(await within(dialog).findByRole("radio", { name: /Sign in with ChatGPT/ }));
  await userEvent.click(await within(dialog).findByRole("button", { name: "Start sign-in" }));
  const note = await within(dialog).findByText("Locked while a sign-in is in progress");
  const name = within(dialog).getByRole("textbox", { name: "Name" });
  expect(name).toHaveAttribute("aria-describedby", note.id);
  expect(name).toHaveAttribute("aria-disabled", "true");
  // The chosen harness card stays focusable (aria-disabled) so the lock note is reachable; the rest are disabled.
  for (const r of within(dialog).getAllByRole("radio"))
    expect(r.hasAttribute("disabled") || r.getAttribute("aria-disabled") === "true").toBe(true);
  expect(within(dialog).getByRole("radiogroup", { name: "Harness" })).toHaveAttribute(
    "aria-describedby",
    note.id,
  );
});

it("the Add credential sheet offers every installed harness", async () => {
  routes["GET /api/harnesses"] = () => ok(harnessesBothBody);
  routes["GET /api/credentials"] = () => ok({ credentials: [] });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <Sheet open onOpenChange={() => {}}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>Add credential</SheetTitle>
          </SheetHeader>
          <AddCredentialSheet spec={{ kind: "add-credential" }} sheetId={1} close={vi.fn()} />
        </SheetContent>
      </Sheet>
    </QueryClientProvider>,
  );
  const group = await screen.findByRole("radiogroup", { name: "Harness" });
  expect(
    within(group)
      .getAllByRole("radio")
      .map((r) => r.textContent),
  ).toEqual([expect.stringContaining("Claude Code"), expect.stringContaining("Codex")]);
});

it("while a ChatGPT sign-in is waiting the embedded form has exactly one Cancel, the panel's; the footer's returns after cancelling", async () => {
  routes["GET /api/codex-sign-in"] = () => ok({ available: true, attempt: null });
  routes["POST /api/codex-sign-in"] = () =>
    ok({
      attempt: {
        attemptId: "c1",
        state: "awaiting_approval",
        verificationUrl: "https://auth.openai.com/codex/device",
        userCode: "ABCD-EFGH5",
        purpose: "create",
        name: "gpt",
      },
    });
  routes["POST /api/codex-sign-in/wait"] = () => new Promise<Response>(() => {});
  routes["DELETE /api/codex-sign-in/c1"] = () => ok(null, 204);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <AddCredentialForm
        frame="embedded"
        existing={[]}
        embed={{
          id: "e1",
          focusOnOpen: false,
          onDirty: () => {},
          start: { name: "gpt", method: "chatgpt" },
          save: () => {},
        }}
        harness={{ id: "codex", credentialKinds: ["api_key"] }}
        onDone={vi.fn()}
        onCancel={vi.fn()}
      />
    </QueryClientProvider>,
  );
  const group = await screen.findByRole("group");
  expect(within(group).getAllByRole("button", { name: "Cancel" })).toHaveLength(1);
  await userEvent.click(await within(group).findByRole("button", { name: "Start sign-in" }));
  await within(group).findByText("Locked while a sign-in is in progress");
  expect(within(group).getAllByRole("button", { name: "Cancel" })).toHaveLength(1);
  await userEvent.click(within(group).getByRole("button", { name: "Cancel" }));
  await within(group).findByRole("button", { name: "Start sign-in" });
  expect(within(group).getAllByRole("button", { name: "Cancel" })).toHaveLength(1);
  expect(within(group).queryByText("Locked while a sign-in is in progress")).toBeNull();
});

describe("onboarding's props: pasteOnly, initialName, submitLabel, autoFocus", () => {
  function renderInline(props: Partial<Parameters<typeof AddCredentialForm>[0]> = {}) {
    const onDone = vi.fn();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <AddCredentialForm
          frame="inline"
          existing={[]}
          pasteOnly
          initialName="alice-key"
          submitLabel="Connect"
          onDone={onDone}
          onCancel={vi.fn()}
          {...props}
        />
      </QueryClientProvider>,
    );
    return { onDone };
  }

  it("offers only the paste Methods, starts from the given Name and submits under the given label", async () => {
    routes[CREATE] = () => ok({ credential: cred({ name: "alice-key", expiresAt: null }) }, 201);
    const { onDone } = renderInline();
    const form = screen.getByRole("form", { name: "Add credential" });
    await waitFor(() => expect(radio(form, "Paste a token")).toBeChecked());
    expect(
      within(form)
        .getAllByRole("radio")
        .map((r) => r.getAttribute("value")),
    ).toEqual(["paste_token", "api_key"]);
    expect(within(form).getByLabelText("Name")).toHaveValue("alice-key");
    await userEvent.type(within(form).getByLabelText("Token"), "sk-ant-oat01-SYNTHETIC");
    await userEvent.click(within(form).getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(bodyOf(CREATE)).toMatchObject({ name: "alice-key", kind: "oauth_token" });
    expect(count(START)).toBe(0);
  });

  it.each([
    [true, "the Name field"],
    [false, "what had it before (the host's page)"],
  ])("autoFocus %s: on open, focus goes to %s", async (autoFocus) => {
    const before = document.createElement("button");
    document.body.append(before);
    before.focus();
    renderInline({ autoFocus });
    const name = screen.getByLabelText("Name");
    if (autoFocus) await waitFor(() => expect(name).toHaveFocus());
    else {
      await new Promise((r) => setTimeout(r, 50));
      expect(before).toHaveFocus();
    }
    before.remove();
  });
});

describe("Antigravity", () => {
  const ANTIGRAVITY = { id: "antigravity", credentialKinds: ["google", "api_key"] } as const;
  function renderAgy(onDone = vi.fn()) {
    routes["GET /api/agy-sign-in"] = () => ok({ available: true, attempt: { state: "idle" } });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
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
    return { form: screen.getByRole("form", { name: "Add credential" }), onDone };
  }

  it("Antigravity's add form preselects Sign in with Google; API key is second with its hint", async () => {
    const { form } = renderAgy();
    const google = await within(form).findByRole("radio", { name: /Sign in with Google/ });
    expect(
      within(form)
        .getAllByRole("radio")
        .map((r) => r.id),
    ).toEqual(["credential-method-google", "credential-method-api_key"]);
    expect(google).toBeChecked();
    // The Google method's muted hint: what it runs, the consent note and the free plan; the key's hint is its own.
    expect(
      within(form).getByText(
        "(runs Antigravity) Only your agents can use this account. Google's terms don't allow sharing one person's plan. The free plan works.",
      ),
    ).toBeInTheDocument();
    expect(within(form).getByRole("radio", { name: /Paste an API key/ })).toBeInTheDocument();
    expect(within(form).getByText("From Google AI Studio")).toBeInTheDocument();
    // The account names the credential: no Name to fill in.
    expect(within(form).queryByLabelText("Name")).toBeNull();
    expect(primary(form)).toHaveTextContent("Start sign-in");
  });

  it("no Preview or beta badge on the Google method", async () => {
    const { form } = renderAgy();
    await within(form).findByRole("radio", { name: /Sign in with Google/ });
    expect(within(form).queryByText(/preview|beta|untested/i)).toBeNull();
  });

  it("a key not starting with AIza warns but saves", async () => {
    routes[CREATE] = () =>
      ok(
        {
          credential: cred({
            name: "gem",
            harness: "antigravity",
            kind: "api_key",
            expiresAt: null,
          }),
        },
        201,
      );
    const { form, onDone } = renderAgy();
    await userEvent.click(await within(form).findByRole("radio", { name: /Paste an API key/ }));
    await userEvent.type(within(form).getByLabelText("Name"), "gem");
    const key = within(form).getByLabelText("Key");
    // A start that could still become a Gemini key isn't warned about.
    await userEvent.type(key, "AIz");
    expect(within(form).queryByText("This doesn't look like a Gemini API key.")).toBeNull();
    await userEvent.clear(key);
    await userEvent.type(key, "sk-SYNTHETIC");
    expect(key).toHaveAccessibleDescription(/This doesn't look like a Gemini API key\./);
    expect(key).not.toHaveAttribute("aria-invalid");
    // Masked, with the reveal eye.
    expect(key).toHaveAttribute("type", "password");
    expect(within(form).getByRole("button", { name: /show/i })).toBeInTheDocument();
    fireEvent.click(primary(form));
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(bodyOf(CREATE)).toEqual({
      name: "gem",
      harness: "antigravity",
      kind: "api_key",
      value: "sk-SYNTHETIC",
    });
  });

  it("a Gemini-shaped key gets no warning", async () => {
    const { form } = renderAgy();
    await userEvent.click(await within(form).findByRole("radio", { name: /Paste an API key/ }));
    const key = within(form).getByLabelText("Key");
    await userEvent.type(key, "AIzaSYNTHETIC");
    expect(within(form).queryByText("This doesn't look like a Gemini API key.")).toBeNull();
  });
});
