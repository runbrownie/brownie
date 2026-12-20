import { EditorView } from "@codemirror/view";
import { focusManager } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetToasts } from "@/components/ui/toaster";
import { openFileQuery } from "@/features/files/api";
import { workspaceRoot } from "@/features/files/workspace-root";
import { mintLinks, mintRequests } from "@/test/fake-links";
import { entry, filesApi, imageFile, listing, opaqueFile, textFile } from "@/test/files-fixtures";
import { type Handler, json, mockApi } from "@/test/mock-api";
import { stubPageWidth } from "@/test/page-width";
import { refFor } from "@/test/refs";
import { alice, renderApp } from "@/test/render-app";
import { detail, dockerRunner, hostRunner, sshHostRunner } from "@/test/session-fixtures";

vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
vi.mock("@/lib/ws", () => ({
  connectWs: () => ({ close() {}, status: () => "open", send: () => true }),
}));

const ref = refFor("lead");
const root = listing("", [entry("notes", "folder"), entry("a.txt", "file")]);
const tree = { "": root, notes: listing("notes", []) };

const agentRoutes = (over = {}) => ({
  "POST /api/links": mintLinks(),
  [`GET /api/agents/${ref}`]: () => json(detail({ handle: "lead", displayName: "Lead", ...over })),
});

beforeEach(() => {
  stubPageWidth(1440);
  Element.prototype.scrollIntoView = vi.fn();
  localStorage.clear();
});
afterEach(() => vi.unstubAllGlobals());

test("/agents/<ref>/files opens the root's listing", async () => {
  mockApi({ ...agentRoutes(), ...filesApi(tree, {}) });
  renderApp(`/agents/${ref}/files`, alice);
  expect(await screen.findByRole("heading", { level: 1, name: "Files" })).toBeInTheDocument();
  expect(await screen.findAllByText("notes")).not.toHaveLength(0);
  await waitFor(() => expect(document.title).toBe("Files · Lead · Brownie"));
});

const HOME_NOTE = "Its home (/home/agent), where it clones and builds, isn't shown here.";

test("on a runner with its own home the tree ends with the home note", async () => {
  mockApi({ ...agentRoutes({ runner: dockerRunner }), ...filesApi(tree, {}) });
  renderApp(`/agents/${ref}/files`, alice);
  expect(await screen.findByText((_, el) => el?.textContent === HOME_NOTE)).toBeInTheDocument();
});

const HOST_NOTE =
  "It runs as the server's user on this machine and can open that user's files. Only its drive folder is shown here.";

test("on a Host runner, whose home is the user's own, the tree ends with the Host note and claims no /home/agent", async () => {
  mockApi({ ...agentRoutes({ runner: hostRunner }), ...filesApi(tree, {}) });
  renderApp(`/agents/${ref}/files`, alice);
  expect(await screen.findByText((_, el) => el?.textContent === HOST_NOTE)).toBeInTheDocument();
  expect(screen.queryByText(/\/home\/agent/)).toBeNull();
});

test("on an SSH Host runner the tree ends with the note naming the user, the runner and the agent's home there", async () => {
  mockApi({ ...agentRoutes({ runner: sshHostRunner }), ...filesApi(tree, {}) });
  renderApp(`/agents/${ref}/files`, alice);
  expect(
    await screen.findByText(
      (_, el) =>
        el?.textContent ===
        `It runs as ubuntu on gpu-box and can open that user's files. Its home there (~/.brownie/homes/${ref}), where it clones and builds, isn't shown here.`,
    ),
  ).toBeInTheDocument();
  expect(screen.queryByText(/\/home\/agent/)).toBeNull();
});

test.each([
  ["a runner with its own home", dockerRunner, HOME_NOTE],
  ["a Host runner", hostRunner, HOST_NOTE],
])(
  "on a phone, where the tree is out of sight, the root listing ends with the note (%s)",
  async (_name, runner, note) => {
    mockApi({ ...agentRoutes({ runner }), ...filesApi(tree, {}) });
    stubPageWidth(375);
    renderApp(`/agents/${ref}/files`, alice);
    expect(await screen.findByText((_, el) => el?.textContent === note)).toBeInTheDocument();
    expect(screen.queryByRole("tree")).toBeNull();
  },
);

test("a deleted workspace says so, without a tree or Refresh", async () => {
  mockApi({
    ...agentRoutes(),
    [`GET /api/agents/${ref}/files/file?`]: () =>
      json({ error: { code: "workspace_deleted", message: "gone" } }, 404),
  });
  renderApp(`/agents/${ref}/files`, alice);
  expect(await screen.findByText("This workspace was deleted")).toBeInTheDocument();
  expect(await screen.findByRole("link", { name: "Back to Lead" })).toHaveAttribute(
    "href",
    `/agents/${ref}/chat`,
  );
  expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();
  expect(screen.queryByRole("tree")).toBeNull();
});

test("a path that doesn't exist offers its nearest folder", async () => {
  mockApi({ ...agentRoutes(), ...filesApi(tree, {}) });
  renderApp(`/agents/${ref}/files/notes/gone.md`, alice);
  expect(await screen.findByText("Nothing at this path")).toBeInTheDocument();
  expect(await screen.findByRole("link", { name: "Open notes" })).toHaveAttribute(
    "href",
    `/agents/${ref}/files/notes`,
  );
});

test("a path whose parents are missing too offers the deepest existing folder", async () => {
  mockApi({ ...agentRoutes(), ...filesApi(tree, {}) });
  renderApp(`/agents/${ref}/files/notes/x/gone.md`, alice);
  expect(await screen.findByText("Nothing at this path")).toBeInTheDocument();
  expect(await screen.findByRole("link", { name: "Open notes" })).toHaveAttribute(
    "href",
    `/agents/${ref}/files/notes`,
  );
});

test("a document title names the open file", async () => {
  mockApi({ ...agentRoutes(), ...filesApi(tree, { "todo.md": textFile("todo.md", "hi", "h1") }) });
  renderApp(`/agents/${ref}/files/todo.md`, alice);
  await waitFor(() => expect(document.title).toBe("todo.md · Files · Lead · Brownie"));
});

test("an unknown agent is not found", async () => {
  mockApi({
    [`GET /api/agents/${refFor("nope")}/files/file?`]: () =>
      json({ error: { code: "agent_not_found", message: "No agent" } }, 404),
  });
  renderApp(`/agents/${refFor("nope")}/files`, alice);
  expect(await screen.findByText("No agent at this link.")).toBeInTheDocument();
});

test("Files opens for a terminated agent and Back goes to its chat", async () => {
  mockApi({
    ...agentRoutes({ status: "terminated", terminatedAt: "2026-11-28T10:00:00.000Z" }),
    ...filesApi(tree, {}),
  });
  renderApp(`/agents/${ref}/files`, alice);
  expect(await screen.findByRole("link", { name: "← @lead" })).toHaveAttribute(
    "href",
    `/agents/${ref}/chat`,
  );
});

test("a page narrower than 46rem shows no tree, a wider one shows it", async () => {
  mockApi({ ...agentRoutes(), ...filesApi(tree, {}) });
  stubPageWidth(700);
  const narrow = renderApp(`/agents/${ref}/files`, alice);
  await screen.findAllByText("notes");
  expect(screen.queryByRole("tree")).toBeNull();
  narrow.unmount();

  stubPageWidth(1440);
  renderApp(`/agents/${ref}/files`, alice);
  expect(await screen.findByRole("tree")).toBeInTheDocument();
});

test("Refresh refetches the open folder", async () => {
  const api = mockApi({ ...agentRoutes(), ...filesApi(tree, {}) });
  renderApp(`/agents/${ref}/files`, alice);
  await screen.findAllByText("notes");
  const listCalls = () =>
    api.calls.filter((c) => c.url.startsWith(`/api/agents/${ref}/files/list?path=`)).length;
  const before = listCalls();
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(listCalls()).toBeGreaterThan(before));
});

