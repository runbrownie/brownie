import type { Project } from "@brownie/shared";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeEach, expect, test, vi } from "vitest";
import { clearDraft, hasDraft, resetDrafts } from "@/features/sheets/drafts";
import { closeSheet, openSheet } from "@/features/sheets/sheet-store";
import { clearToasts, toastTimersDone } from "@/test/clear-toasts";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { type Handler, json, mockApi } from "@/test/mock-api";
import { refFor } from "@/test/refs";
import { alice, renderApp } from "@/test/render-app";
import { agentSummary, dockerRunner, hostRunner } from "@/test/session-fixtures";

afterAll(toastTimersDone);

vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
vi.mock("@/lib/ws", () => ({
  connectWs: () => ({ close() {}, status: () => "open", send: () => true }),
}));

const project = (over: Partial<Project> = {}): Project => ({
  id: "p1",
  name: "Brownie",
  folder: "brownie",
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
const refusal = (status: number, code: string, message: string) => () =>
  json({ error: { code, message } }, status);
const TAKEN = refusal(
  409,
  "project_name_taken",
  "There's already an archived project called Brownie.",
);

const HANDLES = ["ada", "dev", "gus", "penny"];
const ON_HOST = ["dev", "penny"];

function serve(routes: Record<string, Handler> = {}) {
  return mockApi({
    "GET /api/agents?": () =>
      json({
        agents: HANDLES.map((handle) =>
          agentSummary({
            handle,
            displayName: handle,
            runner: ON_HOST.includes(handle) ? hostRunner : dockerRunner,
          }),
        ),
        more: false,
        running: { count: 0 },
      }),
    "GET /api/projects": () => json({ projects: [], archived: [], everyone: { blocked: false } }),
    "GET /api/projects/last-changes": () => json({ changes: {} }),
    "GET /api/projects/p1": () => json(project()),
    "GET /api/projects/folder?": () => json({ folder: "brownie" }),
    "POST /api/projects": () => json({ project: project(), notAdded: [] }, 201),
    ...routes,
  });
}

const sheet = () => screen.findByRole("dialog", { name: "New project" });
const gone = () =>
  waitFor(() => expect(screen.queryByRole("dialog", { name: "New project" })).toBeNull());
const nameField = async () => within(await sheet()).findByRole("textbox", { name: "Name" });
const descriptionField = () => screen.getByRole("textbox", { name: "Description Optional" });
const create = () => screen.getByRole("button", { name: "Create project" });
const posts = (api: ReturnType<typeof serve>) => api.calls.filter((c) => c.method === "POST");

async function open(routes?: Record<string, Handler>) {
  const api = serve(routes);
  const app = renderApp("/projects", alice);
  await screen.findByRole("heading", { level: 1, name: "Projects" });
  act(() => openSheet({ kind: "new-project" }));
  await nameField();
  return { api, ...app };
}

async function pick(...handles: string[]) {
  await userEvent.click(screen.getByRole("button", { name: "Add agents" }));
  for (const h of handles)
    await userEvent.click(await screen.findByRole("option", { name: new RegExp(`@${h}`) }));
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
}

/** A create answered by `release`. */
function held(answer: Handler) {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const handler: Handler = async (body, url) => {
    await gate;
    return answer(body, url);
  };
  return { handler, release: () => release() };
}

/** Resolves once the app has read this answer and run what follows from it. */
function whenRead(res: Response): Promise<void> {
  const text = res.text.bind(res);
  return new Promise((done) => {
    res.text = () =>
      text().then((body) => {
        setTimeout(done);
        return body;
      });
  });
}

beforeEach(() => {
  localStorage.clear();
  fakeMatchMedia.install(false);
  clearDraft("new-project");
});
afterEach(async () => {
  act(() => closeSheet());
  await clearToasts();
  vi.unstubAllGlobals();
});

test.each([
  ["", "Give the project a name."],
  ["🎉", "Use letters or numbers in the name."],
  ["x".repeat(41), "Use 40 characters or fewer."],
  ["a<b", "The name can't contain < or >."],
  ["Every\u200bone", "The name has a character that can't be seen. Remove it."],
  ["EVERYONE", "Everyone is the folder every agent already shares."],
])(
  "the name %j is refused on submit, at the field, and nothing is sent",
  async (typed, message) => {
    const { api } = await open();
    const name = await nameField();
    fireEvent.change(name, { target: { value: typed } });
    await userEvent.click(create());
    expect(name).toHaveAccessibleDescription(message);
    expect(name).toBeInvalid();
    expect(name).toHaveFocus();
    expect(posts(api)).toEqual([]);
  },
);

test("an error shows once the field is left, never while typing", async () => {
  await open();
  const name = await nameField();
  await userEvent.type(name, "a<b");
  expect(name).not.toBeInvalid();
  await userEvent.tab();
  expect(name).toHaveAccessibleDescription("The name can't contain < or >.");
  await userEvent.type(descriptionField(), "x");
  fireEvent.change(descriptionField(), { target: { value: "x".repeat(301) } });
  expect(descriptionField()).not.toBeInvalid();
  await userEvent.tab();
  expect(descriptionField()).toBeInvalid();
  expect(descriptionField()).toHaveAccessibleDescription(/^Use 300 characters or fewer\./);
});

test("a taken name is told in the server's words when the field is left", async () => {
  const { api } = await open({ "GET /api/projects/folder?": TAKEN });
  const name = await nameField();
  await userEvent.type(name, "Brownie");
  await waitFor(() => expect(api.calls.some((c) => c.url.includes("folder?"))).toBe(true));
  expect(name).not.toBeInvalid();
  await userEvent.tab();
  await waitFor(() =>
    expect(name).toHaveAccessibleDescription("There's already an archived project called Brownie."),
  );
});

test("an answer about the name that comes after the field was left shows then", async () => {
  const { handler, release } = held(TAKEN);
  const { api } = await open({ "GET /api/projects/folder?": handler });
  const name = await nameField();
  await userEvent.type(name, "Brownie");
  await userEvent.tab();
  await waitFor(() => expect(api.calls.some((c) => c.url.includes("folder?"))).toBe(true));
  expect(name).not.toBeInvalid();
  release();
  await waitFor(() => expect(name).toBeInvalid());
});

/** Refuses "Brownie" the first time it is asked, and accepts every name after that. */
function takenOnce(): Handler {
  let asked = false;
  return (_body, url) => {
    const name = new URL(url, "http://x").searchParams.get("name") as string;
    if (name === "Brownie" && !asked) {
      asked = true;
      return TAKEN();
    }
    return json({ folder: name.toLowerCase() });
  };
}

test.each([
  [
    "another name is typed",
    async () => {
      await userEvent.clear(await nameField());
      await userEvent.type(await nameField(), "Other");
    },
  ],
  ["the form is discarded", () => userEvent.click(screen.getByRole("button", { name: "Discard" }))],
])("a name once refused is sent when the server has accepted it since %s", async (_, moveOn) => {
  // Discard is offered for a draft that was restored, so the sheet is closed and opened again.
  const { api } = await open({ "GET /api/projects/folder?": takenOnce() });
  await userEvent.type(descriptionField(), "The product.");
  await userEvent.click(screen.getAllByRole("button", { name: "Close" }).at(-1) as HTMLElement);
  await gone();
  act(() => openSheet({ kind: "new-project" }));
  await userEvent.type(await nameField(), "Brownie");
  await userEvent.tab();
  await waitFor(async () => expect(await nameField()).toBeInvalid());
  await moveOn();
  await userEvent.clear(await nameField());
  await userEvent.type(await nameField(), "Brownie");
  expect(await screen.findByText("shared/brownie")).toBeInTheDocument();
  await userEvent.click(create());
  await gone();
  expect(posts(api)).toHaveLength(1);
});

test("a name isn't asked about while its project is being created", async () => {
  const { handler, release } = held(() => json({ project: project(), notAdded: [] }, 201));
  const { api } = await open({ "POST /api/projects": handler });
  const name = await nameField();
  vi.useFakeTimers();
  try {
    fireEvent.change(name, { target: { value: "Brownie" } });
    fireEvent.submit(screen.getByRole("form", { name: "New project" }));
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(api.calls.filter((c) => c.url.includes("folder?"))).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
  release();
  await gone();
});

test("an answer about the name that comes while its project is being created is ignored", async () => {
  const taken = TAKEN();
  const preview = held(() => taken);
  const made = held(refusal(500, "internal_error", "boom"));
  const { api } = await open({
    "GET /api/projects/folder?": preview.handler,
    "POST /api/projects": made.handler,
  });
  const name = await nameField();
  await userEvent.type(name, "Brownie");
  await waitFor(() => expect(api.calls.some((c) => c.url.includes("folder?"))).toBe(true));
  await userEvent.click(create());
  await screen.findByRole("button", { name: "Creating…" });
  const read = whenRead(taken);
  preview.release();
  await act(() => read);
  api.on("GET /api/projects/folder?", () => json({ folder: "brownie" }));
  made.release();
  expect(await screen.findByText("Couldn't create the project. Try again.")).toBeInTheDocument();
  expect(name).not.toBeInvalid();
});

test("a description the server finds too long is told at its field", async () => {
  await open({
    "POST /api/projects": refusal(400, "project_description_long", "That is too long."),
  });
  await userEvent.type(await nameField(), "Brownie");
  await userEvent.type(descriptionField(), "The product.");
  await userEvent.click(create());
  await waitFor(() => expect(descriptionField()).toHaveAccessibleDescription(/That is too long\./));
  expect(descriptionField()).toBeInvalid();
  await waitFor(() => expect(descriptionField()).toHaveFocus());
});

test("a name the server refuses on create is told at the field, as plain text", async () => {
  await open({
    "POST /api/projects": refusal(
      409,
      "project_name_taken",
      "There's already a project called `a`\u202e.",
    ),
  });
  const name = await nameField();
  await userEvent.type(name, "Brownie{Enter}");
  await waitFor(() =>
    expect(name).toHaveAccessibleDescription("There's already a project called `a`⟨U+202E⟩."),
  );
  await waitFor(() => expect(name).toHaveFocus());
});

test("creating sends the cleaned name, the description and the agents, and opens the project's page without a toast", async () => {
  const { api, router } = await open();
  await userEvent.type(await nameField(), " My\u00a0web\u3000 app ");
  await userEvent.type(descriptionField(), "The product.");
  await pick("ada", "gus");
  await userEvent.click(create());
  await waitFor(() => expect(router.state.location.pathname).toMatch(/^\/projects\/p1\/?$/));
  await gone();
  expect(posts(api).map((c) => c.body)).toEqual([
    { name: "My web app", description: "The product.", agents: [refFor("ada"), refFor("gus")] },
  ]);
  expect(await screen.findByRole("heading", { level: 1, name: "Brownie" })).toBeInTheDocument();
  expect(hasDraft("new-project")).toBe(false);
  expect(screen.queryByText(/Created/)).toBeNull();
});

test("agents that couldn't be added are named in a toast on the project's page, with a way to its details", async () => {
  const { router } = await open({
    "POST /api/projects": () =>
      json(
        { project: project({ name: "Bro\u202ewnie" }), notAdded: [refFor("dev"), refFor("penny")] },
        201,
      ),
  });
  await userEvent.type(await nameField(), "Brownie");
  await pick("dev", "penny");
  await userEvent.click(create());
  const text = await screen.findByText(
    "Bro⟨U+202E⟩wnie was created, but @dev and @penny couldn't be added. Add them in Project details.",
  );
  expect(router.state.location.pathname).toMatch(/^\/projects\/p1\/?$/);
  const toast = within(text.closest("li") as HTMLElement);
  expect(toast.getByRole("button", { name: "Close" })).toBeInTheDocument();
  await userEvent.click(toast.getByRole("button", { name: "Project details" }));
  await waitFor(() => expect(screen.getByRole("heading", { name: "Agents · 0" })).toHaveFocus());
  await waitFor(() => expect(router.state.location.search).toEqual({}));
  expect(router.state.location.pathname).toMatch(/^\/projects\/p1\/?$/);
});

test.each([
  [
    "a server error",
    refusal(500, "internal_error", "boom"),
    "Couldn't create the project. Try again.",
  ],
  [
    "the drive",
    refusal(503, "project_drive_failed", "Couldn't create the project. Try again."),
    "Couldn't create the project. Try again.",
  ],
  [
    "the network",
    () => Promise.reject(new TypeError("x")),
    "Couldn't create the project. Try again.",
  ],
  [
    "an agent the server refuses",
    refusal(409, "agent_archived", "@ada is archived."),
    "Couldn't create the project. @ada is archived.",
  ],
] as [string, Handler, string][])(
  "a create that fails because of %s says so and keeps everything typed",
  async (_, answer, message) => {
    const { router } = await open({ "POST /api/projects": answer });
    await userEvent.type(await nameField(), "Brownie");
    await userEvent.type(descriptionField(), "The product.");
    await pick("ada");
    await userEvent.click(create());
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(await nameField()).toHaveValue("Brownie");
    expect(descriptionField()).toHaveValue("The product.");
    expect(screen.getByRole("button", { name: "Remove @ada" })).toBeInTheDocument();
    expect(create()).toBeEnabled();
    expect(router.state.location.pathname).toBe("/projects");
  },
);

test("submitting twice makes one project", async () => {
  const { handler, release } = held(() => json({ project: project(), notAdded: [] }, 201));
  const { api } = await open({ "POST /api/projects": handler });
  await userEvent.type(await nameField(), "Brownie");
  const form = screen.getByRole("form", { name: "New project" });
  fireEvent.submit(form);
  fireEvent.submit(form);
  await screen.findByRole("button", { name: "Creating…" });
  fireEvent.submit(form);
  release();
  await gone();
  expect(posts(api)).toHaveLength(1);
});

test("the Host line names the one picked agent on a Host runner, and none when there are several", async () => {
  await open();
  const one =
    "@dev runs on a Host runner: other agents on that machine can open this project's files too.";
  const several =
    "Some of these agents run on a Host runner: other agents on those machines can open this project's files too.";
  await pick("ada");
  expect(screen.queryByText(/Host runner/)).toBeNull();
  await pick("dev");
  expect(screen.getByText(one)).toBeInTheDocument();
  await pick("penny");
  expect(screen.getByText(several)).toBeInTheDocument();
  expect(screen.queryByText(one)).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Remove @penny" }));
  expect(screen.getByText(one)).toBeInTheDocument();
});

test("removing a picked agent moves the focus to the next one, the one before, then Add", async () => {
  await open();
  await pick("ada", "dev", "gus");
  await userEvent.click(screen.getByRole("button", { name: "Remove @dev" }));
  expect(screen.getByRole("button", { name: "Remove @gus" })).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(screen.getByRole("button", { name: "Remove @ada" })).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(screen.getByRole("button", { name: "Add agents" })).toHaveFocus();
});

test("closing the sheet keeps the draft, and Discard empties it", async () => {
  await open();
  await userEvent.type(await nameField(), "Brownie");
  await userEvent.type(descriptionField(), "The product.");
  await pick("ada");
  await userEvent.click(screen.getAllByRole("button", { name: "Close" }).at(-1) as HTMLElement);
  await gone();
  act(() => openSheet({ kind: "new-project" }));
  expect(await nameField()).toHaveValue("Brownie");
  expect(descriptionField()).toHaveValue("The product.");
  expect(screen.getByRole("button", { name: "Remove @ada" })).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Discard" }));
  expect(await nameField()).toHaveValue("");
  expect(descriptionField()).toHaveValue("");
  expect(screen.queryByRole("button", { name: "Remove @ada" })).toBeNull();
  expect(hasDraft("new-project")).toBe(false);
});

/** Sends "Brownie" and closes the sheet before the answer. */
async function sendThenClose(answer: Handler) {
  const { handler, release } = held(answer);
  const app = await open({ "POST /api/projects": handler });
  await userEvent.type(await nameField(), "Brownie");
  await userEvent.click(create());
  await screen.findByRole("button", { name: "Creating…" });
  act(() => closeSheet());
  await gone();
  return { ...app, release };
}

test("a project made after the sheet was closed is a toast with Open, and the page stays", async () => {
  const { router, release } = await sendThenClose(() =>
    json({ project: project(), notAdded: [] }, 201),
  );
  release();
  const text = await screen.findByText("Created Brownie.");
  expect(router.state.location.pathname).toBe("/projects");
  expect(hasDraft("new-project")).toBe(false);
  await userEvent.click(
    within(text.closest("li") as HTMLElement).getByRole("button", { name: "Open" }),
  );
  await waitFor(() => expect(router.state.location.pathname).toMatch(/^\/projects\/p1\/?$/));
});

test("agents not added to a project made after the sheet was closed are named in a toast that stays", async () => {
  const { router, release } = await sendThenClose(() =>
    json({ project: project(), notAdded: [refFor("dev")] }, 201),
  );
  release();
  const text = await screen.findByText(
    "Brownie was created, but @dev couldn't be added. Add them in Project details.",
  );
  const toast = within(text.closest("li") as HTMLElement);
  expect(toast.getByRole("button", { name: "Close" })).toBeInTheDocument();
  expect(toast.getByRole("button", { name: "Project details" })).toBeInTheDocument();
  expect(router.state.location.pathname).toBe("/projects");
});

test("a failure after the sheet was closed is a toast that opens the kept draft", async () => {
  const { release } = await sendThenClose(TAKEN);
  release();
  await screen.findByText(
    "Couldn't create the project. There's already an archived project called Brownie.",
  );
  await userEvent.click(screen.getByRole("button", { name: "Open form" }));
  expect(await nameField()).toHaveValue("Brownie");
});

test("a late project keeps what was typed since in a sheet opened again", async () => {
  const { api, release } = await sendThenClose(() =>
    json({ project: project(), notAdded: [] }, 201),
  );
  act(() => openSheet({ kind: "new-project" }));
  await userEvent.type(await nameField(), " 2");
  const listed = () => api.calls.filter((c) => c.url === "/api/projects" && c.method === "GET");
  const before = listed().length;
  release();
  // The made project has the list read again.
  await waitFor(() => expect(listed().length).toBeGreaterThan(before));
  expect(await nameField()).toHaveValue("Brownie 2");
  expect(hasDraft("new-project")).toBe(true);
});

test("an answer after a sign-out leaves the next user's draft and shows nothing", async () => {
  const made = json({ project: project(), notAdded: [] }, 201);
  const { release } = await sendThenClose(() => made);
  act(() => resetDrafts());
  act(() => openSheet({ kind: "new-project" }));
  await userEvent.type(await nameField(), "Brownie");
  const read = whenRead(made);
  release();
  await act(() => read);
  expect(hasDraft("new-project")).toBe(true);
  act(() => closeSheet());
  await gone();
  expect(screen.queryByText("Created Brownie.")).toBeNull();
});
