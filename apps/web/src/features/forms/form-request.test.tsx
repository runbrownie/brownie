import {
  type AgentSummary,
  answerBodySchema,
  declineBodySchema,
  type FormPickerFeed,
  type FormRequestView,
  type VisiblePrincipalItem,
} from "@brownie/shared";
import { type QueryClient, QueryClientProvider, useInfiniteQuery } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { chatQueryOptions } from "@/features/chat/api";
import { principalsQueryOptions } from "@/features/principals/api";
import { createQueryClient } from "@/lib/query-client";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { type Handler, json, type MockApi, mockApi, validBody } from "@/test/mock-api";
import { agentSummary } from "@/test/session-fixtures";
import { FormRequest } from "./form-request";

const DEV_REF = "k7x2m9qd";
const CTO_REF = "c7c7c7c7";
const TEMP_REF = "t5t5t5t5";
const principal = (
  ref: string,
  handle: string,
  state: VisiblePrincipalItem["state"] = "live",
): VisiblePrincipalItem => ({
  id: `id-${ref}`,
  ref,
  handle,
  kind: "agent",
  name: handle,
  state,
  avatar: { avatarVersion: null, color: null },
});
const PRINCIPALS = [
  principal(DEV_REF, "dev"),
  principal(CTO_REF, "cto"),
  principal("b8b8b8b8", "builder"),
  principal("e9e9e9e9", "ops"),
  principal(TEMP_REF, "temp", "archived"),
];

const today = (h: number, m: number) => {
  const d = new Date();
  d.setHours(h, m, 0, 0);
  return d.toISOString();
};

type Field = FormRequestView["fields"][number];
const text = (name: string, label: string, o: Partial<Field> = {}): Field =>
  ({ name, label, type: "text", required: true, ...o }) as Field;
const secret = (name: string, label: string, o: Partial<Field> = {}): Field =>
  ({ name, label, type: "secret", required: true, ...o }) as Field;
const choice = (name: string, label: string, options: string[], o: Partial<Field> = {}): Field =>
  ({ name, label, type: "choice", required: true, options, ...o }) as Field;

const request = (fields: Field[], o: Partial<FormRequestView> = {}): FormRequestView => ({
  id: "fr1",
  kind: "form",
  capability: null,
  outcome: null,
  blocker: null,
  title: "Release setup",
  reason: "To prepare the v2 release",
  fields,
  state: "open",
  answers: null,
  declineNote: null,
  createdAt: today(11, 51),
  resolvedAt: null,
  resolvedBy: null,
  deleting: null,
  ...o,
});

const GH = secret("GH_TOKEN", "GitHub token");
const NO_SECRETS: FormPickerFeed = {
  secrets: [],
  fields: {
    GH_TOKEN: { newValueKey: "gh-token", replaces: false, preselect: null, grantedAs: {} },
  },
};
const MATCHING: FormPickerFeed = {
  secrets: [{ key: "gh-token", displayName: "GitHub token", usedBy: 2 }],
  fields: {
    GH_TOKEN: { newValueKey: "gh-token", replaces: true, preselect: "gh-token", grantedAs: {} },
  },
};

const CANARY = "s3cr3t-canary-value";
const notOpen = (state: string, resolvedAt: string) =>
  json(
    { error: { code: "not_open", message: "This request is no longer open.", state, resolvedAt } },
    409,
  );
const resolved = (r: FormRequestView, o: Partial<FormRequestView>) =>
  json({ request: { ...r, agentRef: DEV_REF, ...o } });