test("Refresh shows Refreshing… while the refetch is in flight", async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const base = filesApi(tree, {});
  let hold = false;
  const listKey = `GET /api/agents/${ref}/files/list?`;
  const fileKey = `GET /api/agents/${ref}/files/file?`;
  const wrap = (h: (typeof base)[string]): (typeof base)[string] =>
    (async (b: never, u: never) => {
      if (hold) await gate;
      return h(b, u);
    }) as never;
  mockApi({
    ...agentRoutes(),
    [listKey]: wrap(base[listKey] as never),
    [fileKey]: wrap(base[fileKey] as never),
  });
  renderApp(`/agents/${ref}/files`, alice);
  await screen.findAllByText("notes");
  hold = true;
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(await screen.findByRole("button", { name: "Refreshing…" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  release();
  expect(await screen.findByRole("button", { name: "Refresh" })).not.toHaveAttribute(
    "aria-disabled",
  );
});

const apps = listing("projects/brownie/apps", []);
const deep = {
  "": listing("", [entry("projects", "folder")]),
  projects: listing("projects", [entry("brownie", "folder")]),
  "projects/brownie": listing("projects/brownie", [entry("apps", "folder")]),
  "projects/brownie/apps": apps,
};

test("the breadcrumb links every ancestor and names the current folder", async () => {
  mockApi({ ...agentRoutes(), ...filesApi(deep, {}) });
  renderApp(`/agents/${ref}/files/projects/brownie/apps`, alice);
  const nav = await screen.findByRole("navigation", { name: "Path" });
  for (const name of ["Files", "projects", "brownie"])
    expect(within(nav).getByRole("link", { name })).toBeInTheDocument();
  expect(within(nav).getByText("apps")).toHaveAttribute("aria-current", "page");
});

test("a link's target shows under the path", async () => {
  const linked = { ...root, linkTarget: "/home/u/p" };
  mockApi({ ...agentRoutes(), ...filesApi({ "": linked }, {}) });
  renderApp(`/agents/${ref}/files`, alice);
  expect(
    await screen.findByText((_, el) => el?.tagName === "P" && el.textContent === "→ /home/u/p"),
  ).toBeInTheDocument();
});

test("a listing row opens its folder", async () => {
  mockApi({
    ...agentRoutes(),
    ...filesApi({ ...tree, notes: listing("notes", [entry("todo.md", "file")]) }, {}),
  });
  stubPageWidth(700);
  renderApp(`/agents/${ref}/files`, alice);
  await userEvent.click(await screen.findByRole("link", { name: "notes, folder" }));
  expect(await screen.findByRole("link", { name: "todo.md, file" })).toBeInTheDocument();
  const nav = screen.getByRole("navigation", { name: "Path" });
  expect(within(nav).getByText("notes")).toHaveAttribute("aria-current", "page");
  expect(within(nav).queryByRole("link", { name: "Files" })).toBeNull();
  expect(screen.getByRole("link", { name: "Files" })).toHaveAttribute(
    "href",
    `/agents/${ref}/files`,
  );
});

test.each([
  ["the drill layout", 700],
  ["the tree layout", 1440],
])("hovering a listing row does not read the file (%s)", async (_name, width) => {
  const api = mockApi({
    ...agentRoutes(),
    ...filesApi(
      { "": listing("", [entry("a.txt", "file")]) },
      { "a.txt": textFile("a.txt", "x", "h") },
    ),
  });
  stubPageWidth(width);
  renderApp(`/agents/${ref}/files`, alice);
  const row = (await screen.findAllByRole("link", { name: "a.txt, file" })).at(-1);
  if (!row) throw new Error("no row");
  await userEvent.hover(row);
  // Past the router's intent delay, so a preload would have started by now.
  await new Promise((r) => setTimeout(r, 200));
  expect(api.calls.map((c) => c.url)).not.toContain(`/api/agents/${ref}/files/file?path=a.txt`);
});

test("opening a file whose older answer is cached shows the disk as it is now", async () => {
  mockApi({
    ...agentRoutes(),
    ...filesApi(
      { "": listing("", [entry("a.txt", "file")]) },
      { "a.txt": textFile("a.txt", "new", "h2") },
    ),
  });
  stubPageWidth(700);
  const { queryClient } = renderApp(`/agents/${ref}/files`, alice);
  const link = await screen.findByRole("link", { name: "a.txt, file" });
  queryClient.setQueryData(
    openFileQuery(workspaceRoot(ref), "a.txt").queryKey,
    textFile("a.txt", "old", "h1"),
  );
  await userEvent.click(link);
  const editor = await screen.findByRole("textbox", { name: "a.txt" });
  expect(editor).toHaveTextContent("new");
});

test("a capped folder says it's partial and gives the total", async () => {
  const many = Array.from({ length: 1000 }, (_, i) => entry(`f${i}`, "file"));
  mockApi({ ...agentRoutes(), ...filesApi({ "": listing("", many, 31204) }, {}) });
  stubPageWidth(700);
  renderApp(`/agents/${ref}/files`, alice);
  expect(
    await screen.findByText(
      "Showing 1,000 of 31,204 items. The rest aren't listed; open one by its address.",
    ),
  ).toBeInTheDocument();
});

test("an empty folder says so", async () => {
  mockApi({ ...agentRoutes(), ...filesApi({ "": listing("", []) }, {}) });
  renderApp(`/agents/${ref}/files`, alice);
  expect(await screen.findByText("This folder is empty.")).toBeInTheDocument();
});

test("a name with spaces and # opens by its own URL", async () => {
  const odd = entry("a b#1%.md", "file");
  const api = mockApi({
    ...agentRoutes(),
    ...filesApi(
      { "": listing("", [entry("notes", "folder")]), notes: listing("notes", [odd]) },
      { "notes/a b#1%.md": textFile("notes/a b#1%.md", "x", "h") },
    ),
  });
  stubPageWidth(700);
  const { router } = renderApp(`/agents/${ref}/files/notes`, alice);
  const link = await screen.findByRole("link", { name: "a b#1%.md, file" });
  // The link's URL holds each segment encoded once: # and % are escaped, never %25-of-an-escape.
  expect(link.getAttribute("href")).toBe(`/agents/${ref}/files/notes/a%20b%231%25.md`);
  await userEvent.click(link);
  await waitFor(() =>
    expect(api.calls.map((c) => c.url)).toContain(
      `/api/agents/${ref}/files/file?path=notes%2Fa%20b%231%25.md`,
    ),
  );
  expect(router.state.location.pathname).toBe(`/agents/${ref}/files/notes/a b%231%25.md`);
});

test("a name with non-ASCII letters and ? is encoded once in its URL and opens its own file", async () => {
  const api = mockApi({
    ...agentRoutes(),
    ...filesApi(
      { "": listing("", [entry("ü", "folder")]), ü: listing("ü", [entry("ä?.txt", "file")]) },
      { "ü/ä?.txt": textFile("ü/ä?.txt", "x", "h") },
    ),
  });
  stubPageWidth(700);
  const { router } = renderApp(`/agents/${ref}/files/ü`, alice);
  const link = await screen.findByRole("link", { name: "ä?.txt, file" });
  expect(link.getAttribute("href")).toBe(`/agents/${ref}/files/%C3%BC/%C3%A4%3F.txt`);
  await userEvent.click(link);
  await waitFor(() =>
    expect(api.calls.map((c) => c.url)).toContain(
      `/api/agents/${ref}/files/file?path=%C3%BC%2F%C3%A4%3F.txt`,
    ),
  );
  expect(router.state.location.pathname).toBe(`/agents/${ref}/files/ü/ä%3F.txt`);
});

test("a link to a file named a%41.md opens that file, not aA.md", async () => {
  const api = mockApi({
    ...agentRoutes(),
    ...filesApi(
      { "": listing("", []), x: listing("x", []) },
      { "x/a%41.md": textFile("x/a%41.md", "literal", "h") },
    ),
  });
  renderApp(`/agents/${ref}/files/x/a%2541.md`, alice);
  await waitFor(() =>
    expect(api.calls.map((c) => c.url)).toContain(
      `/api/agents/${ref}/files/file?path=x%2Fa%2541.md`,
    ),
  );
  expect(api.calls.map((c) => c.url)).not.toContain(`/api/agents/${ref}/files/file?path=x%2FaA.md`);
});

test("a narrow page shows an Up button to the parent folder, a wide one does not", async () => {
  const nested = {
    ...deep,
    "projects/brownie/apps": listing("projects/brownie/apps", []),
  };
  mockApi({ ...agentRoutes(), ...filesApi(nested, {}) });
  stubPageWidth(375);
  const narrow = renderApp(`/agents/${ref}/files/projects/brownie/apps`, alice);
  const up = (await screen.findAllByRole("link", { name: "brownie" })).find(
    (l) => !screen.getByRole("navigation", { name: "Path" }).contains(l),
  );
  expect(up).toHaveAttribute("href", `/agents/${ref}/files/projects/brownie`);
  narrow.unmount();

  stubPageWidth(1440);
  renderApp(`/agents/${ref}/files/projects/brownie/apps`, alice);
  await screen.findByRole("navigation", { name: "Path" });
  expect(screen.getAllByRole("link", { name: "brownie" })).toHaveLength(1);
});

test("a path deeper than three folders lists the middle ones under More folders", async () => {
  const dir = "a/b/c/d/e";
  mockApi({ ...agentRoutes(), ...filesApi({ [dir]: listing(dir, []) }, {}) });
  renderApp(`/agents/${ref}/files/${dir}`, alice);
  await userEvent.click(await screen.findByRole("button", { name: "More folders" }));
  expect(await screen.findByRole("menuitem", { name: "b" })).toHaveAttribute(
    "href",
    `/agents/${ref}/files/a/b`,
  );
  expect(screen.getByRole("menuitem", { name: "c" })).toHaveAttribute(
    "href",
    `/agents/${ref}/files/a/b/c`,
  );
});

test("an image previews with its name as alt text and one Download", async () => {
  mockApi({
    ...agentRoutes(),
    ...filesApi({ "": listing("", []) }, { "pic.png": imageFile("pic.png") }),
  });
  renderApp(`/agents/${ref}/files/pic.png`, alice);
  const img = await screen.findByRole("img", { name: "pic.png" });
  // The browser loads the image itself, so a workspace image's src is a signed link.
  expect(img.getAttribute("src")).toMatch(/raw\?path=pic\.png&uid=u1&sid=s1&exp=\d+&sig=sig\d+$/);
  expect(screen.getAllByRole("button", { name: "Download pic.png" })).toHaveLength(1);
  expect(screen.getByText("64 × 48")).toBeInTheDocument();
});

test("a download click starts the download of a freshly signed link", async () => {
  const api = mockApi({
    ...agentRoutes(),
    ...filesApi({ "": listing("", []) }, { "pic.png": imageFile("pic.png") }),
  });
  const started: { href: string; download: string }[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    started.push({
      href: this.getAttribute("href") ?? "",
      download: this.getAttribute("download") ?? "",
    });
  });
  renderApp(`/agents/${ref}/files/pic.png`, alice);
  await userEvent.click(await screen.findByRole("button", { name: "Download pic.png" }));
  await waitFor(() => expect(started).toHaveLength(1));
  expect(started[0]?.href).toMatch(
    /raw\?path=pic\.png&download=1&uid=u1&sid=s1&exp=\d+&sig=sig\d+$/,
  );
  expect(started[0]?.download).toBe("");
  expect(mintRequests(api.calls).flat()).toContain(
    `/api/agents/${ref}/files/raw?path=pic.png&download=1`,
  );
});

test.each([
  [true, "Larger than 1 MB"],
  [false, "This type isn't previewed"],
])("a download-only file (too large: %s) says why: %s", async (tooLarge, reason) => {
  mockApi({
    ...agentRoutes(),
    ...filesApi({ "": listing("", []) }, { "blob.bin": opaqueFile("blob.bin", tooLarge) }),
  });
  renderApp(`/agents/${ref}/files/blob.bin`, alice);
  expect(await screen.findByText(reason)).toBeInTheDocument();
  expect(screen.getAllByRole("button", { name: "Download blob.bin" })).toHaveLength(1);
});

test("a missing path whose parent is missing too settles on the root link", async () => {
  mockApi({ ...agentRoutes(), ...filesApi(tree, {}) });
  renderApp(`/agents/${ref}/files/gone/x.md`, alice);
  expect(await screen.findByText("Nothing at this path")).toBeInTheDocument();
  expect(await screen.findByRole("link", { name: "Open Files" })).toHaveAttribute(
    "href",
    `/agents/${ref}/files`,
  );
});

test("a broken link says its target is missing", async () => {
  const dir = listing("", [entry("dead", "broken", { isLink: true, linkTarget: "/gone/away" })]);
  mockApi({ ...agentRoutes(), ...filesApi({ "": dir }, {}) });
  renderApp(`/agents/${ref}/files/dead`, alice);
  expect(await screen.findByText("Link target missing: /gone/away")).toBeInTheDocument();
  expect(screen.queryByText("Nothing at this path")).toBeNull();
  expect(screen.queryByRole("button", { name: /Download/ })).toBeNull();
});

test("a refused open names the file that failed", async () => {
  mockApi({
    ...agentRoutes(),
    ...filesApi({ "": listing("", []) }, {}),
    [`GET /api/agents/${ref}/files/file?`]: () =>
      json({ error: { code: "fs_error", message: "Permission denied" } }, 422),
  });
  renderApp(`/agents/${ref}/files/secret.txt`, alice);
  const line = await screen.findByText("Couldn't open it: Permission denied");
  expect(line.parentElement?.parentElement).toHaveTextContent("secret.txt");
});

test("a credential-protected file says so, plainly, with no retry", async () => {
  mockApi({
    ...agentRoutes(),
    ...filesApi({ "": listing("", []) }, {}),
    [`GET /api/agents/${ref}/files/file?`]: () =>
      json(
        {
          error: {
            code: "credential_protected",
            message: "This file holds a credential and is never shown.",
          },
        },
        403,
      ),
  });
  renderApp(`/agents/${ref}/files/key.json`, alice);
  const line = await screen.findByText("This file holds a credential and is never shown.");
  expect(line.parentElement).toHaveTextContent("key.json");
  expect(screen.queryByText(/Couldn't open it/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
});

test("a refused read shows the reason and Retry refetches", async () => {
  let calls = 0;
  let refused = true;
  mockApi({
    ...agentRoutes(),
    ...filesApi({ "": listing("", []) }, { "secret.txt": textFile("secret.txt", "hush", "h1") }),
    [`GET /api/agents/${ref}/files/file?`]: () => {
      calls += 1;
      if (refused) return json({ error: { code: "fs_error", message: "Permission denied" } }, 422);
      return json(textFile("secret.txt", "hush", "h1"));
    },
  });
  renderApp(`/agents/${ref}/files/secret.txt`, alice);
  expect(await screen.findByText("Couldn't open it: Permission denied")).toBeInTheDocument();
  const before = calls;
  refused = false;
  await userEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(calls).toBeGreaterThan(before));
  await waitFor(() => expect(screen.queryByText("Couldn't open it: Permission denied")).toBeNull());
  expect(await screen.findByText("hush")).toBeInTheDocument();
});

const nested = {
  "": listing("", [entry("notes", "folder"), entry("a.txt", "file")]),
  notes: listing("notes", [entry("todo.md", "file"), entry("b.txt", "file")]),
};
const nestedFiles = {
  "notes/todo.md": textFile("notes/todo.md", "hi", "h1"),
  "a.txt": textFile("a.txt", "yo", "h2"),
};

async function openNested() {
  const api = mockApi({ ...agentRoutes(), ...filesApi(nested, nestedFiles) });
  const { router } = renderApp(`/agents/${ref}/files/notes/todo.md`, alice);
  const open = await screen.findByRole("treeitem", { name: "todo.md" });
  return { api, open, router };
}

test("a deep link expands its ancestors and marks the open file", async () => {
  const seen: string[] = [];
  let whenFirstResolved: string[] | undefined;
  const base = filesApi(nested, nestedFiles);
  const listKey = `GET /api/agents/${ref}/files/list?`;
  mockApi({
    ...agentRoutes(),
    ...base,
    [listKey]: async (b, url) => {
      seen.push(new URL(url, "http://x").searchParams.get("path") ?? "");
      await new Promise((r) => setTimeout(r, 0));
      whenFirstResolved ??= [...seen];
      return (base[listKey] as (b: unknown, u: string) => Promise<Response>)(b, url);
    },
  });
  renderApp(`/agents/${ref}/files/notes/todo.md`, alice);
  expect(await screen.findByRole("treeitem", { name: "notes" })).toHaveAttribute(
    "aria-expanded",
    "true",
  );
  expect(await screen.findByRole("treeitem", { name: "todo.md" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  expect(whenFirstResolved).toEqual(expect.arrayContaining(["", "notes"]));
});

test("a deep link lists the folders above the file while the file is still loading", async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const base = filesApi(nested, nestedFiles);
  const fileKey = `GET /api/agents/${ref}/files/file?`;
  const api = mockApi({
    ...agentRoutes(),
    ...base,
    [fileKey]: async (b, url) => {
      await gate;
      return (base[fileKey] as (b: unknown, u: string) => Promise<Response>)(b, url);
    },
  });
  renderApp(`/agents/${ref}/files/notes/todo.md`, alice);
  const listed = () =>
    api.calls.filter((c) => c.url.startsWith(`/api/agents/${ref}/files/list?`)).map((c) => c.url);
  await waitFor(() =>
    expect(listed()).toEqual(
      expect.arrayContaining([
        `/api/agents/${ref}/files/list?path=`,
        `/api/agents/${ref}/files/list?path=notes`,
      ]),
    ),
  );
  release();
  await screen.findByRole("treeitem", { name: "todo.md" });
});

test("arrow keys move focus without navigating", async () => {
  const { api, open, router } = await openNested();
  const before = api.calls.length;
  open.focus();
  await userEvent.keyboard("{ArrowDown}");
  expect(screen.getByRole("treeitem", { name: "b.txt" })).toHaveFocus();
  expect(router.state.location.pathname).toBe(`/agents/${ref}/files/notes/todo.md`);
  expect(api.calls).toHaveLength(before);
});

test("Enter opens the focused row", async () => {
  const { router } = await openNested();
  screen.getByRole("treeitem", { name: "a.txt" }).focus();
  await userEvent.keyboard("{Enter}");
  await waitFor(() => expect(router.state.location.pathname).toBe(`/agents/${ref}/files/a.txt`));
  expect(await screen.findByRole("treeitem", { name: "a.txt" })).toHaveAttribute(
    "aria-current",
    "page",
  );
});

test("Right expands a folder and Left collapses it", async () => {
  const api = mockApi({
    ...agentRoutes(),
    ...filesApi(
      {
        ...nested,
        "": listing("", [entry("docs", "folder"), entry("a.txt", "file")]),
        docs: listing("docs", [entry("x.md", "file")]),
      },
      { "a.txt": textFile("a.txt", "hi", "h1") },
    ),
  });
  renderApp(`/agents/${ref}/files/a.txt`, alice);
  const docs = await screen.findByRole("treeitem", { name: "docs" });
  docs.focus();
  await userEvent.keyboard("{ArrowRight}");
  expect(docs).toHaveAttribute("aria-expanded", "true");
  expect(await screen.findByRole("treeitem", { name: "x.md" })).toBeInTheDocument();
  await userEvent.keyboard("{ArrowLeft}");
  expect(docs).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByRole("treeitem", { name: "x.md" })).toBeNull();
  expect(api.calls.some((c) => c.url.startsWith(`/api/agents/${ref}/files/file?path=docs`))).toBe(
    false,
  );
});

test("the chevron toggles without navigating", async () => {
  mockApi({ ...agentRoutes(), ...filesApi(nested, { "a.txt": textFile("a.txt", "hi", "h1") }) });
  const { router } = renderApp(`/agents/${ref}/files/a.txt`, alice);
  await screen.findByRole("treeitem", { name: "notes" });
  await userEvent.click(screen.getByLabelText("Expand notes", { selector: "[aria-hidden]" }));
  expect(await screen.findByRole("treeitem", { name: "todo.md" })).toBeInTheDocument();
  expect(router.state.location.pathname).toBe(`/agents/${ref}/files/a.txt`);
  await userEvent.click(screen.getByLabelText("Collapse notes", { selector: "[aria-hidden]" }));
  expect(screen.queryByRole("treeitem", { name: "todo.md" })).toBeNull();
});

test("a capped folder's rows report the full set size", async () => {
  mockApi({
    ...agentRoutes(),
    ...filesApi({ "": listing("", [entry("a.txt", "file")], 1005) }, {}),
  });
  renderApp(`/agents/${ref}/files`, alice);
  expect(await screen.findByRole("treeitem", { name: "a.txt" })).toHaveAttribute(
    "aria-setsize",
    "1005",
  );
  expect(
    within(screen.getByRole("tree")).getByText(
      "Showing 1 of 1,005 items. The rest aren't listed; open one by its address.",
    ),
  ).toBeInTheDocument();
});

test("a folder that fails to load offers Retry", async () => {
  let fail = true;
  const base = filesApi(nested, {});
  const listKey = `GET /api/agents/${ref}/files/list?`;
  mockApi({
    ...agentRoutes(),
    ...base,
    [listKey]: (b, url) =>
      fail && url.includes("path=notes")
        ? json({ error: { code: "internal", message: "Disk error" } }, 500)
        : (base[listKey] as (b: unknown, u: string) => Response)(b, url),
  });
  renderApp(`/agents/${ref}/files/a.txt`, alice);
  await userEvent.click(
    await screen.findByLabelText("Expand notes", { selector: "[aria-hidden]" }),
  );
  const tree = screen.getByRole("tree");
  expect(await within(tree).findByText("Couldn't load")).toBeInTheDocument();
  fail = false;
  await userEvent.click(within(tree).getByRole("button", { name: "Retry" }));
  expect(await screen.findByRole("treeitem", { name: "todo.md" })).toBeInTheDocument();
});

test("a broken entry's tooltip and second line say its target is missing", async () => {
  const dir = listing("", [entry("dead", "broken", { isLink: true, linkTarget: "/gone/away" })]);
  mockApi({ ...agentRoutes(), ...filesApi({ "": dir }, {}) });
  renderApp(`/agents/${ref}/files`, alice);
  expect(
    await screen.findByRole("treeitem", { name: "dead, link, target missing" }),
  ).toHaveAttribute("title", "dead, target missing");
  expect(screen.getByText("Link · target missing")).toBeInTheDocument();
});

test("a link row is named with its target", async () => {
  mockApi({
    ...agentRoutes(),
    ...filesApi(
      { "": listing("", [entry("outside", "file", { isLink: true, linkTarget: "/tmp/x" })]) },
      {},
    ),
  });
  renderApp(`/agents/${ref}/files`, alice);
  expect(
    await screen.findByRole("treeitem", { name: "outside, link to /tmp/x" }),
  ).toBeInTheDocument();
});

const deepTree = {
  "": listing("", [entry("notes", "folder"), entry("a.txt", "file")]),
  notes: listing("notes", [entry("sub", "folder"), entry("b.txt", "file")]),
  "notes/sub": listing("notes/sub", [entry("c.md", "file")]),
};
const deepFiles = {
  "notes/sub/c.md": textFile("notes/sub/c.md", "c", "h1"),
  "a.txt": textFile("a.txt", "yo", "h2"),
};

test("an open file's ancestors collapse with the chevron and stay collapsed", async () => {
  mockApi({ ...agentRoutes(), ...filesApi(deepTree, deepFiles) });
  renderApp(`/agents/${ref}/files/notes/sub/c.md`, alice);
  await screen.findByRole("treeitem", { name: "c.md" });
  await userEvent.click(screen.getByLabelText("Collapse sub", { selector: "[aria-hidden]" }));
  expect(screen.queryByRole("treeitem", { name: "c.md" })).toBeNull();
  expect(screen.getByRole("treeitem", { name: "b.txt" })).toBeInTheDocument();
});

test("Left collapses an open ancestor of the open file", async () => {
  mockApi({ ...agentRoutes(), ...filesApi(deepTree, deepFiles) });
  renderApp(`/agents/${ref}/files/notes/sub/c.md`, alice);
  await screen.findByRole("treeitem", { name: "c.md" });
  const notes = screen.getByRole("treeitem", { name: "notes" });
  notes.focus();
  await userEvent.keyboard("{ArrowLeft}");
  expect(notes).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByRole("treeitem", { name: "sub" })).toBeNull();
});

test("a new open path re-adds its ancestors", async () => {
  mockApi({ ...agentRoutes(), ...filesApi(deepTree, deepFiles) });
  const { router } = renderApp(`/agents/${ref}/files/notes/sub/c.md`, alice);
  await screen.findByRole("treeitem", { name: "c.md" });
  await userEvent.click(screen.getByLabelText("Collapse notes", { selector: "[aria-hidden]" }));
  expect(screen.queryByRole("treeitem", { name: "b.txt" })).toBeNull();
  await router.navigate({ to: "/agents/$ref/files/$", params: { ref, _splat: "notes/b.txt" } });
  expect(await screen.findByRole("treeitem", { name: "b.txt" })).toHaveAttribute(
    "aria-current",
    "page",
  );
});

test("Left on a file moves focus to its parent folder", async () => {
  mockApi({ ...agentRoutes(), ...filesApi(deepTree, deepFiles) });
  renderApp(`/agents/${ref}/files/notes/sub/c.md`, alice);
  const file = await screen.findByRole("treeitem", { name: "c.md" });
  file.focus();
  await userEvent.keyboard("{ArrowLeft}");
  expect(screen.getByRole("treeitem", { name: "sub" })).toHaveFocus();
});

test("typing a name jumps to the matching row", async () => {
  mockApi({ ...agentRoutes(), ...filesApi(nested, nestedFiles) });
  renderApp(`/agents/${ref}/files/notes/todo.md`, alice);
  (await screen.findByRole("treeitem", { name: "todo.md" })).focus();
  await userEvent.keyboard("b");
  expect(screen.getByRole("treeitem", { name: "b.txt" })).toHaveFocus();
});

test("focus falls back to the parent when its row's folder collapses", async () => {
  mockApi({ ...agentRoutes(), ...filesApi(deepTree, deepFiles) });
  renderApp(`/agents/${ref}/files/notes/sub/c.md`, alice);
  (await screen.findByRole("treeitem", { name: "c.md" })).focus();
  await userEvent.click(screen.getByLabelText("Collapse notes", { selector: "[aria-hidden]" }));
  expect(screen.getByRole("treeitem", { name: "notes" })).toHaveAttribute("tabindex", "0");
});

test("Enter on Retry retries and does not navigate", async () => {
  let fail = true;
  const base = filesApi(nested, {});
  const listKey = `GET /api/agents/${ref}/files/list?`;
  mockApi({
    ...agentRoutes(),
    ...base,
    [listKey]: (b, url) =>
      fail && url.includes("path=notes")
        ? json({ error: { code: "internal", message: "Disk error" } }, 500)
        : (base[listKey] as (b: unknown, u: string) => Response)(b, url),
  });
  const { router } = renderApp(`/agents/${ref}/files/a.txt`, alice);
  await userEvent.click(
    await screen.findByLabelText("Expand notes", { selector: "[aria-hidden]" }),
  );
  const retry = await within(screen.getByRole("tree")).findByRole("button", { name: "Retry" });
  fail = false;
  retry.focus();
  await userEvent.keyboard("{Enter}");
  expect(await screen.findByRole("treeitem", { name: "todo.md" })).toBeInTheDocument();
  expect(router.state.location.pathname).toBe(`/agents/${ref}/files/a.txt`);
});

const drillTree = {
  "": listing("", [entry("notes", "folder")]),
  notes: listing("notes", [entry("a.md", "file"), entry("b.md", "file")]),
};
const drillFiles = {
  "notes/a.md": textFile("notes/a.md", "hi", "h1"),
  "notes/b.md": textFile("notes/b.md", "yo", "h2"),
};

test("in the drill layout, opening a file focuses its name", async () => {
  mockApi({ ...agentRoutes(), ...filesApi(drillTree, drillFiles) });
  stubPageWidth(375);
  renderApp(`/agents/${ref}/files/notes`, alice);
  await userEvent.click(await screen.findByRole("link", { name: "a.md, file" }));
  const name = await screen.findByRole("heading", { level: 2, name: "a.md" });
  await waitFor(() => expect(name).toHaveFocus());
});

test("a folder opens at its top, not where the folder before it was scrolled", async () => {
  mockApi({ ...agentRoutes(), ...filesApi(drillTree, drillFiles) });
  stubPageWidth(375);
  renderApp(`/agents/${ref}/files`, alice);
  const link = await screen.findByRole("link", { name: "notes, folder" });
  const scroller = link.closest<HTMLElement>("[data-pane-scroll]");
  if (!scroller) throw new Error("no scroller");
  scroller.scrollTop = 300;
  await userEvent.click(link);
  await screen.findByRole("link", { name: "b.md, file" });
  const next = screen
    .getByRole("link", { name: "b.md, file" })
    .closest<HTMLElement>("[data-pane-scroll]");
  expect(next?.scrollTop).toBe(0);
});

test("Up returns focus to the row it came from", async () => {
  mockApi({ ...agentRoutes(), ...filesApi(drillTree, drillFiles) });
  stubPageWidth(375);
  renderApp(`/agents/${ref}/files/notes`, alice);
  await userEvent.click(await screen.findByRole("link", { name: "b.md, file" }));
  await screen.findByRole("heading", { level: 2, name: "b.md" });
  const path = screen.getByRole("navigation", { name: "Path" });
  const up = screen.getAllByRole("link", { name: "notes" }).find((l) => !path.contains(l));
  await userEvent.click(up as HTMLElement);
  const row = await screen.findByRole("link", { name: "b.md, file" });
  await waitFor(() => expect(row).toHaveFocus());
});

test("in the drill layout, opening a folder focuses its name", async () => {
  mockApi({ ...agentRoutes(), ...filesApi(drillTree, drillFiles) });
  stubPageWidth(375);
  renderApp(`/agents/${ref}/files`, alice);
  await userEvent.click(await screen.findByRole("link", { name: "notes, folder" }));
  const name = await screen.findByRole("heading", { level: 2, name: "notes" });
  await waitFor(() => expect(name).toHaveFocus());
});

test("in the tree layout, opening an item from the listing keeps focus in the tree, on its open row", async () => {
  mockApi({ ...agentRoutes(), ...filesApi(drillTree, drillFiles) });
  stubPageWidth(1440);
  renderApp(`/agents/${ref}/files/notes`, alice);
  const link = (await screen.findAllByRole("link", { name: "a.md, file" }))[0] as HTMLElement;
  await userEvent.click(link);
  const name = await screen.findByRole("heading", { level: 2, name: "a.md" });
  const row = await screen.findByRole("treeitem", { name: "a.md" });
  await waitFor(() => expect(row).toHaveFocus());
  expect(name).not.toHaveFocus();
});

// jsdom has no Range geometry; a focused CodeMirror measures its cursor and selection with it.
Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

async function openTodo(content = "hi", over: Record<string, Handler> = {}) {
  const api = mockApi({
    ...agentRoutes(),
    ...filesApi(nested, { "notes/todo.md": textFile("notes/todo.md", content, "h1") }),
    ...over,
  });
  const { queryClient, router } = renderApp(`/agents/${ref}/files/notes/todo.md`, alice);
  // A workspace markdown file opens in Source, where the edits below are made.
  await screen.findByRole("radio", { name: "Source" });
  // The lazy chunk replaces the textarea fallback; typing waits for the editor.
  const editor = await waitFor(() => {
    const el = screen.getByRole("textbox", { name: "todo.md" });
    expect(EditorView.findFromDOM(el)).not.toBeNull();
    return el;
  });
  return { api, editor, queryClient, router };
}
const putUrl = `/api/agents/${ref}/files/file?path=notes%2Ftodo.md&baseHash=h1`;
const putSaved = {
  [`PUT ${putUrl}`]: () => json({ hash: "h2", size: 4, modifiedAt: "2026-11-30T10:00:00.000Z" }),
};

test("editing then Save changes writes the text with the opened hash", async () => {
  const { api, editor } = await openTodo("hi", putSaved);
  await userEvent.click(editor);
  await userEvent.keyboard("!!");
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  expect(await screen.findByText("Saved.")).toBeInTheDocument();
  const put = api.calls.find((c) => c.method === "PUT");
  expect(put).toEqual({ method: "PUT", url: putUrl, body: "!!hi" });
  expect(screen.getByRole("textbox", { name: "todo.md" })).toHaveFocus();
});

test("Mod-s saves", async () => {
  const { api, editor } = await openTodo("hi", putSaved);
  await userEvent.click(editor);
  await userEvent.keyboard("x{Control>}s{/Control}");
  expect(await screen.findByText("Saved.")).toBeInTheDocument();
  expect(api.calls.filter((c) => c.method === "PUT")).toHaveLength(1);
});

test("Discard restores the file and Undo brings the edits back", async () => {
  const { editor } = await openTodo();
  await userEvent.click(editor);
  await userEvent.keyboard("!!");
  await userEvent.click(screen.getByRole("button", { name: "Discard" }));
  expect(await screen.findByText(/Discarded/)).toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "todo.md" })).toHaveFocus();
  expect(screen.getByRole("textbox", { name: "todo.md" })).toHaveTextContent("hi");
  expect(screen.getByRole("textbox", { name: "todo.md" })).not.toHaveTextContent("!!hi");
  await userEvent.click(screen.getByRole("button", { name: "Undo" }));
  expect(screen.getByRole("textbox", { name: "todo.md" })).toHaveTextContent("!!hi");
});

