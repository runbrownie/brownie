import {
  approveBodySchema,
  type FileCount,
  type FormRequestView,
  type Project,
  typedNameMatches,
} from "@brownie/shared";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { WsOptions } from "@/lib/ws";
import { ALICE_REF, DEV_REF, mine, page, principal } from "@/test/chat-fixtures";
import { toastTimersDone } from "@/test/clear-toasts";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { json, mockApi } from "@/test/mock-api";
import { stubPageWidth } from "@/test/page-width";
import { refFor } from "@/test/refs";
import { alice, renderApp } from "@/test/render-app";
import { agentSummary, detail } from "@/test/session-fixtures";

afterAll(toastTimersDone);

vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
const ws = vi.hoisted(() => ({ onMessage: undefined as WsOptions["onMessage"] | undefined }));
vi.mock("@/lib/ws", () => ({
  connectWs: (o: WsOptions) => {
    ws.onMessage = o.onMessage;
    return { close() {}, status: () => "open", send: () => true };
  },
}));

const originalScroll = Element.prototype.scrollIntoView;
beforeEach(() => {
  localStorage.clear();
  stubPageWidth(1440);
  fakeMatchMedia.installWidth(1440);
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(async () => {
  // A frame still asked for on the fake clock would never come, nor any after it.
  if (vi.isFakeTimers()) await act(() => vi.advanceTimersByTimeAsync(100));
  vi.useRealTimers();
  Element.prototype.scrollIntoView = originalScroll;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const PENNY = refFor("penny");
const OR = refFor("or");
const today = (h: number, m: number) => {
  const d = new Date();
  d.setHours(h, m, 0, 0);
  return d.toISOString();
};
const DEC_20 = new Date(new Date().getFullYear(), 11, 20, 12).toISOString();
const BY_OR = { ref: OR, handle: "or", name: "Or" };
const RUNNING = { state: "running" as const, startedAt: today(11, 53), by: OR };
const STOPPED = { state: "stopped" as const };

const brownie = (over: Partial<Project> = {}): Project => ({
  id: "p1",
  name: "Brownie",
  folder: "brownie",
  description: "",
  agents: [],
  hostAccess: false,
  blocked: false,
  createdBy: null,
  createdAt: "2026-12-10T10:00:00.000Z",
  archived: { at: DEC_20, by: PENNY },
  deletion: null,
  ...over,
});
type Deleting = NonNullable<FormRequestView["deleting"]>;
const asked = (
  over: Partial<FormRequestView> = {},
  deleting: Partial<Deleting> = {},
): FormRequestView => ({
  id: "fr1",
  kind: "delete_project",
  title: null,
  reason: "The launch is over",
  fields: [],
  state: "open",
  answers: null,
  declineNote: null,
  createdAt: today(11, 51),
  resolvedAt: null,
  capability: null,
  outcome: null,
  blocker: null,
  resolvedBy: null,
  deleting: { projectId: "p1", name: "Brownie", outcome: null, files: null, ...deleting },
  ...over,
});

const refusal = (status: number, code: string, message: string, more: object = {}) =>
  json({ error: { code, message, ...more } }, status);
const crash = () => refusal(500, "internal", "Something went wrong.");

/** The server as `form-service.ts` and `project-delete.ts` answer. A delete that it starts runs until a test ends it. */
function serve({
  project = brownie() as Project | undefined,
  request = asked(),
}: {
  project?: Project | undefined;
  request?: FormRequestView;
} = {}) {
  const s = { project, request, count: { files: 214, more: false } as FileCount | undefined };
  const view = () => json({ request: { ...s.request, agentRef: DEV_REF } });
  const resolve = (over: Partial<FormRequestView>, deleting: Partial<Deleting> = {}) => {
    s.request = {
      ...s.request,
      resolvedAt: today(11, 53),
      resolvedBy: BY_OR,
      ...over,
      deleting: { ...(s.request.deleting as Deleting), ...deleting },
    };
  };
  const notOpen = () =>
    refusal(409, "not_open", "This request is no longer open.", {
      state: s.request.state,
      resolvedAt: s.request.resolvedAt,
    });
  const deleting = (p: Project) =>
    refusal(409, "project_deleting", `${p.name} is already being deleted.`);
  const restore = () => {
    if (s.project) s.project = { ...s.project, archived: null };
    resolve({ state: "withdrawn" }, { outcome: "restored" });
  };
  /** Starts the delete, or says why not. */
  const start = (typed: string): Response | undefined => {
    const p = s.project;
    if (s.request.state !== "open") return notOpen();
    if (!p) return refusal(404, "project_not_found", "Project not found.");
    if (!p.archived) {
      restore();
      return notOpen();
    }
    if (p.deletion?.state === "running") return deleting(p);
    if (!typedNameMatches(typed, p.name))
      return refusal(422, "project_name_mismatch", "Type the project's name exactly as shown.");
    s.project = { ...p, deletion: RUNNING };
    return undefined;
  };
  const item = () => ({
    id: "f1",
    messageId: "m-f1",
    kind: "notice",
    read: false,
    from: { kind: "system" },
    about: "dev",
    to: "@alice",
    preview: `<@${DEV_REF}> asked to delete a project.`,
    urgent: false,
    createdAt: s.request.createdAt,
    notice: "form_requested",
    form: {
      id: "fr1",
      kind: s.request.kind,
      capability: null,
      outcome: null,
      reason: s.request.reason,
      projectName: "Brownie",
      state: s.request.state,
      title: null,
      fieldCount: 0,
      secretFieldCount: 0,
      resolvedAt: s.request.resolvedAt,
    },
    link: { kind: "session", agentRef: DEV_REF },
  });
  const people = () =>
    json({
      principals: [
        principal(DEV_REF, "dev"),
        principal(PENNY, "penny"),
        principal(ALICE_REF, "alice", "human"),
        { ...principal(OR, "or", "human"), name: "Or" },
      ],
    });
  const api = mockApi({
    "GET /api/principals": people,
    "GET /api/principals?": people,
    "GET /api/projects": () =>
      json({
        projects: [],
        archived: s.project ? [s.project] : [],
        everyone: { blocked: false },
      }),
    "GET /api/projects/p1": () =>
      s.project ? json(s.project) : refusal(404, "project_not_found", "Project not found."),
    "GET /api/projects/p1/file-count": () =>
      s.count
        ? json(s.count)
        : refusal(503, "project_drive_failed", "Couldn't count the project's files. Try again."),
    "GET /api/form-requests/fr1": view,
    "POST /api/form-requests/fr1/approve": (body) =>
      start(approveBodySchema.parse(body)?.name ?? "") ?? view(),
    "POST /api/form-requests/fr1/decline": (body) => {
      if (s.request.state !== "open") return notOpen();
      if (s.project?.deletion?.state === "running") return deleting(s.project);
      resolve({ state: "declined", declineNote: (body as { note?: string }).note ?? null });
      return view();
    },
    "GET /api/inbox?": () => json({ chats: [], items: [item()], nextCursor: null }),
    "GET /api/inbox/unread-count": () => json({ count: 1, byAgent: {} }),
    [`GET /api/agents/${DEV_REF}`]: () => json(detail()),
    [`GET /api/agents/${DEV_REF}/chat?`]: () =>
      json(page([mine(1), { ...s.request, kind: "form_request", requestKind: s.request.kind }])),
    [`GET /api/agents/${DEV_REF}/events?`]: () =>
      json({ events: [], hasMore: { before: false, after: false } }),
    "GET /api/agents?": () =>
      json({ agents: [agentSummary()], more: false, running: { count: 0 } }),
  });
  const tell = () =>
    act(async () => {
      ws.onMessage?.({ type: "projects_changed", ids: ["p1"] });
      ws.onMessage?.({ type: "chat_changed", agent: DEV_REF });
      ws.onMessage?.({ type: "inbox_changed" });
    });
  return {
    api,
    s,
    start,
    restore,
    tell,
    /** The project's row goes, and the request with it: approved, or withdrawn if somebody else deleted it. */
    finish(how: "approved" | "deleted" = "approved") {
      s.project = undefined;
      resolve(
        { state: how === "approved" ? "answered" : "withdrawn" },
        {
          projectId: null,
          outcome: how,
          files: how === "approved" ? (s.count ?? null) : null,
        },
      );
    },
    stop() {
      s.project = brownie({ deletion: STOPPED });
    },
    posts: (what: string) =>
      api.calls.filter((c) => c.method === "POST" && c.url.endsWith(`/${what}`)),
    counts: () => api.calls.filter((c) => c.url.endsWith("/file-count")).length,
  };
}

const PLACES = ["chat", "inbox"] as const;
type Place = (typeof PLACES)[number];
const open = (place: Place) =>
  renderApp(place === "chat" ? `/agents/${DEV_REF}/chat` : "/inbox?item=f1", alice);
const card = () => screen.findByRole("form", { name: "Delete the project “Brownie”" });
const field = () => screen.findByRole("textbox", { name: "Type “Brownie” to confirm." });
const noField = () => expect(screen.queryByRole("textbox", { name: /^Type “/ })).toBeNull();
const button = (name: string) => screen.queryByRole("button", { name });
const theButton = (name: string) => screen.findByRole("button", { name });
const entry = (name: string) => screen.findByRole("group", { name });
const running = () => screen.findByText("Deleting… · started 11:53 by Or");
/** The card's own: the app has other live regions. */
const inCard = () => within(document.querySelector("[data-form-request]") as HTMLElement);
const FAILED = "Couldn't delete Brownie. Try again.";
/** Types the name and sends it. */
async function send() {
  await userEvent.type(await field(), "Brownie");
  await userEvent.click(await theButton("Delete project"));
}

describe.each(PLACES)("in the %s", (place) => {
  test("the card says what goes, why, and who archived it", async () => {
    serve();
    open(place);
    const shown = await card();
    expect(
      within(shown).getByRole("heading", { level: 3, name: "Delete the project “Brownie”" }),
    ).toBeInTheDocument();
    expect(shown).toHaveTextContent("“The launch is over”");
    await waitFor(() =>
      expect(
        within(shown)
          .getAllByRole("listitem")
          .map((li) => li.textContent),
      ).toEqual(["The folder shared/brownie", "214 files and all their earlier versions"]),
    );
    expect(within(shown).getByText("shared/brownie").tagName).toBe("CODE");
    expect(within(shown).getByText("Approving deletes")).toBeInTheDocument();
    expect(within(shown).getByText("It can't be undone.")).toBeInTheDocument();
    expect(await within(shown).findByText("Archived 20 Dec by @penny.")).toBeInTheDocument();
    expect(within(shown).getByText(/^Open until/)).toBeInTheDocument();
    expect(await theButton("Decline")).toBeInTheDocument();
  });

  test("only the heading in the Inbox takes the focus", async () => {
    serve();
    open(place);
    const heading = await screen.findByRole("heading", { name: "Delete the project “Brownie”" });
    if (place === "inbox") await waitFor(() => expect(heading).toHaveFocus());
    else expect((await card()).contains(document.activeElement)).toBe(false);
  });

  test("approving with the name shows the delete, and then its entry, each with the focus", async () => {
    const server = serve();
    open(place);
    await send();
    expect(server.posts("approve").map((c) => c.body)).toEqual([{ name: "Brownie" }]);
    await waitFor(async () => expect(await running()).toHaveFocus());
    noField();
    expect(button("Delete project")).toBeNull();
    expect(button("Decline")).toBeNull();
    expect(screen.queryByText(/^Open until/)).toBeNull();
    server.finish();
    await server.tell();
    const done = await entry("Approved · Delete Brownie · 11:53");
    expect(done).toHaveTextContent("Brownie and its 214 files are deleted.");
    await waitFor(() => expect(done).toHaveFocus());
  });

  test("declining sends the note and leaves the entry with it", async () => {
    const server = serve();
    open(place);
    await userEvent.click(await theButton("Decline"));
    const note = await screen.findByRole("textbox", { name: /^Tell @dev why/ });
    await userEvent.type(note, "We still need it");
    await userEvent.click(await theButton("Decline"));
    const done = await entry("Declined · Delete Brownie · 11:53");
    expect(done).toHaveTextContent("“We still need it”");
    expect(done).toHaveFocus();
    expect(server.posts("decline").map((c) => c.body)).toEqual([{ note: "We still need it" }]);
    expect(server.posts("approve")).toEqual([]);
  });

  test("approved on another device while the name is typed: the delete, then the entry", async () => {
    const server = serve();
    open(place);
    await userEvent.type(await field(), "Brow");
    server.start("Brownie");
    await server.tell();
    await waitFor(async () => expect(await running()).toHaveFocus());
    noField();
    server.finish();
    await server.tell();
    await waitFor(async () =>
      expect(await entry("Approved · Delete Brownie · 11:53")).toHaveFocus(),
    );
  });

  test("a restore while the name is typed withdraws it, and says why", async () => {
    const server = serve();
    open(place);
    await userEvent.type(await field(), "Brownie");
    server.restore();
    await server.tell();
    const done = await entry("Withdrawn · Delete Brownie · 11:53");
    await waitFor(() => expect(done).toHaveFocus());
    expect(done).toHaveTextContent("Brownie was restored, so it can't be deleted now.");
    noField();
  });

  test("a reload while the delete runs shows it, and no way to approve or decline", async () => {
    serve({ project: brownie({ deletion: RUNNING }) });
    open(place);
    expect(await running()).not.toHaveFocus();
    noField();
    expect(button("Delete project")).toBeNull();
    expect(button("Decline")).toBeNull();
  });

  test("a reload after the delete stopped shows an open card that says so, without an alert", async () => {
    serve({ project: brownie({ deletion: STOPPED }) });
    open(place);
    expect(await screen.findByText(FAILED)).toBeInTheDocument();
    expect(inCard().queryByRole("alert")).toBeNull();
    expect(await field()).toHaveValue("");
    expect(button("Decline")).toBeInTheDocument();
  });

  test("a delete that stops opens the card again, with the name kept", async () => {
    const server = serve();
    open(place);
    await send();
    await running();
    server.stop();
    await server.tell();
    expect(await inCard().findByRole("alert")).toHaveTextContent(FAILED);
    expect(await field()).toHaveValue("Brownie");
    const again = await theButton("Delete project");
    await waitFor(() => expect(again).toHaveFocus());
    await userEvent.click(again);
    await running();
    expect(screen.queryByText(FAILED)).toBeNull();
    expect(server.posts("approve")).toHaveLength(2);
  });
});

test("the chat's speaker line says what was asked", async () => {
  serve();
  open("chat");
  const row = (await card()).closest("[data-form-entry]") as HTMLElement;
  expect(within(row).getByText("asked to delete a project")).toBeInTheDocument();
});

test.each([
  ["1 file", { files: 1, more: false }, "1 file and all its earlier versions"],
  [
    "over 1,000",
    { files: 1000, more: true },
    "More than 1,000 files and all their earlier versions",
  ],
  ["no files", { files: 0, more: false }, "Files and all their earlier versions"],
  ["a count that fails", undefined, "Files and all their earlier versions"],
])("with %s, the card says what goes", async (_, count, what) => {
  const server = serve();
  server.s.count = count;
  open("chat");
  await waitFor(async () =>
    expect(
      within(await card())
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual(["The folder shared/brownie", what]),
  );
});

test("the files are counted again when the focus enters the card, not within it", async () => {
  const server = serve();
  open("chat");
  await screen.findByText("214 files and all their earlier versions");
  server.s.count = { files: 215, more: false };
  const before = server.counts();
  await userEvent.click(await field());
  expect(await screen.findByText("215 files and all their earlier versions")).toBeInTheDocument();
  await userEvent.tab();
  expect(await theButton("Delete project")).toHaveFocus();
  expect(server.counts()).toBe(before + 1);
});

test("Delete project is held until the name matches, and no key in the card sends it", async () => {
  const server = serve();
  open("chat");
  const typed = await field();
  const send = await theButton("Delete project");
  await userEvent.type(typed, "Browni");
  expect(send).toHaveAttribute("aria-disabled", "true");
  expect(send).toHaveAccessibleDescription("Type the project's name exactly as shown.");
  await userEvent.click(send);
  await userEvent.type(typed, "e");
  expect(send).not.toHaveAttribute("aria-disabled", "true");
  await userEvent.type(typed, "{Enter}");
  await userEvent.keyboard("{Control>}{Enter}{/Control}{Meta>}{Enter}{/Meta}");
  expect(server.posts("approve")).toEqual([]);
  await userEvent.click(send);
  await running();
});

test("while it is sent the name stays, and nothing else can be done", async () => {
  const server = serve();
  let answer: () => void = () => {};
  server.api.on(
    "POST /api/form-requests/fr1/approve",
    () => new Promise<Response>((r) => (answer = () => r(crash()))),
  );
  open("chat");
  await send();
  const busy = await theButton("Deleting…");
  expect(busy).toHaveAttribute("aria-busy", "true");
  expect(await theButton("Decline")).toHaveAttribute("aria-disabled", "true");
  await userEvent.click(busy);
  await userEvent.click(await theButton("Decline"));
  expect(screen.queryByRole("textbox", { name: /^Tell @dev why/ })).toBeNull();
  expect(await field()).toHaveAttribute("readonly");
  await userEvent.type(await field(), "x");
  expect(await field()).toHaveValue("Brownie");
  expect(server.posts("approve")).toHaveLength(1);
  await act(async () => answer());
});

test("an approval that takes long shows its time, which isn't read out", async () => {
  const server = serve();
  let answer: () => void = () => {};
  server.api.on(
    "POST /api/form-requests/fr1/approve",
    () => new Promise<Response>((r) => (answer = () => r(crash()))),
  );
  open("chat");
  await userEvent.type(await field(), "Brownie");
  const button = await theButton("Delete project");
  vi.useFakeTimers({ shouldAdvanceTime: true });
  fireEvent.click(button);
  const busy = await theButton("Deleting…");
  expect(busy).not.toHaveTextContent(/\d/);
  await act(() => vi.advanceTimersByTimeAsync(11_000));
  expect(busy).toHaveTextContent(/Deleting… 1\ds$/);
  expect(busy).toHaveAccessibleName("Deleting…");
  await act(async () => answer());
  await inCard().findByRole("alert");
});

test("a name that the server refuses shows its words, and the name as it is now", async () => {
  const server = serve();
  open("chat");
  await userEvent.type(await field(), "Brownie");
  server.s.project = brownie({ name: "Cookie" });
  await userEvent.click(await theButton("Delete project"));
  expect(await inCard().findByRole("alert")).toHaveTextContent(
    "Type the project's name exactly as shown.",
  );
  const now = await screen.findByRole("textbox", { name: "Type “Cookie” to confirm." });
  await waitFor(() => expect(now).toHaveFocus());
  expect(await theButton("Delete project")).toHaveAttribute("aria-disabled", "true");
  await userEvent.clear(now);
  await userEvent.type(now, "Cookie");
  await userEvent.click(await theButton("Delete project"));
  await running();
});

test("a refusal shows the server's words, and the card stays open", async () => {
  const server = serve();
  const words =
    "Couldn't delete Brownie. The folder shared/brownie needs repair on the drive. The server log says what's wrong.";
  server.api.on("POST /api/form-requests/fr1/approve", () =>
    refusal(409, "project_blocked", words),
  );
  open("chat");
  await send();
  expect(await inCard().findByRole("alert")).toHaveTextContent(words);
  const again = await theButton("Delete project");
  await waitFor(() => expect(again).toHaveFocus());
  expect(again).not.toHaveAttribute("aria-disabled", "true");
});

describe("an approval without a clear answer", () => {
  test("whose delete runs shows the delete, and no failure", async () => {
    const server = serve();
    server.api.on("POST /api/form-requests/fr1/approve", () => {
      server.start("Brownie");
      return crash();
    });
    open("chat");
    await send();
    await running();
    expect(inCard().queryByRole("alert")).toBeNull();
    expect(screen.queryByText(FAILED)).toBeNull();
  });

  test("whose delete has already ended shows the entry", async () => {
    const server = serve();
    server.api.on("POST /api/form-requests/fr1/approve", () => {
      server.start("Brownie");
      server.finish();
      return crash();
    });
    open("chat");
    await send();
    await entry("Approved · Delete Brownie · 11:53");
    expect(screen.queryByText(FAILED)).toBeNull();
  });

  test("that started nothing says that it failed", async () => {
    const server = serve();
    server.api.on("POST /api/form-requests/fr1/approve", crash);
    open("chat");
    await send();
    expect(await inCard().findByRole("alert")).toHaveTextContent(FAILED);
    expect(await theButton("Delete project")).toBeInTheDocument();
  });

  test("says nothing until the project can be read", async () => {
    const server = serve();
    open("chat");
    await screen.findByText("shared/brownie");
    server.api.on("POST /api/form-requests/fr1/approve", () => {
      server.start("Brownie");
      return crash();
    });
    let down = true;
    server.api.on("GET /api/projects/p1", () => (down ? crash() : json(server.s.project)));
    await send();
    await waitFor(() =>
      expect(server.api.calls.filter((c) => c.url === "/api/projects/p1").length).toBeGreaterThan(
        1,
      ),
    );
    expect(await theButton("Deleting…")).toBeInTheDocument();
    expect(screen.queryByText(FAILED)).toBeNull();
    down = false;
    await server.tell();
    await running();
  });
});

test("approving a project that was restored or is being deleted shows what is true", async () => {
  const server = serve();
  open("chat");
  await userEvent.type(await field(), "Brownie");
  // No event of it has come yet.
  server.start("Brownie");
  await userEvent.click(await theButton("Delete project"));
  await running();
  expect(inCard().queryByRole("alert")).toBeNull();
  server.stop();
  await server.tell();
  server.restore();
  await userEvent.click(await theButton("Delete project"));
  const done = await entry("Withdrawn · Delete Brownie · 11:53");
  await waitFor(() =>
    expect(done).toHaveTextContent("Brownie was restored, so it can't be deleted now."),
  );
  expect(screen.queryByText(/no longer needs this/)).toBeNull();
});

test("a decline while the delete runs shows the delete", async () => {
  const server = serve();
  open("chat");
  await userEvent.click(await theButton("Decline"));
  server.start("Brownie");
  await userEvent.click(await theButton("Decline"));
  await running();
  expect(screen.queryByText("Couldn't decline it. Try again.")).toBeNull();
});

test("focus that has left the card stays where it is when the delete ends", async () => {
  const server = serve();
  open("chat");
  await send();
  await running();
  const composer = await screen.findByRole("combobox", { name: "Message to Dev agent" });
  await userEvent.click(composer);
  server.finish();
  await server.tell();
  await entry("Approved · Delete Brownie · 11:53");
  expect(composer).toHaveFocus();
});

test("a delete that starts closes the decline row, so it takes no focus later", async () => {
  const server = serve();
  open("chat");
  await userEvent.click(await theButton("Decline"));
  server.start("Brownie");
  await server.tell();
  await running();
  const composer = await screen.findByRole("combobox", { name: "Message to Dev agent" });
  await userEvent.click(composer);
  server.stop();
  await server.tell();
  await field();
  expect(screen.queryByRole("textbox", { name: /^Tell @dev why/ })).toBeNull();
  expect(composer).toHaveFocus();
});

test("until the project is read, the field and the buttons are held", async () => {
  const server = serve({ project: brownie({ deletion: RUNNING }) });
  let read: () => void = () => {};
  const held = new Promise<void>((r) => (read = r));
  server.api.on("GET /api/projects/p1", () => held.then(() => json(server.s.project)));
  open("chat");
  const typed = await field();
  await userEvent.type(typed, "Brownie");
  expect(typed).toHaveValue("");
  expect(await theButton("Delete project")).toHaveAttribute("aria-disabled", "true");
  const decline = await theButton("Decline");
  expect(decline).toHaveAttribute("aria-disabled", "true");
  await userEvent.click(decline);
  expect(screen.queryByRole("textbox", { name: /^Tell @dev why/ })).toBeNull();
  await act(async () => read());
  await running();
});

describe("a later delete that stops, started by somebody else, is no alert", () => {
  async function othersStops(server: ReturnType<typeof serve>) {
    server.start("Brownie");
    await server.tell();
    await running();
    server.stop();
    await server.tell();
    expect(await screen.findByText(FAILED)).toBeInTheDocument();
    expect(inCard().queryByRole("alert")).toBeNull();
  }

  test("after a refused click", async () => {
    const server = serve();
    server.api.on("POST /api/form-requests/fr1/approve", () =>
      refusal(409, "project_blocked", "The folder needs repair."),
    );
    open("chat");
    await send();
    await inCard().findByRole("alert");
    await othersStops(server);
  });

  test("after this person's own delete stopped", async () => {
    const server = serve();
    open("chat");
    await send();
    await running();
    server.stop();
    await server.tell();
    await inCard().findByRole("alert");
    await othersStops(server);
  });

  test("after this person's own delete stopped before it was read", async () => {
    const server = serve();
    server.api.on("POST /api/form-requests/fr1/approve", () => {
      server.start("Brownie");
      server.stop();
      return crash();
    });
    open("chat");
    await send();
    await inCard().findByRole("alert");
    await othersStops(server);
  });

  test("after a click on a delete that was running already", async () => {
    const server = serve();
    open("chat");
    await userEvent.type(await field(), "Brownie");
    server.start("Brownie");
    await userEvent.click(await theButton("Delete project"));
    await running();
    server.stop();
    await server.tell();
    expect(await screen.findByText(FAILED)).toBeInTheDocument();
    expect(inCard().queryByRole("alert")).toBeNull();
  });
});

test("a click that finds the request withdrawn as its agent ended says why", async () => {
  const server = serve();
  server.api.on("POST /api/form-requests/fr1/approve", () => {
    server.s.request = { ...server.s.request, state: "withdrawn", resolvedAt: today(11, 53) };
    return refusal(409, "not_open", "This request is no longer open.", {
      state: "withdrawn",
      resolvedAt: today(11, 53),
    });
  });
  open("chat");
  await send();
  await entry("Withdrawn · Delete Brownie · 11:53");
  await waitFor(() =>
    expect(inCard().getByRole("status")).toHaveTextContent("dev no longer needs this."),
  );
});

test("a project read that shows it restored is enough to withdraw the card", async () => {
  const server = serve();
  open("chat");
  await screen.findByText("Archived 20 Dec by @penny.");
  server.restore();
  await act(async () => ws.onMessage?.({ type: "projects_changed", ids: ["p1"] }));
  await entry("Withdrawn · Delete Brownie · 11:53");
});

const files = (n: number, more = false) => ({ files: n, more });
test.each([
  [
    "approved",
    asked({ state: "answered" }, { outcome: "approved", files: files(214) }),
    "Approved · Delete Brownie · 11:53",
    "Brownie and its 214 files are deleted.",
  ],
  [
    "approved, 1 file",
    asked({ state: "answered" }, { outcome: "approved", files: files(1) }),
    "Approved · Delete Brownie · 11:53",
    "Brownie and its 1 file are deleted.",
  ],
  [
    "approved, over 1,000 files",
    asked({ state: "answered" }, { outcome: "approved", files: files(1000, true) }),
    "Approved · Delete Brownie · 11:53",
    "Brownie and more than 1,000 files are deleted.",
  ],
  [
    "approved, without a number",
    asked({ state: "answered" }, { outcome: "approved" }),
    "Approved · Delete Brownie · 11:53",
    "Brownie is deleted.",
  ],
  ["declined", asked({ state: "declined" }), "Declined · Delete Brownie · 11:53", ""],
  ["expired", asked({ state: "expired" }), "Expired · Delete Brownie · 11:53", ""],
  [
    "withdrawn, as it was restored",
    asked({ state: "withdrawn" }, { outcome: "restored" }),
    "Withdrawn · Delete Brownie · 11:53",
    "Brownie was restored, so it can't be deleted now.",
  ],
  [
    "withdrawn, as Or deleted it",
    asked({ state: "withdrawn" }, { outcome: "deleted" }),
    "Withdrawn · Delete Brownie · 11:53",
    "Brownie was already deleted by Or.",
  ],
  [
    "withdrawn, as its agent has ended",
    asked({ state: "withdrawn" }),
    "Withdrawn · Delete Brownie · 11:53",
    "",
  ],
])("the entry of a request that was %s", async (_, request, head, line) => {
  serve({
    project: undefined,
    request: { ...request, resolvedAt: today(11, 53), resolvedBy: BY_OR },
  });
  open("chat");
  expect((await entry(head)).textContent).toBe(head + line);
});

test("the name and the reason can't hide a character", async () => {
  serve({
    project: brownie({ name: "Brow\u202enie" }),
    request: asked({ reason: "Over\u202e now" }, { name: "Brow\u202enie" }),
  });
  open("chat");
  expect(
    await screen.findByRole("heading", { name: "Delete the project “Brow⟨U+202E⟩nie”" }),
  ).toBeInTheDocument();
  expect(screen.getByText("Over⟨U+202E⟩ now")).toBeInTheDocument();
});