let api: MockApi;
let qc: QueryClient;
beforeEach(() => {
  // The native masked textarea (B2.1); the fallback is that component's own concern.
  vi.stubGlobal("CSS", { supports: () => true });
  fakeMatchMedia.install(false);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup(
  r: FormRequestView,
  {
    feed = NO_SECRETS as FormPickerFeed | (() => Response),
    routes = {} as Record<string, Handler>,
    place = "chat" as "chat" | "inbox",
    chatOpen = false,
    agents = undefined as AgentSummary[] | undefined,
  } = {},
) {
  api = mockApi({
    "GET /api/principals": () => json({ principals: PRINCIPALS }),
    "GET /api/principals?": () => json({ principals: PRINCIPALS }),
    "GET /api/form-requests/fr1/secrets": typeof feed === "function" ? feed : () => json(feed),
    "GET /api/form-requests/fr1": () => json({ request: { ...r, agentRef: DEV_REF } }),
    ...routes,
  });
  qc = createQueryClient({ queries: { retry: false } });
  if (agents) qc.setQueryData(["agents", "exclude"], agents);
  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <FormRequest request={r} agentRef={DEV_REF} place={place} />
          {chatOpen && <OpenChat />}
        </TooltipProvider>
      </QueryClientProvider>
    ),
  });
  const stub = (path: string) =>
    createRoute({ getParentRoute: () => root, path, component: () => null });
  const router = createRouter({
    routeTree: root.addChildren([stub("/settings/secrets"), stub("/agents/$ref/chat")]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  render(<RouterProvider router={router} />);
  return userEvent.setup();
}

/** The requester's chat on screen elsewhere (the Inbox pane's card beside an open chat). */
function OpenChat() {
  useInfiniteQuery(chatQueryOptions(DEV_REF));
  return null;
}
const chatGets = () => api.calls.filter((c) => c.url.startsWith(`/api/agents/${DEV_REF}/chat`));

const posts = (suffix: string) =>
  api.calls.filter((c) => c.method === "POST" && c.url.endsWith(suffix));
/** The note line a control's aria-describedby names. */
const noteOf = (el: HTMLElement) => {
  const ids = el.getAttribute("aria-describedby")?.split(" ") ?? [];
  return ids.map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
};

test("a text field labelled 'Deploy password' shows the guard and Submit still works", async () => {
  const r = request([text("deploy_password", "Deploy password")]);
  const user = setup(r, {
    routes: {
      "POST /api/form-requests/fr1/answer": validBody(answerBodySchema, () =>
        resolved(r, {
          state: "answered",
          answers: { deploy_password: { value: "hunter2" } },
          resolvedAt: today(11, 53),
        }),
      ),
    },
  });
  const field = await screen.findByRole("textbox", { name: "Deploy password" });
  expect(noteOf(field)).toContain("This looks like a secret but will be shown to the agent.");
  await user.type(field, "hunter2");
  await user.click(screen.getByRole("button", { name: "Submit" }));
  await screen.findByRole("group", { name: /Answered Release setup/ });
  expect(posts("/answer")[0]?.body).toEqual({
    answers: { deploy_password: { value: "hunter2" } },
  });
});

test("with matching secrets, 'Use an existing secret' is selected with it preselected, and the note names @dev, the secret and GH_TOKEN", async () => {
  setup(request([GH]), { feed: MATCHING });
  const existing = await screen.findByRole("radio", { name: "Use an existing secret" });
  expect(existing).toBeChecked();
  const picker = screen.getByRole("combobox", { name: "GitHub token" });
  expect(picker).toHaveTextContent("GitHub token");
  await waitFor(() =>
    expect(noteOf(picker)).toMatch(
      /@dev.* gets GitHub token as GH_TOKEN until you revoke it, and restarts to use it\./,
    ),
  );
});

test("switching to 'Enter a new value' clears the field and shows 'Replaces the current value; agents using it restart.' when replaces", async () => {
  const user = setup(request([GH]), { feed: MATCHING });
  await user.click(await screen.findByRole("radio", { name: "Enter a new value" }));
  const field = screen.getByLabelText("GitHub token");
  await user.type(field, "half-typed");
  await user.click(screen.getByRole("radio", { name: "Use an existing secret" }));
  await user.click(screen.getByRole("radio", { name: "Enter a new value" }));
  const again = screen.getByLabelText("GitHub token");
  expect(again).toHaveValue("");
  expect(noteOf(again)).toMatch(/^Replaces the current value; agents using it restart\./);
});

test("a required empty secret says 'Enter a value.' on submit and focuses it", async () => {
  const user = setup(request([text("region", "Region"), GH]));
  await user.type(await screen.findByRole("textbox", { name: "Region" }), "eu");
  await user.click(screen.getByRole("button", { name: "Submit" }));
  const field = screen.getByLabelText("GitHub token");
  expect(noteOf(field)).toContain("Enter a value.");
  expect(field).toHaveAttribute("aria-invalid", "true");
  expect(field).toHaveFocus();
  expect(posts("/answer")).toHaveLength(0);
});

test.each([
  ["all-secret forms say Provide", [GH], "Provide"],
  ["a form with a text field says Submit", [text("region", "Region"), GH], "Submit"],
])("%s", async (_, fields, label) => {
  setup(request(fields));
  expect(await screen.findByRole("button", { name: label })).toHaveAttribute("type", "submit");
});

test.each([
  ["Esc", (user: ReturnType<typeof userEvent.setup>) => user.keyboard("{Escape}")],
  [
    "Cancel",
    (user: ReturnType<typeof userEvent.setup>) =>
      user.click(screen.getByRole("button", { name: "Cancel" })),
  ],
])("Decline expands to a note with Decline and Cancel, and %s cancels", async (_, cancel) => {
  const user = setup(request([text("region", "Region")]));
  await user.click(await screen.findByRole("button", { name: "Decline" }));
  const note = screen.getByRole("textbox", { name: "Tell @dev why Optional" });
  expect(note).toHaveFocus();
  expect(noteOf(note)).toContain("@dev will see this.");
  expect(screen.getByRole("button", { name: "Decline" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Submit" })).toBeNull();
  await cancel(user);
  expect(screen.queryByRole("textbox", { name: "Tell @dev why Optional" })).toBeNull();
  expect(screen.getByRole("button", { name: "Decline" })).toHaveFocus();
  expect(screen.getByRole("button", { name: "Submit" })).toBeInTheDocument();
  expect(posts("/decline")).toHaveLength(0);
});

test("a 409 declined shows 'Already declined at 11:54.' and discards input", async () => {
  const r = request([text("region", "Region")]);
  const user = setup(r, {
    routes: { "POST /api/form-requests/fr1/answer": () => notOpen("declined", today(11, 54)) },
  });
  await user.type(await screen.findByRole("textbox", { name: "Region" }), "typed-answer");
  await user.click(screen.getByRole("button", { name: "Submit" }));
  expect(await screen.findByText("Already declined at 11:54.")).toBeInTheDocument();
  // Our own send learned it: focus moves to the resolved entry.
  expect(screen.getByRole("group", { name: /Declined Release setup · 11:54/ })).toHaveFocus();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(document.body.innerHTML).not.toContain("typed-answer");
});

test("after submit, the answered entry shows text answers verbatim and 'Provided' for the secret, and no value is in the DOM", async () => {
  const r = request([text("region", "Region"), GH]);
  const user = setup(r, {
    routes: {
      "POST /api/form-requests/fr1/answer": validBody(answerBodySchema, () =>
        resolved(r, {
          state: "answered",
          answers: { region: { value: "eu-west-1" }, GH_TOKEN: { provided: true } },
          resolvedAt: today(11, 53),
        }),
      ),
    },
  });
  await user.type(await screen.findByRole("textbox", { name: "Region" }), "eu-west-1");
  await user.type(screen.getByLabelText("GitHub token"), CANARY);
  await user.click(screen.getByRole("button", { name: "Submit" }));
  const entry = await screen.findByRole("group", { name: /Answered Release setup/ });
  expect(within(entry).getByText("eu-west-1")).toBeInTheDocument();
  expect(within(entry).getByText("Provided")).toBeInTheDocument();
  expect(entry).not.toHaveTextContent("🔒");
  expect(entry).toHaveFocus();
  expect(screen.getByRole("status")).toHaveTextContent("Answered");
  expect(posts("/answer")[0]?.body).toEqual({
    answers: {
      region: { value: "eu-west-1" },
      GH_TOKEN: { secret: { mode: "new", value: CANARY } },
    },
  });
  expect(document.body.innerHTML).not.toContain(CANARY);
});

test("after submit, no typed value is in the query client's caches", async () => {
  const r = request([text("region", "Region"), GH]);
  const user = setup(r, {
    routes: {
      "POST /api/form-requests/fr1/answer": () =>
        resolved(r, {
          state: "answered",
          answers: { region: { value: "eu" }, GH_TOKEN: { provided: true } },
          resolvedAt: today(11, 53),
        }),
    },
  });
  await user.type(await screen.findByRole("textbox", { name: "Region" }), "eu");
  await user.type(screen.getByLabelText("GitHub token"), CANARY);
  await user.click(screen.getByRole("button", { name: "Submit" }));
  await screen.findByRole("group", { name: /Answered/ });
  const cached = JSON.stringify([
    qc
      .getQueryCache()
      .getAll()
      .map((q) => q.state),
    qc
      .getMutationCache()
      .getAll()
      .map((m) => m.state),
  ]);
  expect(cached).not.toContain(CANARY);
});

test("a choice of up to four options is a radio group with nothing picked unless the agent's default says so, and a required one must be picked", async () => {
  const r = request([
    choice("env", "Environment", ["staging", "production"]),
    choice("size", "Size", ["s", "m", "l"], { default: "m" }),
  ]);
  const user = setup(r, {
    routes: {
      "POST /api/form-requests/fr1/answer": validBody(answerBodySchema, () =>
        resolved(r, { state: "answered", answers: {}, resolvedAt: today(11, 53) }),
      ),
    },
  });
  const env = await screen.findByRole("radiogroup", { name: "Environment" });
  for (const r of within(env).getAllByRole("radio")) expect(r).not.toBeChecked();
  expect(screen.getByRole("radio", { name: "m" })).toBeChecked();
  await user.click(screen.getByRole("button", { name: "Submit" }));
  expect(noteOf(env)).toContain("Required.");
  expect(within(env).getByRole("radio", { name: "staging" })).toHaveFocus();
  expect(posts("/answer")).toHaveLength(0);
  await user.click(screen.getByRole("radio", { name: "production" }));
  await user.click(screen.getByRole("button", { name: "Submit" }));
  await waitFor(() => expect(posts("/answer")).toHaveLength(1));
  expect(posts("/answer")[0]?.body).toEqual({
    answers: { env: { value: "production" }, size: { value: "m" } },
  });
});

test("a text field is one line and Enter in it submits; in a secret, Shift+Enter adds a line and Enter submits", async () => {
  const r = request([text("region", "Region"), GH]);
  const user = setup(r, {
    routes: {
      "POST /api/form-requests/fr1/answer": () =>
        resolved(r, {
          state: "answered",
          answers: { region: { value: "eu" }, GH_TOKEN: { provided: true } },
          resolvedAt: today(11, 53),
        }),
    },
  });
  const region = await screen.findByRole("textbox", { name: "Region" });
  expect(region.tagName).toBe("INPUT");
  // Enter with the secret still empty is a submit that finds it missing.
  await user.type(region, "eu{Enter}");
  expect(noteOf(screen.getByLabelText("GitHub token"))).toContain("Enter a value.");
  const field = screen.getByLabelText("GitHub token");
  await user.type(field, "line1{Shift>}{Enter}{/Shift}line2");
  expect(field).toHaveValue("line1\nline2");
  expect(posts("/answer")).toHaveLength(0);
  await user.keyboard("{Enter}");
  await waitFor(() => expect(posts("/answer")).toHaveLength(1));
  expect(posts("/answer")[0]?.body).toMatchObject({
    answers: { GH_TOKEN: { secret: { mode: "new", value: "line1\nline2" } } },
  });
});

// Call 8: on touch, Enter in a text field moves to the next field of any type (the keyboard's Next) and sends only from
// the form's last field; with a mouse it sends.
test("on a coarse pointer, Enter in a text field moves to the next field and the form's last field sends", async () => {
  fakeMatchMedia.install(false, { coarse: true });
  const r = request([text("branch", "Branch"), text("region", "Region")]);
  const user = setup(r, {
    routes: {
      "POST /api/form-requests/fr1/answer": () =>
        resolved(r, {
          state: "answered",
          answers: { branch: { value: "main" }, region: { value: "eu" } },
          resolvedAt: today(11, 53),
        }),
    },
  });
  const branch = await screen.findByRole("textbox", { name: "Branch" });
  const region = screen.getByRole("textbox", { name: "Region" });
  expect(branch).toHaveAttribute("enterkeyhint", "next");
  expect(region).toHaveAttribute("enterkeyhint", "send");
  await user.type(branch, "main{Enter}");
  expect(region).toHaveFocus();
  expect(posts("/answer")).toHaveLength(0);
  await user.type(region, "eu{Enter}");
  await waitFor(() => expect(posts("/answer")).toHaveLength(1));
});

test("on a coarse pointer, Enter in a text field before an optional secret moves to the secret and doesn't send", async () => {
  fakeMatchMedia.install(false, { coarse: true });
  const r = request([
    text("region", "Region"),
    secret("GH_TOKEN", "GitHub token", { required: false }),
  ]);
  const user = setup(r);
  const region = await screen.findByRole("textbox", { name: "Region" });
  expect(region).toHaveAttribute("enterkeyhint", "next");
  await user.type(region, "eu{Enter}");
  const field = screen.getByRole("textbox", { name: /GitHub token/ });
  expect(field).toHaveFocus();
  // In a secret, Enter on touch still adds a line.
  await user.type(field, "a{Enter}b");
  expect(field).toHaveValue("a\nb");
  expect(posts("/answer")).toHaveLength(0);
});

test("on a fine pointer, Enter in any text field sends", async () => {
  const r = request([text("branch", "Branch"), text("region", "Region")]);
  const user = setup(r, {
    routes: {
      "POST /api/form-requests/fr1/answer": () =>
        resolved(r, {
          state: "answered",
          answers: { branch: { value: "main" }, region: { value: "eu" } },
          resolvedAt: today(11, 53),
        }),
    },
  });
  const branch = await screen.findByRole("textbox", { name: "Branch" });
  expect(branch).toHaveAttribute("enterkeyhint", "send");
  expect(screen.getByRole("textbox", { name: "Region" })).toHaveAttribute("enterkeyhint", "send");
  await user.type(screen.getByRole("textbox", { name: "Region" }), "eu");
  await user.type(branch, "main{Enter}");
  await waitFor(() => expect(posts("/answer")).toHaveLength(1));
});

test.each([
  ["coarse", true],
  ["fine", false],
])("on a %s pointer, an Enter that confirms an IME composition does nothing", async (_, coarse) => {
  fakeMatchMedia.install(false, { coarse });
  setup(request([text("branch", "Branch"), text("region", "Region")]));
  const branch = await screen.findByRole("textbox", { name: "Branch" });
  branch.focus();
  fireEvent.change(branch, { target: { value: "東京" } });
  fireEvent.keyDown(branch, { key: "Enter", isComposing: true });
  fireEvent.keyDown(branch, { key: "Enter", keyCode: 229 });
  expect(branch).toHaveFocus();
  expect(screen.queryByText("Required.")).toBeNull();
  expect(posts("/answer")).toHaveLength(0);
  // The same Enter once composing ends acts.
  fireEvent.keyDown(branch, { key: "Enter" });
  if (coarse) expect(screen.getByRole("textbox", { name: "Region" })).toHaveFocus();
  else expect(await screen.findByText("Required.")).toBeInTheDocument();
});

test("when the secrets list fails to load, the masked field shows with 'Couldn't load your secrets. Enter a new value instead.' and Retry brings the choice back", async () => {
  let fail = true;
  const user = setup(request([GH]), {
    feed: () => (fail ? json({ error: { code: "boom", message: "x" } }, 500) : json(MATCHING)),
  });
  expect(
    await screen.findByText("Couldn't load your secrets. Enter a new value instead."),
  ).toBeInTheDocument();
  expect(screen.getByLabelText("GitHub token").tagName).toBe("TEXTAREA");
  expect(screen.queryByRole("radio", { name: "Use an existing secret" })).toBeNull();
  fail = false;
  await user.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByRole("radio", { name: "Use an existing secret" })).toBeChecked();
  expect(screen.queryByText("Couldn't load your secrets. Enter a new value instead.")).toBeNull();
});

test("with no secrets yet, only the masked field shows and the note says where a new value goes", async () => {
  setup(request([GH]));
  const field = await screen.findByLabelText("GitHub token");
  await waitFor(() =>
    expect(noteOf(field)).toMatch(
      /^Stored encrypted\. @dev.* gets it as GH_TOKEN until you revoke it, and restarts to use it\./,
    ),
  );
  expect(screen.queryByRole("radio", { name: "Use an existing secret" })).toBeNull();
});

const feedWith = (
  secrets: FormPickerFeed["secrets"],
  f: Partial<FormPickerFeed["fields"][string]>,
): FormPickerFeed => ({
  secrets,
  fields: {
    GH_TOKEN: { newValueKey: "gh-token", replaces: false, preselect: null, grantedAs: {}, ...f },
  },
});
const PROD = { key: "prod-db", displayName: "Prod database", usedBy: 1 };
const OLD = { key: "old-token", displayName: "Old token", usedBy: 1 };
const GHS = { key: "gh-token", displayName: "GitHub token", usedBy: 2 };

test.each([
  [
    "a secret preselected by its label is named in the note",
    GH,
    feedWith([PROD], { preselect: "prod-db" }),
    /@dev.* gets Prod database as GH_TOKEN until you revoke it, and restarts to use it\./,
  ],
  [
    "a receiver that already has it under that name: 'already has', nothing restarts",
    GH,
    feedWith([GHS], {
      replaces: true,
      preselect: "gh-token",
      grantedAs: { "gh-token": "GH_TOKEN" },
    }),
    /^@dev.* already has GitHub token as GH_TOKEN\.$/,
  ],
  [
    "a receiver that maps the secret under another name: answering adds a second name",
    GH,
    feedWith([GHS], {
      replaces: true,
      preselect: "gh-token",
      grantedAs: { "gh-token": "GITHUB_TOKEN" },
    }),
    /^@dev.* already has GitHub token as GITHUB_TOKEN\. It also gets it as GH_TOKEN until you revoke it, and restarts to use it\.$/,
  ],
  [
    "a name that already gives the receiver another secret: answering replaces that",
    GH,
    feedWith([GHS, OLD], {
      replaces: true,
      preselect: "gh-token",
      grantedAs: { "old-token": "GH_TOKEN" },
    }),
    /restarts to use it\. @dev.*'s GH_TOKEN comes from Old token now; this replaces it\.$/,
  ],
  [
    "a receiver other than the requester: 'Asked by @dev for @cto.' leads",
    secret("GH_TOKEN", "GitHub token", { for: CTO_REF }),
    feedWith([], {}),
    /^Asked by @dev.* for @cto.*\. Stored encrypted\. @cto.* gets it as GH_TOKEN/,
  ],
])("%s", async (_, field, feed, note) => {
  setup(request([field]), { feed });
  await waitFor(() => {
    const control =
      screen.queryByRole("combobox", { name: "GitHub token" }) ??
      screen.getByLabelText("GitHub token");
    expect(noteOf(control)).toMatch(note);
  });
});

test.each([
  [
    "its only secret's receiver",
    [text("region", "Region"), secret("F_TOKEN", "Token", { for: CTO_REF })],
    "@cto",
    undefined,
  ],
  [
    "the receiver the principals list knows is archived, of two, when the server names none",
    [
      text("region", "Region"),
      secret("F_TOKEN", "Token", { for: CTO_REF }),
      secret("T_TOKEN", "Temp token", { for: TEMP_REF }),
    ],
    "@temp",
    undefined,
  ],
  [
    "the receiver the server names, even when the principals list says another is archived",
    [
      text("region", "Region"),
      secret("F_TOKEN", "Token", { for: CTO_REF }),
      secret("T_TOKEN", "Temp token", { for: TEMP_REF }),
    ],
    "@cto",
    CTO_REF,
  ],
])(
  "an answer refused because the receiver was archived names %s plainly, keeps text and clears the secret",
  async (_, fields, who, agent) => {
    const r = request(fields);
    const user = setup(r, {
      feed: { secrets: [], fields: {} },
      routes: {
        "POST /api/form-requests/fr1/answer": () =>
          json(
            {
              error: {
                code: "agent_archived",
                message: "Unarchive @cto to change it.",
                ...(agent ? { agent } : {}),
              },
            },
            409,
          ),
      },
    });
    await user.type(await screen.findByRole("textbox", { name: "Region" }), "eu");
    await user.type(screen.getByLabelText("Token"), CANARY);
    if (fields.length > 2) await user.type(screen.getByLabelText("Temp token"), CANARY);
    await user.click(screen.getByRole("button", { name: "Submit" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent?.replace(/,.*?(?= is archived)/, "")).toBe(
      `Couldn't send it: ${who} is archived. Restore it to answer, or decline.`,
    );
    expect(screen.queryByText("Unarchive @cto to change it.")).toBeNull();
    expect(screen.getByRole("textbox", { name: "Region" })).toHaveValue("eu");
    const field = screen.getByLabelText("Token");
    expect(field).toHaveValue("");
    expect(noteOf(field)).toContain("Enter it again.");
    expect(document.body.innerHTML).not.toContain(CANARY);
  },
);

test("a decline note is capped at 500 characters counted as the server counts them, and a note within it is sent as typed", async () => {
  const r = request([text("region", "Region")]);
  const user = setup(r, {
    routes: {
      "POST /api/form-requests/fr1/decline": validBody(declineBodySchema, (b) =>
        resolved(r, {
          state: "declined",
          declineNote: (b as { note?: string }).note ?? null,
          resolvedAt: today(11, 54),
        }),
      ),
    },
  });
  await user.click(await screen.findByRole("button", { name: "Decline" }));
  const note = screen.getByRole("textbox", { name: "Tell @dev why Optional" });
  // 499 letters and one emoji: 500 symbols but 501 UTF-16 units, which the server refuses.
  fireEvent.change(note, { target: { value: `${"a".repeat(499)}😀` } });
  await user.click(screen.getByRole("button", { name: "Decline" }));
  expect(noteOf(note)).toContain("At most 500 characters.");
  expect(posts("/decline")).toHaveLength(0);
  const within500 = ` ${"b".repeat(498)} `;
  fireEvent.change(note, { target: { value: within500 } });
  await user.keyboard("{Enter}");
  expect(await screen.findByRole("group", { name: /Declined Release setup/ })).toBeInTheDocument();
  expect(posts("/decline")[0]?.body).toEqual({ note: within500 });
});

test.each([
  ["inbox", true],
  ["chat", false],
] as const)(
  "in the %s, the first field takes focus on a fine pointer: %s",
  async (place, focused) => {
    setup(request([text("region", "Region")]), { place });
    const field = await screen.findByRole("textbox", { name: "Region" });
    if (focused) await waitFor(() => expect(field).toHaveFocus());
    else expect(field).not.toHaveFocus();
  },
);

test("on a coarse pointer the Inbox pane doesn't focus the first field", async () => {
  fakeMatchMedia.install(false, { coarse: true });
  setup(request([text("region", "Region")]), { place: "inbox" });
  expect(await screen.findByRole("textbox", { name: "Region" })).not.toHaveFocus();
});

const feedKey = ["form-request", "fr1", "secrets"];

test.each([
  ["the refetched feed has no secrets", feedWith([], {})],
  ["the preselected secret is gone from the refetched feed", feedWith([PROD], {})],
])(
  "a preselected secret falls back to a new value when %s, and the answer sends what was typed",
  async (_, next) => {
    let feed = MATCHING;
    const r = request([GH]);
    const user = setup(r, {
      feed: () => json(feed),
      routes: {
        "POST /api/form-requests/fr1/answer": validBody(answerBodySchema, () =>
          resolved(r, { state: "provided", answers: { GH_TOKEN: { provided: true } } }),
        ),
      },
    });
    expect(await screen.findByRole("combobox", { name: "GitHub token" })).toBeInTheDocument();
    feed = next;
    await act(() => qc.invalidateQueries({ queryKey: feedKey }));
    const field = await screen.findByLabelText("GitHub token", { selector: "textarea" });
    await user.type(field, CANARY);
    await user.click(screen.getByRole("button", { name: "Provide" }));
    await waitFor(() => expect(posts("/answer")).toHaveLength(1));
    expect(posts("/answer")[0]?.body).toEqual({
      answers: { GH_TOKEN: { secret: { mode: "new", value: CANARY } } },
    });
  },
);

const refused = (message: string, fields: Record<string, string>) => () =>
  json({ error: { code: "validation_error", message, fields } }, 400);

test("a 400 naming a field puts its line under that field, not above the buttons", async () => {
  const user = setup(request([text("region", "Region"), GH]), {
    feed: feedWith([GHS], { preselect: "gh-token" }),
    routes: {
      "POST /api/form-requests/fr1/answer": refused("That secret is gone.", {
        GH_TOKEN: "That secret is gone.",
      }),
    },
  });
  await user.type(await screen.findByRole("textbox", { name: "Region" }), "eu");
  await user.click(screen.getByRole("button", { name: "Submit" }));
  const picker = screen.getByRole("combobox", { name: "GitHub token" });
  await waitFor(() => expect(noteOf(picker)).toContain("That secret is gone."));
  expect(picker).toHaveFocus();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(noteOf(picker)).not.toContain("Enter it again.");
});

test.each([
  ["a top-level key", "Invalid answers.", { answers: "Expected an object." }, "Invalid answers."],
  ["no key", "Unknown field.", {}, "Unknown field."],
  [
    "a top-level key and no message",
    "",
    { answers: "Expected an object." },
    "Couldn't send it. Check the answers and try again.",
  ],
])("a 400 naming %s shows a line above the buttons", async (_, message, fields, line) => {
  const user = setup(request([text("region", "Region")]), {
    routes: { "POST /api/form-requests/fr1/answer": refused(message, fields) },
  });
  await user.type(await screen.findByRole("textbox", { name: "Region" }), "eu");
  await user.click(screen.getByRole("button", { name: "Submit" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(line);
  expect(screen.getByRole("textbox", { name: "Region" })).toHaveValue("eu");
});

test("text and secret answers over 10,000 characters say so on submit and nothing is sent", async () => {
  const user = setup(request([text("region", "Region"), GH]));
  const region = await screen.findByRole("textbox", { name: "Region" });
  expect(region).toHaveAttribute("maxLength", "10000");
  fireEvent.change(region, { target: { value: "a".repeat(10_001) } });
  fireEvent.change(screen.getByLabelText("GitHub token"), {
    target: { value: "b".repeat(10_001) },
  });
  await user.click(screen.getByRole("button", { name: "Submit" }));
  expect(noteOf(region)).toContain("At most 10,000 characters.");
  expect(noteOf(screen.getByLabelText("GitHub token"))).toContain("At most 10,000 characters.");
  expect(posts("/answer")).toHaveLength(0);
});

test("a failed send says 'Couldn't send it. Try again.', asks again only for the secret that was typed, and leaves no typed value in the caches", async () => {
  const r = request([
    text("region", "Region"),
    GH,
    secret("NPM_TOKEN", "npm token", { required: false }),
  ]);
  const user = setup(r, {
    feed: {
      secrets: [],
      fields: {
        GH_TOKEN: { newValueKey: "gh-token", replaces: false, preselect: null, grantedAs: {} },
        NPM_TOKEN: { newValueKey: "npm-token", replaces: false, preselect: null, grantedAs: {} },
      },
    },
    routes: {
      "POST /api/form-requests/fr1/answer": () =>
        json({ error: { code: "internal", message: "boom" } }, 500),
    },
  });
  await user.type(await screen.findByRole("textbox", { name: "Region" }), "eu");
  await user.type(screen.getByLabelText("GitHub token"), CANARY);
  await user.click(screen.getByRole("button", { name: "Submit" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't send it. Try again.");
  expect(noteOf(screen.getByLabelText("GitHub token"))).toContain("Enter it again.");
  const npm = screen.getByRole("textbox", { name: "npm token Optional" });
  expect(noteOf(npm)).not.toContain("Enter it again.");
  const cached = JSON.stringify([
    qc
      .getQueryCache()
      .getAll()
      .map((q) => q.state),
    qc
      .getMutationCache()
      .getAll()
      .map((m) => m.state),
  ]);
  expect(cached).not.toContain(CANARY);
  expect(document.body.innerHTML).not.toContain(CANARY);
});

test("a picker feed refused as no longer open shows the request's resolved line", async () => {
  setup(request([GH]), { feed: () => notOpen("expired", today(11, 55)) });
  expect(await screen.findByText("This request expired at 11:55.")).toBeInTheDocument();
  expect(screen.queryByLabelText("GitHub token")).toBeNull();
});

// Review M4: the feed learning it isn't the person acting, so focus stays where they were.
test("a picker feed refused as no longer open in the Inbox doesn't move focus to the resolved entry", async () => {
  setup(request([GH]), { feed: () => notOpen("expired", today(11, 55)), place: "inbox" });
  const entry = await screen.findByRole("group", { name: /Expired · Release setup/ });
  expect(entry).not.toHaveFocus();
});

// Call 2: every resolved state shows a time; an expired request's is when it expired (24 hours after it was made).
test.each([
  [
    "expired",
    { state: "expired" as const, resolvedAt: null },
    /^Expired · Release setup wasn't answered in time · .*11:51$/,
  ],
  [
    "withdrawn",
    { state: "withdrawn" as const, resolvedAt: today(12, 5) },
    /^Withdrawn · @dev.* no longer needs Release setup · 12:05$/,
  ],
])("the %s entry shows its time", async (_, o, line) => {
  setup(request([text("region", "Region")], o));
  const entry = await screen.findByRole("group", { name: /Expired|Withdrawn/ });
  await waitFor(() => expect(entry.querySelector("p")?.textContent).toMatch(line));
});

// Call 9: the Inbox pane isn't the chat, so its summary says "the chat"; the chat's card keeps "this chat".
test.each([
  ["chat", [text("region", "Region")], "Your answers go to @dev and stay in this chat."],
  ["inbox", [text("region", "Region")], "Your answers go to @dev and stay in the chat."],
  ["chat", [GH], "Secrets are stored encrypted and never appear in this chat."],
  ["inbox", [GH], "Secrets are stored encrypted and never appear in the chat."],
  [
    "inbox",
    [text("region", "Region"), GH],
    "Answers go to @dev and stay in the chat. Secrets are stored encrypted and never appear in it.",
  ],
] as const)("in the %s, the summary reads as expected", async (place, fields, line) => {
  setup(request([...fields]), { place });
  await screen.findByRole("button", { name: /Submit|Provide/ });
  const summary = [...document.querySelectorAll("form p")].find((p) =>
    /never appear|stay in/.test(p.textContent ?? ""),
  );
  await waitFor(() => expect(summary?.textContent?.replace(/@dev, dev/, "@dev")).toBe(line));
});

test("a decline that comes back 409 moves focus to the resolved entry", async () => {
  const r = request([text("region", "Region")]);
  const user = setup(r, {
    routes: { "POST /api/form-requests/fr1/decline": () => notOpen("answered", today(11, 54)) },
  });
  await user.click(await screen.findByRole("button", { name: "Decline" }));
  await user.click(screen.getByRole("button", { name: "Decline" }));
  expect(await screen.findByText("Already answered at 11:54.")).toBeInTheDocument();
  expect(screen.getByRole("group", { name: /Answered Release setup/ })).toHaveFocus();
});

// Review M5: a failed send hands focus back to the card, not to the page.
test.each([
  [
    "a failure naming no field returns focus to Submit",
    () => json({ error: { code: "internal", message: "boom" } }, 500),
    "Submit",
  ],
  [
    "a 400 naming a field focuses that field",
    () =>
      json(
        {
          error: {
            code: "invalid",
            message: "Check your answers.",
            fields: { region: "Not a region." },
          },
        },
        400,
      ),
    "Region",
  ],
])("%s", async (_, reply, focused) => {
  const user = setup(request([text("region", "Region")]), {
    routes: { "POST /api/form-requests/fr1/answer": reply },
  });
  await user.type(await screen.findByRole("textbox", { name: "Region" }), "eu{Enter}");
  await waitFor(() => expect(posts("/answer")).toHaveLength(1));
  // Re-query on every attempt: the card re-renders while it settles, so an element found
  // once can be a stale node by the time focus lands.
  await waitFor(() =>
    expect(
      focused === "Submit"
        ? screen.getByRole("button", { name: "Submit" })
        : screen.getByRole("textbox", { name: "Region" }),
    ).toHaveFocus(),
  );
});

test("Enter in the decline note sends it", async () => {
  const r = request([text("region", "Region")]);
  const user = setup(r, {
    routes: {
      "POST /api/form-requests/fr1/decline": () =>
        resolved(r, { state: "declined", declineNote: "busy", resolvedAt: today(11, 54) }),
    },
  });
  await user.click(await screen.findByRole("button", { name: "Decline" }));
  await user.type(screen.getByRole("textbox", { name: "Tell @dev why Optional" }), "busy{Enter}");
  expect(await screen.findByRole("group", { name: /Declined Release setup/ })).toBeInTheDocument();
  expect(posts("/decline")[0]?.body).toEqual({ note: "busy" });
});

test("while a decline is sending, Cancel and Esc do nothing", async () => {
  const r = request([text("region", "Region")]);
  let finish: (res: Response) => void = () => {};
  const user = setup(r, {
    routes: {
      "POST /api/form-requests/fr1/decline": () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    },
  });
  await user.click(await screen.findByRole("button", { name: "Decline" }));
  const note = screen.getByRole("textbox", { name: "Tell @dev why Optional" });
  await user.type(note, "busy{Enter}");
  await waitFor(() => expect(posts("/decline")).toHaveLength(1));
  await user.keyboard("{Escape}");
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.getByRole("textbox", { name: "Tell @dev why Optional" })).toBeInTheDocument();
  finish(resolved(r, { state: "declined", declineNote: "busy", resolvedAt: today(11, 54) }));
  expect(await screen.findByRole("group", { name: /Declined Release setup/ })).toBeInTheDocument();
});

test("in the Inbox, a secret first field takes focus on its own control and keeps it when the preselect swaps it for the picker", async () => {
  setup(request([GH, text("region", "Region")]), { place: "inbox", feed: MATCHING });
  const picker = await screen.findByRole("combobox", { name: "GitHub token" });
  await waitFor(() => expect(picker).toHaveFocus());
});

test("on a coarse pointer the card listens to the visual viewport once while mounted", async () => {
  fakeMatchMedia.install(false, { coarse: true });
  const vv = { addEventListener: vi.fn(), removeEventListener: vi.fn() };
  vi.stubGlobal("visualViewport", vv);
  const user = setup(request([text("region", "Region"), text("zone", "Zone")]));
  await user.click(await screen.findByRole("textbox", { name: "Region" }));
  await user.click(screen.getByRole("textbox", { name: "Zone" }));
  await user.click(screen.getByRole("textbox", { name: "Region" }));
  const added = vv.addEventListener.mock.calls.filter(([t]) => t === "resize");
  expect(added).toHaveLength(1);
  cleanup();
  expect(vv.removeEventListener).toHaveBeenCalledWith("resize", added[0]?.[1]);
});

// Chief of Staff spec §9.3 (B2.3): one request in two places. Answering or declining in one refreshes an open chat with
// the requester at once, so its card turns into the same resolved entry; a chat that isn't open is left alone.
test.each([
  ["answering", "Submit", "/answer", { state: "answered", answers: { branch: { value: "main" } } }],
  ["declining", "Decline", "/decline", { state: "declined" }],
] as const)("%s refreshes an open chat with the requester", async (_n, button, suffix, after) => {
  const r = request([text("branch", "Release branch")]);
  const user = setup(r, {
    place: "inbox",
    chatOpen: true,
    routes: {
      [`POST /api/form-requests/fr1${suffix}`]: () =>
        resolved(r, { ...after, resolvedAt: today(11, 53) }),
      [`GET /api/agents/${DEV_REF}/chat?`]: () =>
        json({ entries: [], nextCursor: null, newerCursor: null, working: null }),
    },
  });
  await waitFor(() => expect(chatGets()).toHaveLength(1));
  if (button === "Submit")
    await user.type(screen.getByRole("textbox", { name: "Release branch" }), "main");
  await user.click(screen.getByRole("button", { name: button }));
  if (button === "Decline")
    await user.click(await screen.findByRole("button", { name: "Decline" }));
  await waitFor(() => expect(posts(suffix)).toHaveLength(1));
  await waitFor(() => expect(chatGets()).toHaveLength(2));
});

// Design §10.2: after an answer with a secret, the entry says who restarts to use it, while they restart, for 10 minutes.
const BUILDER_REF = "b8b8b8b8";
const OPS_REF = "e9e9e9e9";
const HIDDEN_REF = "h0h0h0h0";
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const live = (ref: string, handle: string, o: Partial<AgentSummary> = {}) =>
  agentSummary({ ref, handle, status: "idle", restartPending: false, ...o });
const restarting = (ref: string, handle: string) => live(ref, handle, { restartPending: true });
/** The restart line's text (mentions read "@dev, dev"), or null when it isn't shown. */
const restartLine = () =>
  screen.queryByText(/restarting to use/)?.closest("p")?.textContent ?? null;
const provided = (fields: Field[], resolvedAt = minutesAgo(1)) =>
  request(fields, {
    state: fields.every((f) => f.type === "secret") ? "provided" : "answered",
    answers: Object.fromEntries(
      fields.map((f) => [f.name, f.type === "secret" ? { provided: true } : { value: "main" }]),
    ),
    resolvedAt,
  });

test("a provided secret says '@dev is restarting to use it' while the requester restarts", async () => {
  setup(provided([GH]), { agents: [restarting(DEV_REF, "dev")] });
  await waitFor(() => expect(restartLine()).toMatch(/^@dev.* is restarting to use it$/));
});

test.each([
  [
    "the requester and a 'for' agent",
    [GH, secret("CTO_TOKEN", "CTO token", { for: CTO_REF })],
    [restarting(DEV_REF, "dev"), restarting(CTO_REF, "cto")],
    /^@dev.* and @cto.* are restarting to use them$/,
  ],
  [
    "only the 'for' agent of an answered form, never another agent using a replaced value",
    [text("branch", "Branch"), secret("GH_TOKEN", "GitHub token", { for: CTO_REF })],
    [restarting(DEV_REF, "dev"), restarting(CTO_REF, "cto"), restarting(BUILDER_REF, "builder")],
    /^@cto.* is restarting to use it$/,
  ],
  [
    "more than two",
    [
      GH,
      secret("A", "A", { for: CTO_REF }),
      secret("B", "B", { for: BUILDER_REF }),
      secret("C", "C", { for: OPS_REF }),
    ],
    [
      restarting(DEV_REF, "dev"),
      restarting(CTO_REF, "cto"),
      restarting(BUILDER_REF, "builder"),
      live(OPS_REF, "ops", { status: "queued" }),
    ],
    /^@dev.*, @cto.* and 2 more are restarting to use them$/,
  ],
  [
    "one receiver of two secrets, as 'them'",
    [GH, secret("NPM_TOKEN", "npm token")],
    [restarting(DEV_REF, "dev")],
    /^@dev.* is restarting to use them$/,
  ],
])("the restart line names %s", async (_, fields, agents, line) => {
  setup(provided(fields), { agents });
  await waitFor(() => expect(restartLine()).toMatch(line));
});

test("a receiver drops from the line once it runs again, and the line goes with the last", async () => {
  setup(provided([GH, secret("CTO_TOKEN", "CTO token", { for: CTO_REF })]), {
    agents: [live(DEV_REF, "dev", { status: "queued" }), restarting(CTO_REF, "cto")],
  });
  await waitFor(() => expect(restartLine()).toMatch(/are restarting to use them$/));
  act(() =>
    qc.setQueryData(
      ["agents", "exclude"],
      [live(DEV_REF, "dev", { status: "working" }), restarting(CTO_REF, "cto")],
    ),
  );
  // Two secrets were provided: "them", whoever is left restarting.
  await waitFor(() => expect(restartLine()).toMatch(/^@cto.* is restarting to use them$/));
  act(() => qc.setQueryData(["agents", "exclude"], [live(DEV_REF, "dev"), live(CTO_REF, "cto")]));
  await waitFor(() => expect(restartLine()).toBeNull());
});

test.each([
  ["resolved over 10 minutes ago", provided([GH], minutesAgo(11)), [restarting(DEV_REF, "dev")]],
  ["a text-only answer", provided([text("branch", "Branch")]), [restarting(DEV_REF, "dev")]],
  [
    "a skipped secret",
    request([text("branch", "Branch"), secret("GH_TOKEN", "GitHub token", { required: false })], {
      state: "answered",
      answers: { branch: { value: "main" }, GH_TOKEN: null },
      resolvedAt: minutesAgo(1),
    }),
    [restarting(DEV_REF, "dev")],
  ],
  [
    "a receiver the viewer can't see",
    provided([secret("GH_TOKEN", "GitHub token", { for: HIDDEN_REF })]),
    [restarting(HIDDEN_REF, "hidden")],
  ],
])("no restart line for %s", async (_, r, agents) => {
  setup(r, { agents });
  await screen.findByRole("group", { name: /Answered|Provided/ });
  // The line needs the principals cache (names) and the agents cache (seeded): prove both are loaded, or the absence is vacuous.
  await waitFor(() =>
    expect(qc.getQueryState(principalsQueryOptions.queryKey)?.status).toBe("success"),
  );
  expect(qc.getQueryData(["agents", "exclude"])).toEqual(agents);
  await act(async () => {});
  expect(restartLine()).toBeNull();
  expect(document.body.textContent).not.toContain("@hidden");
});

test("the restart line goes when 10 minutes have passed since the answer", async () => {
  // A pinned clock: the answer is 1 minute short of the window, and time only moves when the test moves it.
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const r = provided([GH], new Date(Date.now() - 9 * 60_000).toISOString());
  setup(r, { agents: [restarting(DEV_REF, "dev")] });
  expect(await screen.findByText(/restarting to use/)).toBeInTheDocument();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(30_000);
  });
  expect(restartLine()).not.toBeNull();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(40_000);
  });
  expect(restartLine()).toBeNull();
});