test("an untouched CRLF file isn't dirty", async () => {
  await openTodo("a\r\nb");
  expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
});

test("leaving with unsaved edits asks, and cancelling keeps them", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  mockApi({
    ...agentRoutes(),
    ...filesApi(nested, { "notes/todo.md": textFile("notes/todo.md", "hi", "h1") }),
  });
  const { router } = renderApp(`/agents/${ref}/files/notes`, alice);
  await userEvent.click(
    (await screen.findAllByRole("link", { name: "todo.md, file" }))[0] as HTMLElement,
  );
  await userEvent.click(await screen.findByRole("radio", { name: "Source" }));
  const editor = await waitFor(() => {
    const el = screen.getByRole("textbox", { name: "todo.md" });
    expect(EditorView.findFromDOM(el)).not.toBeNull();
    return el;
  });
  await userEvent.click(editor);
  await userEvent.keyboard("!!");
  const open = `/agents/${ref}/files/notes/todo.md`;
  const path = screen.getByRole("navigation", { name: "Path" });
  await userEvent.click(within(path).getByRole("link", { name: "notes" }));
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(router.state.location.pathname).toBe(open);
  expect(screen.getByRole("textbox", { name: "todo.md" })).toHaveTextContent("!!hi");
  confirm.mockRestore();
});

test("another agent's file at the same path does not start from this agent's draft", async () => {
  vi.spyOn(window, "confirm").mockReturnValue(true);
  const other = refFor("other");
  mockApi({
    ...agentRoutes(),
    ...filesApi(nested, { "notes/todo.md": textFile("notes/todo.md", "mine", "h1") }),
    [`GET /api/agents/${other}`]: () => json(detail({ handle: "other", displayName: "Other" })),
    ...filesApi(nested, { "notes/todo.md": textFile("notes/todo.md", "theirs", "h9") }, other),
  });
  const { router } = renderApp(`/agents/${ref}/files/notes/todo.md`, alice);
  await userEvent.click(await screen.findByRole("radio", { name: "Source" }));
  const editor = await waitFor(() => {
    const el = screen.getByRole("textbox", { name: "todo.md" });
    expect(EditorView.findFromDOM(el)).not.toBeNull();
    return el;
  });
  await userEvent.click(editor);
  await userEvent.keyboard("!!");
  await act(async () => {
    await router.navigate({
      to: "/agents/$ref/files/$",
      params: { ref: other, _splat: "notes/todo.md" },
    });
  });
  await waitFor(() =>
    expect(screen.getByRole("textbox", { name: "todo.md" })).toHaveTextContent("theirs"),
  );
  expect(screen.getByRole("textbox", { name: "todo.md" })).not.toHaveTextContent("!!");
});

test("a refused save shows the OS reason and keeps the edits", async () => {
  const { editor } = await openTodo("hi", {
    [`PUT ${putUrl}`]: () =>
      json({ error: { code: "fs_error", message: "Permission denied" } }, 422),
  });
  await userEvent.click(editor);
  await userEvent.keyboard("!!");
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  expect(await screen.findByText("Permission denied")).toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "todo.md" })).toHaveTextContent("!!hi");
});

test("typing into a CRLF file saves it with its CRLF endings", async () => {
  const { api, editor } = await openTodo("a\r\nb", putSaved);
  await userEvent.click(editor);
  await userEvent.keyboard("!");
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  expect(await screen.findByText("Saved.")).toBeInTheDocument();
  expect(api.calls.find((c) => c.method === "PUT")?.body).toBe("!a\r\nb");
});

test("undoing edits in a CRLF file makes it clean again", async () => {
  const { editor } = await openTodo("a\r\nb");
  await userEvent.click(editor);
  await userEvent.keyboard("!");
  expect(screen.getByRole("button", { name: "Save changes" })).not.toHaveAttribute(
    "aria-disabled",
    "true",
  );
  await userEvent.keyboard("{Control>}z{/Control}");
  expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
});

test("a refetch with other line endings mid-edit leaves the next save's endings alone", async () => {
  const { api, editor, queryClient } = await openTodo("a\nb", putSaved);
  await userEvent.click(editor);
  await userEvent.keyboard("!");
  await act(async () => {
    queryClient.setQueryData(
      openFileQuery(workspaceRoot(ref), "notes/todo.md").queryKey,
      textFile("notes/todo.md", "a\r\nb", "h9"),
    );
  });
  await userEvent.keyboard("?");
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  expect(await screen.findByText("Saved.")).toBeInTheDocument();
  expect(api.calls.find((c) => c.method === "PUT")?.body).toBe("!?a\nb");
});

test("typing into a file with only LF endings saves LF", async () => {
  const { api, editor } = await openTodo("a\nb", putSaved);
  await userEvent.click(editor);
  await userEvent.keyboard("!");
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  expect(await screen.findByText("Saved.")).toBeInTheDocument();
  expect(api.calls.find((c) => c.method === "PUT")?.body).toBe("!a\nb");
});

test("typing while a save is in flight leaves the file dirty and not Saved", async () => {
  let land: (r: Response) => void = () => {};
  const { editor } = await openTodo("hi", {
    [`PUT ${putUrl}`]: () => new Promise<Response>((r) => (land = r)),
  });
  await userEvent.click(editor);
  await userEvent.keyboard("!");
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await userEvent.keyboard("?");
  land(json({ hash: "h2", size: 4, modifiedAt: "2026-11-30T10:00:00.000Z" }));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Save changes" })).not.toHaveAttribute(
      "aria-disabled",
      "true",
    ),
  );
  expect(screen.queryByText("Saved.")).not.toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "todo.md" })).toHaveTextContent("!?hi");
});

test("Discard is unavailable while a save is in flight", async () => {
  let land: (r: Response) => void = () => {};
  const { editor } = await openTodo("hi", {
    [`PUT ${putUrl}`]: () => new Promise<Response>((r) => (land = r)),
  });
  await userEvent.click(editor);
  await userEvent.keyboard("!");
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  expect(screen.getByRole("button", { name: "Discard" })).toHaveAttribute("aria-disabled", "true");
  land(json({ hash: "h2", size: 3, modifiedAt: "2026-11-30T10:00:00.000Z" }));
  expect(await screen.findByText("Saved.")).toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "todo.md" })).toHaveTextContent("!hi");
});

test("a conflicting save keeps the edits and doesn't say Saved", async () => {
  const { editor } = await openTodo("hi", {
    [`PUT ${putUrl}`]: () =>
      json(
        { error: { code: "changed_on_disk", message: "Changed on disk", currentHash: "h9" } },
        409,
      ),
  });
  await userEvent.click(editor);
  await userEvent.keyboard("!!");
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Save changes" })).not.toHaveAttribute(
      "aria-disabled",
      "true",
    ),
  );
  expect(await screen.findByText("This file changed on disk since you opened it.")).toBeVisible();
  expect(screen.queryByText("Saved.")).not.toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "todo.md" })).toHaveTextContent("!!hi");
});

const getUrl = `GET /api/agents/${ref}/files/file?`;
const err =
  (code: string, status: number, extra = {}) =>
  () =>
    json({ error: { code, message: code, ...extra } }, status);
const todoAt = (content: string, hash: string) => () =>
  json(textFile("notes/todo.md", content, hash));

type Api = Awaited<ReturnType<typeof openTodo>>["api"];
const gets = (api: Api) =>
  api.calls.filter((c) => c.method === "GET" && c.url.includes("/files/file?")).length;
/** Coming back to the tab, then waiting until the focus check's request was made and answered. */
async function comeBackAndCheck(api: Api) {
  const before = gets(api);
  await comeBack();
  await waitFor(() => expect(gets(api)).toBeGreaterThan(before));
  await act(async () => {
    await new Promise((r) => setTimeout(r, 50));
  });
}

async function comeBack() {
  await act(async () => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
}
const type = async (editor: HTMLElement, text: string) => {
  await userEvent.click(editor);
  await userEvent.keyboard(text);
};
const note = (text: string) =>
  screen.findByText(
    (_, el) => el?.getAttribute("role") === "status" && !!el.textContent?.startsWith(text),
  );

test("coming back to a changed file offers Reload", async () => {
  const { api, editor } = await openTodo("hi");
  api.on(getUrl, todoAt("by agent", "h2"));
  await comeBack();
  await note("Changed on disk ·");
  expect(editor).toHaveTextContent("hi");
  await userEvent.click(screen.getByRole("button", { name: "Reload" }));
  await waitFor(() => expect(editor).toHaveTextContent("by agent"));
});

test("a changed file with unsaved edits keeps them", async () => {
  const { api, editor } = await openTodo("hi");
  await type(editor, "!!");
  api.on(getUrl, todoAt("by agent", "h2"));
  await comeBack();
  await note("Changed on disk. Your edits are kept.");
  expect(editor).toHaveTextContent("!!hi");
  await userEvent.click(screen.getByRole("button", { name: "Reload" }));
  await waitFor(() => expect(editor).toHaveTextContent("by agent"));
  expect(await screen.findByText(/Reloaded from disk/)).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Undo" }));
  await waitFor(() => expect(editor).toHaveTextContent("!!hi"));
});

test("saving over an agent's change is a conflict that takes focus", async () => {
  const { api, editor } = await openTodo("hi", {
    [`PUT ${putUrl}`]: err("changed_on_disk", 409, { currentHash: "h2" }),
  });
  await type(editor, "!!");
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  const alert = await screen.findByText("This file changed on disk since you opened it.");
  expect(alert.closest("[role=alert]")).toHaveFocus();
  api.on(`PUT /api/agents/${ref}/files/file?path=notes%2Ftodo.md&baseHash=h2`, () =>
    json({ hash: "h3", size: 4, modifiedAt: "2026-11-30T10:00:00.000Z" }),
  );
  await userEvent.click(screen.getByRole("button", { name: "Overwrite" }));
  expect(await screen.findByText("Saved.")).toBeInTheDocument();
  const puts = api.calls.filter((c) => c.method === "PUT");
  expect(puts.at(-1)).toMatchObject({ body: "!!hi", url: expect.stringContaining("baseHash=h2") });
});

test("a file deleted on disk can be recreated", async () => {
  const { api, editor } = await openTodo("hi", {
    [`PUT ${putUrl}`]: err("changed_on_disk", 409, { currentHash: null }),
  });
  await type(editor, "!!");
  api.on(getUrl, err("path_not_found", 404));
  await comeBack();
  await note("Deleted on disk. Your edits are kept.");
  expect(editor).toHaveTextContent("!!hi");
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  expect(await screen.findByText("This file was deleted on disk.")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
  api.on(`PUT /api/agents/${ref}/files/file?path=notes%2Ftodo.md&baseHash=none`, () =>
    json({ hash: "h5", size: 4, modifiedAt: "2026-11-30T10:00:00.000Z" }),
  );
  await userEvent.click(screen.getByRole("button", { name: "Recreate file" }));
  expect(await screen.findByText("Saved.")).toBeInTheDocument();
  expect(api.calls.filter((c) => c.method === "PUT").at(-1)?.url).toContain("baseHash=none");
});

test("a workspace deleted under a draft keeps the draft", async () => {
  const { api, editor } = await openTodo("hi");
  await type(editor, "!!");
  api.on(getUrl, err("workspace_deleted", 404));
  await comeBack();
  expect(
    await screen.findAllByText("This workspace was deleted. Your edits are kept."),
  ).not.toHaveLength(0);
  expect(screen.queryByRole("heading", { name: "This workspace was deleted" })).toBeNull();
  expect(screen.queryByRole("link", { name: "Back to Lead" })).toBeNull();
  expect(editor).toHaveTextContent("!!hi");
});

test("a deleted workspace under a clean text file shows the full page", async () => {
  const { api } = await openTodo("hi");
  api.on(getUrl, err("workspace_deleted", 404));
  await comeBackAndCheck(api);
  expect(await screen.findByText("This workspace was deleted")).toBeInTheDocument();
  expect(screen.getByText("Its files are no longer on this host.")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Back to Lead" })).toBeInTheDocument();
  expect(screen.queryByRole("tree")).toBeNull();
  expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();
  expect(screen.queryByRole("textbox", { name: "todo.md" })).toBeNull();
});

test("a deleted workspace under a held draft keeps the page, the tree and the edits", async () => {
  const { api, editor } = await openTodo("hi");
  await type(editor, "!!");
  api.on(getUrl, err("workspace_deleted", 404));
  await comeBackAndCheck(api);
  expect(
    await screen.findAllByText("This workspace was deleted. Your edits are kept."),
  ).not.toHaveLength(0);
  expect(screen.getByRole("tree")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Refresh" })).toBeInTheDocument();
  expect(editor).toHaveTextContent("!!hi");
});

test.each([
  ["an image", "pic.png", imageFile("pic.png")],
  ["a folder", "notes", undefined],
])("a deleted workspace under %s shows the full page", async (_, path, file) => {
  const api = mockApi({
    ...agentRoutes(),
    ...filesApi(nested, file ? { [path]: file } : {}),
  });
  renderApp(`/agents/${ref}/files/${path}`, alice);
  await screen.findByRole("tree");
  api.on(getUrl, err("workspace_deleted", 404));
  await comeBackAndCheck(api as Api);
  expect(await screen.findByText("This workspace was deleted")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Back to Lead" })).toBeInTheDocument();
  expect(screen.queryByRole("tree")).toBeNull();
  expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();
});

test("a save into a deleted workspace says so and keeps the draft", async () => {
  const { api, editor } = await openTodo("hi", {
    [`PUT ${putUrl}`]: err("workspace_deleted", 404),
  });
  await type(editor, "!!");
  api.on(getUrl, err("workspace_deleted", 404));
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  expect(
    await screen.findAllByText("This workspace was deleted. Your edits are kept."),
  ).not.toHaveLength(0);
  expect(editor).toHaveTextContent("!!hi");
});

test("the focus check never replaces a conflict", async () => {
  const { api, editor } = await openTodo("hi", {
    [`PUT ${putUrl}`]: err("changed_on_disk", 409, { currentHash: "h2" }),
  });
  await type(editor, "!!");
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await screen.findByText("This file changed on disk since you opened it.");
  api.on(getUrl, todoAt("by agent", "h2"));
  await comeBackAndCheck(api);
  expect(screen.getByText("This file changed on disk since you opened it.")).toBeInTheDocument();
  expect(screen.queryByText(/^Changed on disk/)).toBeNull();
  expect(editor).toHaveTextContent("!!hi");
});

test("a file that vanishes while it has edits stays an editor", async () => {
  const { api, editor } = await openTodo("hi");
  await type(editor, "!!");
  api.on(getUrl, err("path_not_found", 404));
  await comeBack();
  await note("Deleted on disk. Your edits are kept.");
  expect(screen.queryByText("Nothing at this path")).toBeNull();
  expect(editor).toHaveTextContent("!!hi");
});

test("a file that becomes an image while it has edits keeps the editor", async () => {
  const { api, editor } = await openTodo("hi");
  await type(editor, "!!");
  api.on(getUrl, () => json(imageFile("notes/todo.md")));
  await comeBack();
  await note("This file isn't text on disk any more.");
  expect(editor).toHaveTextContent("!!hi");
});

test("your own save is not reported as a change on disk", async () => {
  const { api, editor } = await openTodo("hi", putSaved);
  await type(editor, "!!");
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await screen.findByText("Saved.");
  api.on(getUrl, todoAt("!!hi", "h2"));
  await comeBackAndCheck(api);
  expect(screen.queryByText(/Changed on disk/)).toBeNull();
});

test("recreating a file that vanished leaves the editor with Saved", async () => {
  const { api, editor } = await openTodo("hi", {
    [`PUT ${putUrl}`]: err("changed_on_disk", 409, { currentHash: null }),
  });
  await type(editor, "!!");
  api.on(getUrl, err("path_not_found", 404));
  await comeBackAndCheck(api);
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await screen.findByText("This file was deleted on disk.");
  api.on(`PUT /api/agents/${ref}/files/file?path=notes%2Ftodo.md&baseHash=none`, () =>
    json({ hash: "h5", size: 4, modifiedAt: "2026-11-30T10:00:00.000Z" }),
  );
  await userEvent.click(screen.getByRole("button", { name: "Recreate file" }));
  expect(await screen.findByText("Saved.")).toBeInTheDocument();
  await act(async () => {
    await new Promise((r) => setTimeout(r, 50));
  });
  expect(screen.getByRole("textbox", { name: "todo.md" })).toHaveTextContent("!!hi");
  expect(screen.getByText("Saved.")).toBeInTheDocument();
  expect(screen.queryByText("Nothing at this path")).toBeNull();
  api.on(getUrl, todoAt("!!hi", "h5"));
  await comeBackAndCheck(api);
  expect(screen.queryByText(/Changed on disk|Deleted on disk/)).toBeNull();
});

test("Reload from a changed-on-disk conflict can be undone", async () => {
  const { api, editor } = await openTodo("hi", {
    [`PUT ${putUrl}`]: err("changed_on_disk", 409, { currentHash: "h2" }),
  });
  await type(editor, "!!");
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await screen.findByText("This file changed on disk since you opened it.");
  api.on(getUrl, todoAt("by agent", "h2"));
  await userEvent.click(screen.getByRole("button", { name: "Reload" }));
  await waitFor(() => expect(editor).toHaveTextContent("by agent"));
  await userEvent.click(await screen.findByRole("button", { name: "Undo" }));
  await waitFor(() => expect(editor).toHaveTextContent("!!hi"));
});

test("Discard while the file is gone keeps the editor and its Undo", async () => {
  const { api, editor } = await openTodo("hi");
  await type(editor, "!!");
  api.on(getUrl, err("path_not_found", 404));
  await comeBackAndCheck(api);
  await userEvent.click(screen.getByRole("button", { name: "Discard" }));
  await waitFor(() => expect(editor).toHaveTextContent("hi"));
  expect(screen.queryByText("Nothing at this path")).toBeNull();
  await userEvent.click(await screen.findByRole("button", { name: "Undo" }));
  await waitFor(() => expect(editor).toHaveTextContent("!!hi"));
});

const conflictAt = (currentHash: string | null) => err("changed_on_disk", 409, { currentHash });
const conflicted = async (currentHash: string | null = "h2") => {
  const opened = await openTodo("hi", { [`PUT ${putUrl}`]: conflictAt(currentHash) });
  await type(opened.editor, "!!");
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await screen.findByText(/changed on disk since you opened it|deleted on disk\./);
  return opened;
};
const putsOf = (api: Api) => api.calls.filter((c) => c.method === "PUT");

test("Discard after a conflict clears it, so Overwrite can't write the old text over the agent's", async () => {
  const { api, editor } = await conflicted();
  await userEvent.click(screen.getByRole("button", { name: "Discard" }));
  await waitFor(() => expect(editor).toHaveTextContent("hi"));
  expect(screen.queryByText(/changed on disk since you opened it/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Overwrite" })).toBeNull();
  expect(putsOf(api)).toHaveLength(1);
});

test("Discard after a deleted-on-disk conflict clears it, so Recreate file can't write the old text", async () => {
  const { api, editor } = await conflicted(null);
  await userEvent.click(screen.getByRole("button", { name: "Discard" }));
  await waitFor(() => expect(editor).toHaveTextContent("hi"));
  expect(screen.queryByText(/deleted on disk\./)).toBeNull();
  expect(screen.queryByRole("button", { name: "Recreate file" })).toBeNull();
  expect(putsOf(api)).toHaveLength(1);
});

test("Overwrite is unavailable once the edits are typed back to the saved text", async () => {
  const { api, editor } = await conflicted();
  await userEvent.click(editor);
  await userEvent.keyboard("{Control>}a{/Control}hi");
  const overwrite = screen.getByRole("button", { name: "Overwrite" });
  expect(overwrite).toHaveAttribute("aria-disabled", "true");
  await userEvent.click(overwrite);
  expect(putsOf(api)).toHaveLength(1);
});

test("Reload and Overwrite are unavailable while a save is in flight, and Reload keeps the typed text", async () => {
  const { api, editor } = await conflicted();
  let land: (r: Response) => void = () => {};
  api.on(
    `PUT /api/agents/${ref}/files/file?path=notes%2Ftodo.md&baseHash=h2`,
    () => new Promise<Response>((r) => (land = r)),
  );
  await userEvent.click(screen.getByRole("button", { name: "Overwrite" }));
  const reload = screen.getByRole("button", { name: "Reload" });
  expect(reload).toHaveAttribute("aria-disabled", "true");
  expect(screen.getByRole("button", { name: "Overwrite" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  const before = gets(api);
  api.on(getUrl, todoAt("by agent", "h3"));
  await userEvent.click(reload);
  expect(gets(api)).toBe(before);
  land(json({ hash: "h4", size: 5, modifiedAt: "2026-11-30T10:00:00.000Z" }));
  expect(await screen.findByText("Saved.")).toBeInTheDocument();
  expect(editor).toHaveTextContent("!!hi");
});

test("Save is unavailable while a reload is in flight", async () => {
  const { api, editor } = await openTodo("hi", putSaved);
  await type(editor, "!!");
  api.on(getUrl, todoAt("by agent", "h2"));
  await comeBack();
  const reload = await screen.findByRole("button", { name: "Reload" });
  const disk = later<Response>();
  api.on(getUrl, () => disk.promise);
  await userEvent.click(reload);
  const save = screen.getByRole("button", { name: "Save changes" });
  expect(save).toHaveAttribute("aria-disabled", "true");
  await userEvent.click(save);
  expect(putsOf(api)).toHaveLength(0);
  disk.settle(json(textFile("notes/todo.md", "by agent", "h2")));
  await waitFor(() => expect(editor).toHaveTextContent("by agent"));
  await userEvent.click(await screen.findByRole("button", { name: "Undo" }));
  await waitFor(() => expect(editor).toHaveTextContent("!!hi"));
});

test("a focus check that was already running when your save landed does not report it as a change", async () => {
  const { api, editor } = await openTodo("hi", putSaved);
  await type(editor, "!!");
  const disk = later<Response>();
  api.on(getUrl, () => disk.promise);
  await comeBack();
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  expect(await screen.findByText("Saved.")).toBeInTheDocument();
  // The check read the disk before the save; it answers now, with the old text.
  await settleSoon(() => disk.settle(json(textFile("notes/todo.md", "hi", "h1"))));
  expect(screen.queryByText(/Changed on disk/)).toBeNull();
});

test("Reload from the conflict block puts focus in the editor", async () => {
  const { api, editor } = await conflicted();
  api.on(getUrl, todoAt("by agent", "h2"));
  await userEvent.click(screen.getByRole("button", { name: "Reload" }));
  await waitFor(() => expect(editor).toHaveTextContent("by agent"));
  expect(editor).toHaveFocus();
});

test("Reload from the Changed on disk note puts focus in the editor", async () => {
  const { api, editor } = await openTodo("hi");
  api.on(getUrl, todoAt("by agent", "h2"));
  await comeBack();
  await userEvent.click(await screen.findByRole("button", { name: "Reload" }));
  await waitFor(() => expect(editor).toHaveTextContent("by agent"));
  expect(editor).toHaveFocus();
});

test("Undo after a Reload puts focus in the editor", async () => {
  const { api, editor } = await openTodo("hi");
  await type(editor, "!!");
  api.on(getUrl, todoAt("by agent", "h2"));
  await comeBack();
  await userEvent.click(await screen.findByRole("button", { name: "Reload" }));
  await userEvent.click(await screen.findByRole("button", { name: "Undo" }));
  await waitFor(() => expect(editor).toHaveTextContent("!!hi"));
  expect(editor).toHaveFocus();
});

test("Overwrite puts focus in the editor", async () => {
  const { api, editor } = await conflicted();
  api.on(`PUT /api/agents/${ref}/files/file?path=notes%2Ftodo.md&baseHash=h2`, () =>
    json({ hash: "h3", size: 4, modifiedAt: "2026-11-30T10:00:00.000Z" }),
  );
  await userEvent.click(screen.getByRole("button", { name: "Overwrite" }));
  expect(await screen.findByText("Saved.")).toBeInTheDocument();
  expect(editor).toHaveFocus();
});

test("Recreate file puts focus in the editor", async () => {
  const { api, editor } = await conflicted(null);
  api.on(`PUT /api/agents/${ref}/files/file?path=notes%2Ftodo.md&baseHash=none`, () =>
    json({ hash: "h3", size: 4, modifiedAt: "2026-11-30T10:00:00.000Z" }),
  );
  await userEvent.click(screen.getByRole("button", { name: "Recreate file" }));
  expect(await screen.findByText("Saved.")).toBeInTheDocument();
  expect(editor).toHaveFocus();
});

const bUrl = `GET /api/agents/${ref}/files/file?path=notes%2Fb.txt`;
const bAnswer = () => json(textFile("notes/b.txt", "bee", "hb"));
const goTo = (router: Awaited<ReturnType<typeof openTodo>>["router"], splat: string) =>
  act(async () => {
    await router.navigate({ to: "/agents/$ref/files/$", params: { ref, _splat: splat } });
  });
const editorOf = (name: string) =>
  waitFor(() => {
    const el = screen.getByRole("textbox", { name });
    expect(EditorView.findFromDOM(el)).not.toBeNull();
    return el;
  });
const later = <T,>() => {
  let settle!: (r: T) => void;
  const promise = new Promise<T>((r) => {
    settle = r;
  });
  return { promise, settle };
};
const settleSoon = (fn: () => void) =>
  act(async () => {
    fn();
    await new Promise((r) => setTimeout(r, 50));
  });

test("a save that lands after leaving the file does not touch the next file", async () => {
  vi.spyOn(window, "confirm").mockReturnValue(true);
  const put = later<Response>();
  const { api, editor, router } = await openTodo("hi", { [`PUT ${putUrl}`]: () => put.promise });
  api.on(bUrl, bAnswer);
  await type(editor, "!!");
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await goTo(router, "notes/b.txt");
  const b = await editorOf("b.txt");
  await settleSoon(() =>
    put.settle(json({ hash: "h2", size: 4, modifiedAt: "2026-11-30T10:00:00.000Z" })),
  );
  expect(b).toHaveTextContent("bee");
  expect(screen.queryByText("Saved.")).toBeNull();
  expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
});

test("a conflict that arrives after leaving the file does not show in the next file", async () => {
  vi.spyOn(window, "confirm").mockReturnValue(true);
  const put = later<Response>();
  const { api, editor, router } = await openTodo("hi", { [`PUT ${putUrl}`]: () => put.promise });
  api.on(bUrl, bAnswer);
  await type(editor, "!!");
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await goTo(router, "notes/b.txt");
  const b = await editorOf("b.txt");
  await settleSoon(() => put.settle(err("changed_on_disk", 409, { currentHash: "h9" })()));
  expect(b).toHaveTextContent("bee");
  expect(screen.queryByText("This file changed on disk since you opened it.")).toBeNull();
});

test("a failed reload that ends after leaving the file shows nothing in the next file", async () => {
  vi.spyOn(window, "confirm").mockReturnValue(true);
  const { api, editor, router } = await openTodo("hi");
  api.on(bUrl, bAnswer);
  await type(editor, "!!");
  const reloading = later<Response>();
  api.on(getUrl, todoAt("by agent", "h2"));
  await comeBack();
  await note("Changed on disk");
  api.on(getUrl, () => reloading.promise);
  await userEvent.click(screen.getByRole("button", { name: "Reload" }));
  api.on(bUrl, bAnswer);
  await goTo(router, "notes/b.txt");
  const b = await editorOf("b.txt");
  await settleSoon(() => reloading.settle(err("fs_error", 500)()));
  expect(b).toHaveTextContent("bee");
  expect(screen.queryByText("Couldn't reload.")).toBeNull();
  expect(screen.queryByText("fs_error")).toBeNull();
});

test("a save that lands after leaving and coming back leaves the re-seeded file clean", async () => {
  vi.spyOn(window, "confirm").mockReturnValue(true);
  const put = later<Response>();
  const { api, editor, router } = await openTodo("hi", { [`PUT ${putUrl}`]: () => put.promise });
  api.on(bUrl, bAnswer);
  await type(editor, "!!");
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await goTo(router, "notes/b.txt");
  await editorOf("b.txt");
  await goTo(router, "notes/todo.md");
  const back = await editorOf("todo.md");
  await settleSoon(() =>
    put.settle(json({ hash: "h2", size: 4, modifiedAt: "2026-11-30T10:00:00.000Z" })),
  );
  expect(back).toHaveTextContent("hi");
  expect(screen.queryByText("Saved.")).toBeNull();
  expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
});

test("opening a file that is not cached keeps the tree's expanded folders", async () => {
  const { api, router } = await openTodo("hi");
  expect(await screen.findByRole("treeitem", { name: "b.txt" })).toBeInTheDocument();
  const a = later<Response>();
  api.on(`GET /api/agents/${ref}/files/file?path=a.txt`, () => a.promise.then((r) => r.clone()));
  const going = router.navigate({ to: "/agents/$ref/files/$", params: { ref, _splat: "a.txt" } });
  expect(screen.getByRole("treeitem", { name: "b.txt" })).toBeInTheDocument();
  await settleSoon(() => a.settle(json(textFile("a.txt", "yo", "h2"))));
  await going;
  await editorOf("a.txt");
  expect(screen.getByRole("treeitem", { name: "b.txt" })).toBeInTheDocument();
});

test("a name with a right-to-left override shows it as a visible token in the tree, the listing and the heading", async () => {
  const name = "report‮fdp.exe";
  const shown = "report⟨U+202E⟩fdp.exe";
  mockApi({
    ...agentRoutes(),
    ...filesApi({ "": listing("", [entry(name, "file")]) }, { [name]: textFile(name, "x", "h1") }),
  });
  renderApp(`/agents/${ref}/files`, alice);
  const rows = await screen.findAllByTitle(shown);
  expect(rows.length).toBeGreaterThan(0);
  const list = await screen.findByRole("list", { name: "Files contents" });
  expect(within(list).getByText(shown)).toBeInTheDocument();
  await userEvent.click(within(list).getByRole("link"));
  expect(await screen.findByRole("heading", { level: 2, name: shown })).toBeInTheDocument();
  expect(within(screen.getByRole("navigation", { name: "Path" })).getByText(shown)).toBeVisible();
});

test("a link target with a right-to-left override shows it as a visible token", async () => {
  const linked = { ...root, linkTarget: "/tmp/a‮b" };
  mockApi({ ...agentRoutes(), ...filesApi({ "": linked }, {}) });
  renderApp(`/agents/${ref}/files`, alice);
  expect(await screen.findByText("/tmp/a⟨U+202E⟩b")).toBeInTheDocument();
});

test("in the drill layout a folder's row says Folder and a file's says its size", async () => {
  mockApi({
    ...agentRoutes(),
    ...filesApi({ "": listing("", [entry("notes", "folder"), entry("a.txt", "file")]) }, {}),
  });
  stubPageWidth(375);
  renderApp(`/agents/${ref}/files`, alice);
  expect(await screen.findByRole("link", { name: "notes, folder" })).toHaveTextContent(
    /notes\s*Folder/,
  );
  expect(screen.getByRole("link", { name: "a.txt, file" })).toHaveTextContent(/10 B/);
});

test("the drill layout's strip is an Up button and a menu of every folder above", async () => {
  mockApi({ ...agentRoutes(), ...filesApi({ ...deep, "projects/brownie/apps": apps }, {}) });
  stubPageWidth(375);
  renderApp(`/agents/${ref}/files/projects/brownie/apps`, alice);
  const nav = await screen.findByRole("navigation", { name: "Path" });
  expect(within(nav).queryAllByRole("link")).toHaveLength(0);
  await userEvent.click(within(nav).getByRole("button", { name: "More folders" }));
  for (const [name, href] of [
    ["Files", `/agents/${ref}/files`],
    ["projects", `/agents/${ref}/files/projects`],
    ["brownie", `/agents/${ref}/files/projects/brownie`],
  ] as const)
    expect(await screen.findByRole("menuitem", { name })).toHaveAttribute("href", href);
});

test("the root has no path strip", async () => {
  mockApi({ ...agentRoutes(), ...filesApi(tree, {}) });
  renderApp(`/agents/${ref}/files`, alice);
  await screen.findAllByText("notes");
  expect(screen.queryByRole("navigation", { name: "Path" })).toBeNull();
});

test("a conflict explains its actions, and each action points at the explanation", async () => {
  await conflicted();
  const explanation = /Reload discards your edits and shows the file as it is on disk/;
  expect(screen.getByRole("button", { name: "Reload" })).toHaveAccessibleDescription(explanation);
  expect(screen.getByRole("button", { name: "Overwrite" })).toHaveAccessibleDescription(
    /Overwrite replaces the file on disk with your version/,
  );
});

test("a file deleted on disk explains Recreate file", async () => {
  await conflicted(null);
  expect(screen.getByRole("button", { name: "Recreate file" })).toHaveAccessibleDescription(
    "Recreate file writes your version as a new file.",
  );
});

test("a clean file has no footer, and typing brings it", async () => {
  const { editor } = await openTodo();
  expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Discard" })).toBeNull();
  await userEvent.click(editor);
  await userEvent.keyboard("!");
  expect(screen.getByRole("button", { name: "Save changes" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Discard" })).toBeInTheDocument();
});

test("clicking the open file in the tree doesn't ask to leave", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const { editor } = await openTodo();
  await userEvent.click(editor);
  await userEvent.keyboard("!!");
  await userEvent.click(screen.getByRole("treeitem", { name: "todo.md" }));
  expect(confirm).not.toHaveBeenCalled();
  expect(screen.getByRole("textbox", { name: "todo.md" })).toHaveTextContent("!!hi");
});

async function openMarkdown(content: string) {
  const api = mockApi({
    ...agentRoutes(),
    ...filesApi(nested, { "notes/todo.md": textFile("notes/todo.md", content, "h1") }),
    ...putSaved,
  });
  renderApp(`/agents/${ref}/files/notes/todo.md`, alice);
  return api;
}

test("a workspace markdown file opens in Source", async () => {
  await openMarkdown("# Plan\n\nbody");
  expect(await screen.findByRole("textbox", { name: "todo.md" })).toBeInTheDocument();
  expect(screen.queryByRole("heading", { name: "Plan" })).toBeNull();
});

test("a workspace markdown file opens Rendered once the user picked Rendered", async () => {
  localStorage.setItem("bwn-markdown-view-editable", "rendered");
  await openMarkdown("# Plan\n\nbody");
  expect(await screen.findByRole("heading", { name: "Plan" })).toBeInTheDocument();
  expect(screen.queryByRole("textbox", { name: "todo.md" })).toBeNull();
});

test("text typed in Source shows rendered, with the save bar", async () => {
  await openMarkdown("");
  await userEvent.click(await screen.findByRole("radio", { name: "Source" }));
  await type(await editorOf("todo.md"), "# New");
  await userEvent.click(screen.getByRole("radio", { name: "Rendered" }));
  expect(await screen.findByRole("heading", { name: "New" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Save changes" })).toBeInTheDocument();
});

test("a markdown file with unsaved edits says so when Rendered", async () => {
  await openMarkdown("hi");
  await userEvent.click(await screen.findByRole("radio", { name: "Source" }));
  await type(await editorOf("todo.md"), "!!");
  await userEvent.click(screen.getByRole("radio", { name: "Rendered" }));
  expect(await screen.findByText("Unsaved changes")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Save changes" })).toBeEnabled();
});

test("going back to Source after editing keeps the edit", async () => {
  await openMarkdown("hi");
  await userEvent.click(await screen.findByRole("radio", { name: "Source" }));
  await type(await editorOf("todo.md"), "!!");
  await userEvent.click(screen.getByRole("radio", { name: "Rendered" }));
  await userEvent.click(screen.getByRole("radio", { name: "Source" }));
  expect(await editorOf("todo.md")).toHaveTextContent("!!hi");
});

test("Discard in Rendered puts focus on the file's name, not the page", async () => {
  await openMarkdown("hi");
  await userEvent.click(await screen.findByRole("radio", { name: "Source" }));
  await type(await editorOf("todo.md"), "!!");
  await userEvent.click(screen.getByRole("radio", { name: "Rendered" }));
  await userEvent.click(await screen.findByRole("button", { name: "Discard" }));
  await waitFor(() => expect(screen.queryByText("Unsaved changes")).toBeNull());
  expect(document.body).not.toHaveFocus();
  expect(screen.getByRole("heading", { name: "todo.md" })).toHaveFocus();
});

test("Ctrl+S in Rendered saves the typed text", async () => {
  const api = await openMarkdown("");
  await userEvent.click(await screen.findByRole("radio", { name: "Source" }));
  await type(await editorOf("todo.md"), "# New");
  await userEvent.click(screen.getByRole("radio", { name: "Rendered" }));
  await screen.findByRole("heading", { name: "New" });
  await userEvent.keyboard("{Control>}s{/Control}");
  expect(await screen.findByText("Saved.")).toBeInTheDocument();
  expect(api.calls.find((c) => c.method === "PUT")?.body).toBe("# New");
});

test("saving from Rendered writes the typed text", async () => {
  const api = await openMarkdown("");
  await userEvent.click(await screen.findByRole("radio", { name: "Source" }));
  await type(await editorOf("todo.md"), "# New");
  await userEvent.click(screen.getByRole("radio", { name: "Rendered" }));
  await userEvent.click(await screen.findByRole("button", { name: "Save changes" }));
  expect(await screen.findByText("Saved.")).toBeInTheDocument();
  expect(api.calls.find((c) => c.method === "PUT")?.body).toBe("# New");
});

test("a .txt file has no View control", async () => {
  mockApi({
    ...agentRoutes(),
    ...filesApi(nested, { "notes/b.txt": textFile("notes/b.txt", "bee", "hb") }),
  });
  renderApp(`/agents/${ref}/files/notes/b.txt`, alice);
  await editorOf("b.txt");
  expect(screen.queryByRole("radio", { name: "Source" })).toBeNull();
});

describe("the Download button of a signed link", () => {
  afterEach(() => {
    resetToasts();
    toast.dismiss();
  });
  const downloadMint = (urls: unknown) =>
    (urls as { urls: string[] }).urls.some((u) => u.includes("download=1"));
  /** A mint of the download's link that answers only when `release` is called; other links mint at once. */
  function slowMint() {
    const mint = mintLinks();
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const handler: Handler = async (body, url) => {
      if (downloadMint(body)) await gate;
      return mint(body, url);
    };
    return { handler, release: () => release() };
  }
  const failingMint = (status: number): Handler => {
    const mint = mintLinks();
    return (body, url) =>
      downloadMint(body)
        ? json({ error: { code: "refused", message: "no" } }, status)
        : mint(body, url);
  };
  const open = async () => {
    renderApp(`/agents/${ref}/files/pic.png`, alice);
    return screen.findByRole("button", { name: "Download pic.png" });
  };
  const files = () => filesApi({ "": listing("", []) }, { "pic.png": imageFile("pic.png") });

  test("a second click while the link is being minted starts no second download", async () => {
    const { handler, release } = slowMint();
    const api = mockApi({ ...agentRoutes(), ...files(), "POST /api/links": handler });
    const started = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const button = await open();
    await userEvent.click(button);
    await userEvent.click(button);
    release();
    await waitFor(() => expect(started).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(button).not.toHaveAttribute("aria-busy"));
    expect(
      mintRequests(api.calls)
        .flat()
        .filter((u) => u.includes("download=1")),
    ).toHaveLength(1);
    expect(started).toHaveBeenCalledTimes(1);
  });

  test("the button is busy while minting and shows its spinner only after 200 ms", async () => {
    const { handler, release } = slowMint();
    mockApi({ ...agentRoutes(), ...files(), "POST /api/links": handler });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const button = await open();
    const spinner = () => button.querySelector("svg.lucide-loader-circle");
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      expect(button).not.toHaveAttribute("aria-busy");
      await act(async () => button.click());
      expect(button).toHaveAttribute("aria-busy", "true");
      expect(button).toBeEnabled();
      await act(async () => vi.advanceTimersByTime(150));
      expect(spinner()).toBeNull();
      await act(async () => vi.advanceTimersByTime(100));
      expect(spinner()).not.toBeNull();
      release();
      await act(async () => vi.advanceTimersByTime(10));
      expect(button).not.toHaveAttribute("aria-busy");
      expect(spinner()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  test("a download that fails with 401 shows no toast and takes the signed-out path", async () => {
    mockApi({
      ...agentRoutes(),
      ...files(),
      "POST /api/links": failingMint(401),
      "GET /api/me": () => json({ error: { code: "unauthorized", message: "no" } }, 401),
    });
    const { router } = renderApp(`/agents/${ref}/files/pic.png`, alice);
    await userEvent.click(await screen.findByRole("button", { name: "Download pic.png" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/sign-in"));
    expect(screen.queryByText(/start the download/)).not.toBeInTheDocument();
  });

  test.each([403, 500])("a download that fails with %i shows the retry toast", async (status) => {
    mockApi({ ...agentRoutes(), ...files(), "POST /api/links": failingMint(status) });
    await userEvent.click(await open());
    expect(await screen.findByText("Couldn't start the download. Try again.")).toBeInTheDocument();
  });
});
