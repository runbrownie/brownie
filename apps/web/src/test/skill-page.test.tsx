import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, test, vi } from "vitest";
import { hostGroup, library, skill, source, sourceGroup } from "@/features/skills/fixtures";
import { entry, listing, textFile } from "@/test/files-fixtures";
import { json, mockApi } from "@/test/mock-api";
import { stubPageWidth } from "@/test/page-width";
import { alice, renderApp } from "@/test/render-app";

vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
vi.mock("@/lib/ws", () => ({
  connectWs: () => ({ close() {}, status: () => "open", send: () => true }),
}));

beforeEach(() => {
  stubPageWidth(1440);
  Element.prototype.scrollIntoView = vi.fn();
  localStorage.clear();
});

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;

const detail = (group: string, name: string, extra: Record<string, unknown> = {}) => ({
  ...skill(name),
  group,
  hooks: [],
  users: { agents: [], profiles: [], kits: [] },
  frontmatter: [],
  frontmatterError: null,
  files: { shown: 2, total: 2 },
  ...extra,
});

const LONG = Array.from({ length: 300 }, (_, i) => `echo line-${i}`).join("\n");
const RICH = {
  hooks: [
    { event: "PreToolUse", matcher: "Bash", command: LONG },
    { event: "Stop", matcher: "", command: "echo done" },
  ],
  users: { agents: [{ ref: "ada1", handle: "ada" }], profiles: ["dev", "ops"], kits: ["k1"] },
  files: { shown: 2000, total: 2050 },
};

const GH = source("s1", { kind: "github" });
const FOLDER = source("s2", { kind: "folder", repo: null, path: "/skills", pin: null });

function serve(group: string, name: string, extra: Record<string, unknown> = {}) {
  const base = `/api/library/skills/${encodeURIComponent(group)}/${encodeURIComponent(name)}`;
  return mockApi({
    "GET /api/library/skills": () =>
      json(
        library([
          hostGroup([skill("tdd")]),
          sourceGroup(GH, [skill("gh")]),
          sourceGroup(FOLDER, [skill("fo")]),
        ]),
      ),
    [`GET ${base}`]: () => json(detail(group, name, extra)),
    [`GET ${base}/list?`]: () =>
      json(
        listing(
          "",
          [entry("references", "folder"), entry("scripts", "folder"), entry("SKILL.md", "file")],
          (extra.files as { total: number } | undefined)?.total,
        ),
      ),
    [`GET ${base}/list?path=references`]: () =>
      json(listing("references", [entry("a.md", "file")])),
    [`GET ${base}/file?path=SKILL.md`]: () =>
      json(textFile("SKILL.md", "---\nname: tdd\n---\n# Heading\n\nBody text", "h0")),
    [`GET ${base}/file?path=scripts%2Frun.sh`]: () =>
      json(textFile("scripts/run.sh", "echo hi", "h")),
    [`GET ${base}/file?path=`]: () =>
      json({ path: "", size: 0, modifiedAt: "2026-11-20T10:00:00.000Z", view: { kind: "folder" } }),
  });
}

test("a skill page has the skill's name as its heading and document title", async () => {
  serve("host", "tdd");
  renderApp("/skills/host/tdd", alice);
  expect(await screen.findByRole("heading", { level: 1, name: "tdd" })).toBeInTheDocument();
  await waitFor(() => expect(document.title).toBe("tdd · Skills · Library · Brownie"));
});

test("the sidebar keeps Library current on a skill page", async () => {
  serve("host", "tdd");
  renderApp("/skills/host/tdd", alice);
  await screen.findByRole("heading", { level: 1, name: "tdd" });
  const nav = screen
    .getAllByRole("link", { name: "Library" })
    .find((a) => a.getAttribute("aria-current") === "page");
  expect(nav).toBeDefined();
});

test("a file path in the address opens that file read-only", async () => {
  serve("host", "tdd");
  renderApp("/skills/host/tdd/scripts/run.sh", alice);
  expect(await screen.findByText("echo hi")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  const box = await screen.findByRole("textbox", { name: "run.sh" });
  // The code editor is a read-only textarea until CodeMirror loads, then aria-readonly.
  expect(box).toHaveAttribute("readonly");
});

test("the document title names the open file, then the skill", async () => {
  serve("host", "tdd");
  renderApp("/skills/host/tdd/scripts/run.sh", alice);
  await screen.findByText("echo hi");
  await waitFor(() => expect(document.title).toBe("run.sh · tdd · Skills · Library · Brownie"));
});

test("Home lands on the root row; Enter opens the Overview; ArrowDown goes to the first entry", async () => {
  serve("host", "tdd");
  const { router } = renderApp("/skills/host/tdd/scripts/run.sh", alice);
  const tree = await screen.findByRole("tree");
  await within(tree).findAllByRole("treeitem", { name: "SKILL.md" });
  const last = [...tree.querySelectorAll<HTMLElement>('[role="treeitem"]')].at(-1) as HTMLElement;
  last.focus();
  await userEvent.keyboard("{Home}");
  const root = within(tree).getByRole("treeitem", { name: "tdd" });
  expect(root).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}");
  expect(tree.querySelectorAll('[role="treeitem"]')[1]).toHaveFocus();
  expect(tree.querySelectorAll('[role="treeitem"]')[1]).toHaveAttribute("data-path", "references");
  await userEvent.keyboard("{ArrowUp}{Enter}");
  await waitFor(() => expect(router.state.location.pathname).toBe("/skills/host/tdd"));
});

test("a folder source's skill has Refresh", async () => {
  serve("source:s2", "fo");
  renderApp("/skills/source%3As2/fo", alice);
  expect(await screen.findByRole("button", { name: "Refresh" })).toBeInTheDocument();
});

test("a GitHub source's skill has no Refresh", async () => {
  serve("source:s1", "gh");
  renderApp("/skills/source%3As1/gh", alice);
  await screen.findByRole("heading", { level: 1, name: "gh" });
  expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();
});

test("a direct load of a GitHub skill never shows Refresh, even with a slow Library list", async () => {
  const api = serve("source:s1", "gh");
  api.on("GET /api/library/skills", async () => {
    await new Promise((r) => setTimeout(r, 60));
    return json(library([hostGroup([skill("tdd")]), sourceGroup(GH, [skill("gh")])]));
  });
  let seen = false;
  const look = () => {
    if (screen.queryByRole("button", { name: "Refresh" })) seen = true;
  };
  const obs = new MutationObserver(look);
  obs.observe(document.body, { childList: true, subtree: true });
  renderApp("/skills/source%3As1/gh", alice);
  await screen.findByRole("heading", { level: 1, name: "gh" });
  await screen.findByRole("tree");
  await new Promise((r) => setTimeout(r, 120));
  obs.disconnect();
  look();
  expect(seen).toBe(false);
});

test("the tree leads with a row named for the skill that opens the overview", async () => {
  serve("host", "tdd");
  renderApp("/skills/host/tdd/scripts/run.sh", alice);
  const tree = await screen.findByRole("tree");
  expect(within(tree).getByRole("treeitem", { name: "tdd" })).toHaveAttribute(
    "href",
    "/skills/host/tdd",
  );
});

test("the facts say who uses the skill and that it runs code", async () => {
  serve("host", "tdd", RICH);
  renderApp("/skills/host/tdd", alice);
  expect(await screen.findByText("Used by 1 agent · 2 profiles · 1 kit")).toBeInTheDocument();
  expect(screen.getByText(/Runs code \(2 hooks\)/)).toBeInTheDocument();
});

test("the Overview's frontmatter table counts the hooks the Runs code section shows", async () => {
  const api = serve("host", "tdd", RICH);
  api.on("GET /api/library/skills/host/tdd/file?path=SKILL.md", () =>
    json(textFile("SKILL.md", '---\nname: tdd\nhooks: {"Stop": []}\n---\n# Heading', "h0")),
  );
  renderApp("/skills/host/tdd", alice);
  expect(await screen.findByText("2 hooks · shown above")).toBeInTheDocument();
  expect(screen.getByText("tdd", { selector: "td *, td" })).toBeInTheDocument();
});

test("a skill with no users says so", async () => {
  serve("host", "tdd");
  renderApp("/skills/host/tdd", alice);
  expect(await screen.findByText("No agents, profiles or kits use it.")).toBeInTheDocument();
});

test("the Overview shows every hook's command, in full on Show all", async () => {
  serve("host", "tdd", RICH);
  renderApp("/skills/host/tdd", alice);
  expect(await screen.findByText(/echo line-299\b/)).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Show all · 300 lines" }));
  expect(screen.getByText(/echo line-0\b/)).toBeInTheDocument();
  expect(screen.getByText("echo done")).toBeInTheDocument();
});

test("the Overview links each user to its page", async () => {
  serve("host", "tdd", RICH);
  renderApp("/skills/host/tdd", alice);
  expect(await screen.findByRole("link", { name: "ada" })).toHaveAttribute(
    "href",
    "/agents/ada1/config",
  );
  expect(screen.getByRole("link", { name: "dev" })).toHaveAttribute("href", "/profiles/dev");
  expect(screen.getByRole("link", { name: "k1" })).toHaveAttribute("href", "/kits/k1");
});

test("the Overview renders SKILL.md with its front matter as a table", async () => {
  serve("host", "tdd");
  renderApp("/skills/host/tdd", alice);
  expect(await screen.findByRole("heading", { name: "Heading" })).toBeInTheDocument();
  const row = screen.getByRole("row", { name: /name/ });
  expect(within(row).getByText("tdd")).toBeInTheDocument();
});

test("a GitHub skill's pin copies the full commit", async () => {
  serve("source:s1", "gh");
  renderApp("/skills/source%3As1/gh", alice);
  expect(
    await screen.findByRole("button", {
      name: /Copy commit 0123456789abcdef0123456789abcdef01234567/,
    }),
  ).toBeInTheDocument();
});

test("the tree says when it lists only some of the files, and starts folders collapsed", async () => {
  serve("host", "tdd", RICH);
  renderApp("/skills/host/tdd", alice);
  const tree = await screen.findByRole("tree");
  expect(await within(tree).findByText("Showing 2,000 of 2,050 files")).toBeInTheDocument();
  expect(within(tree).getByRole("treeitem", { name: "references" })).toHaveAttribute(
    "aria-expanded",
    "false",
  );
});

test("the source label opens the Source peek on the Skills page", async () => {
  serve("source:s1", "gh");
  const { router } = renderApp("/skills/source%3As1/gh", alice);
  await userEvent.click(await screen.findByRole("button", { name: "acme/s1" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/skills"));
  expect(await screen.findByRole("dialog", { name: /acme\/s1/ })).toBeInTheDocument();
});

const REFS = "GET /api/library/skills/host/tdd/list?path=references";
const PATTERNS = "GET /api/library/skills/host/tdd/file?path=references%2Fpatterns.md";
const REFS_FILE = "GET /api/library/skills/host/tdd/file?path=references";
const folder = (path: string) =>
  json({ path, size: 0, modifiedAt: "2026-11-20T10:00:00.000Z", view: { kind: "folder" } });

test("ArrowDown, ArrowRight and Enter in the tree open references/patterns.md", async () => {
  const api = serve("host", "tdd");
  api.on(REFS, () => json(listing("references", [entry("patterns.md", "file")])));
  api.on(PATTERNS, () => json(textFile("references/patterns.md", "# Patterns", "p1")));
  api.on(REFS_FILE, () => folder("references"));
  const { router } = renderApp("/skills/host/tdd", alice);
  const tree = await screen.findByRole("tree");
  (await within(tree).findByRole("treeitem", { name: "tdd" })).focus();
  await userEvent.keyboard("{ArrowDown}");
  expect(within(tree).getByRole("treeitem", { name: "references" })).toHaveFocus();
  await userEvent.keyboard("{ArrowRight}");
  await within(tree).findByRole("treeitem", { name: "patterns.md" });
  await userEvent.keyboard("{ArrowDown}");
  expect(within(tree).getByRole("treeitem", { name: "patterns.md" })).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await waitFor(() =>
    expect(router.state.location.pathname).toBe("/skills/host/tdd/references/patterns.md"),
  );
});

test("below 46rem the listing shows, opening a file focuses its name, and Up returns to the listing", async () => {
  const api = serve("host", "tdd");
  api.on(REFS, () => json(listing("references", [entry("patterns.md", "file")])));
  api.on(PATTERNS, () => json(textFile("references/patterns.md", "# Patterns", "p1")));
  api.on(REFS_FILE, () => folder("references"));
  stubPageWidth(375);
  renderApp("/skills/host/tdd/references", alice);
  await userEvent.click(await screen.findByRole("link", { name: "patterns.md, file" }));
  const heading = await screen.findByRole("heading", { level: 2, name: "patterns.md" });
  await waitFor(() => expect(heading).toHaveFocus());
  const path = screen.getByRole("navigation", { name: "Path" });
  const up = screen
    .getAllByRole("link", { name: "references" })
    .find((l) => !path.contains(l)) as HTMLElement;
  await userEvent.click(up);
  expect(await screen.findByRole("link", { name: "patterns.md, file" })).toBeInTheDocument();
});

test("a folder of 2,000 entries lists without a Couldn't load row", async () => {
  const api = serve("host", "tdd");
  const many = Array.from({ length: 2000 }, (_, i) => entry(`note-${i}.md`, "file"));
  api.on(REFS, () => json(listing("references", many)));
  api.on(REFS_FILE, () => folder("references"));
  renderApp("/skills/host/tdd", alice);
  const tree = await screen.findByRole("tree");
  (await within(tree).findByRole("treeitem", { name: "tdd" })).focus();
  await userEvent.keyboard("{ArrowDown}{ArrowRight}");
  expect(await within(tree).findByRole("treeitem", { name: "note-1999.md" })).toBeInTheDocument();
  expect(screen.queryByText("Couldn't load")).toBeNull();
});

const apiError = (status: number, code: string, message: string) =>
  json({ error: { code, message } }, status);

test("a skill that is gone says so and links back to Skills", async () => {
  const api = serve("host", "tdd");
  const gone = () => apiError(404, "skill_not_found", "Not found");
  api.on("GET /api/library/skills/host/tdd", gone);
  api.on("GET /api/library/skills/host/tdd/file?", gone);
  const { router } = renderApp("/skills/host/tdd", alice);
  expect(
    await screen.findByRole("heading", { name: "This skill isn't in the Library anymore" }),
  ).toBeInTheDocument();
  await userEvent.click(screen.getByRole("link", { name: "Back to Skills" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/skills"));
});

const fileCalls = (api: { calls: { url: string }[] }) =>
  api.calls.filter((c) => /\/(list|file)\?/.test(c.url));

test("a skill that is gone requests no list or file", async () => {
  const api = serve("host", "tdd");
  const gone = () => apiError(404, "skill_not_found", "Not found");
  api.on("GET /api/library/skills/host/tdd", gone);
  renderApp("/skills/host/tdd", alice);
  await screen.findByRole("heading", { name: "This skill isn't in the Library anymore" });
  expect(fileCalls(api)).toEqual([]);
});

test("an unreadable skill says why its files can't be read", async () => {
  serve("host", "tdd", { state: "unusable", stateDetail: "SKILL.md is missing" });
  renderApp("/skills/host/tdd", alice);
  expect(
    await screen.findByText("Its files can't be read: SKILL.md is missing."),
  ).toBeInTheDocument();
});

test("an unreadable skill shows no tree", async () => {
  serve("host", "tdd", { state: "unusable", stateDetail: "SKILL.md is missing" });
  renderApp("/skills/host/tdd", alice);
  await screen.findByText(/Its files can't be read/);
  expect(screen.queryByRole("tree")).toBeNull();
});

test("an unreadable skill requests no list or file", async () => {
  const api = serve("host", "tdd", { state: "unusable", stateDetail: "SKILL.md is missing" });
  renderApp("/skills/host/tdd", alice);
  await screen.findByText(/Its files can't be read/);
  expect(fileCalls(api)).toEqual([]);
});

test("hostile characters in the state detail are neutralised", async () => {
  serve("host", "tdd", { state: "unusable", stateDetail: "bad\u202Ename\u200Bx" });
  renderApp("/skills/host/tdd", alice);
  expect(
    await screen.findByText("Its files can't be read: bad⟨U+202E⟩name⟨U+200B⟩x."),
  ).toBeInTheDocument();
});

test("an unusable skill says the state once in the facts and the reason once in the body", async () => {
  serve("host", "tdd", { state: "unusable", stateDetail: "It's a link" });
  renderApp("/skills/host/tdd", alice);
  expect(
    await screen.findByText("Its files can't be read: the skill folder is a link."),
  ).toBeInTheDocument();
  expect(screen.getAllByText("Unusable")).toHaveLength(1);
  expect(screen.queryByText("It's a link")).toBeNull();
});

test("an unusable folder skill has Refresh, which re-reads its detail", async () => {
  const api = serve("source:s2", "fo", { state: "unusable", stateDetail: "It's a link" });
  renderApp("/skills/source%3As2/fo", alice);
  await screen.findByText(/Its files can't be read/);
  const before = api.calls.filter((c) => c.url === "/api/library/skills/source%3As2/fo").length;
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() =>
    expect(
      api.calls.filter((c) => c.url === "/api/library/skills/source%3As2/fo").length,
    ).toBeGreaterThan(before),
  );
});

test("a skill that is gone shows one way back and no facts", async () => {
  const api = serve("host", "tdd");
  const gone = () => apiError(404, "skill_not_found", "Not found");
  api.on("GET /api/library/skills/host/tdd/file?", gone);
  renderApp("/skills/host/tdd/references", alice);
  await screen.findByRole("heading", { name: "This skill isn't in the Library anymore" });
  expect(screen.getByRole("link", { name: "Back to Skills" })).toBeInTheDocument();
  expect(screen.queryByRole("link", { name: "← Skills" })).toBeNull();
  expect(screen.queryByText(/From the host/)).toBeNull();
});

test("the host's skills say they are live", async () => {
  serve("host", "tdd");
  renderApp("/skills/host/tdd", alice);
  expect(await screen.findByText("From the host's skills folder · Live")).toBeInTheDocument();
});

test("a hook is labelled with its event and matcher, then its command", async () => {
  serve("host", "tdd", RICH);
  renderApp("/skills/host/tdd", alice);
  const label = (await screen.findByText("PreToolUse")).closest("p");
  expect(label).toHaveTextContent("PreToolUse · Bash");
  expect(screen.getByText("Stop").closest("p")).toHaveTextContent(/^Stop$/);
});

test("a bundled profile skill's Overview doesn't repeat its owner under Used by", async () => {
  serve("profile:dev", "tdd", { users: { agents: [], profiles: ["dev"], kits: [] } });
  renderApp("/skills/profile%3Adev/tdd", alice);
  await screen.findByText("Used by 1 profile");
  expect(screen.queryByRole("heading", { name: "Used by" })).toBeNull();
});

test("a skill's root lists its folder below the Overview in the drill layout, ending with the cap note", async () => {
  serve("host", "tdd", { files: { shown: 2000, total: 2050 } });
  stubPageWidth(375);
  renderApp("/skills/host/tdd", alice);
  expect(await screen.findByRole("link", { name: "scripts, folder" })).toHaveAttribute(
    "href",
    "/skills/host/tdd/scripts",
  );
  expect(screen.getByText("Showing 2,000 of 2,050 files")).toBeInTheDocument();
});

test("a skill that hasn't been fetched says so once and offers Fetch again", async () => {
  serve("source:s1", "gh", MISSING);
  renderApp("/skills/source%3As1/gh", alice);
  expect(await screen.findByText("This skill hasn't been fetched yet.")).toBeInTheDocument();
  expect(screen.getAllByText("Not fetched")).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Fetch again" })).toBeInTheDocument();
});

const MISSING = {
  state: "missing",
  stateDetail: "Fetch again",
  fetchAgain: true,
};
const REFETCHED = {
  id: "s1",
  kind: "github",
  path: null,
  repo: "acme/s1",
  subpath: null,
  branch: "main",
  pin: null,
  committedAt: null,
  subject: null,
  state: "ready",
  skills: ["gh"],
  updateCommit: null,
  updateAt: null,
  updateSubject: null,
  checkedAt: null,
  checkError: null,
  usedBy: { kits: 0, profiles: 0, agents: 0 },
};

function serveHeldFetch() {
  const api = serve("source:s1", "gh", MISSING);
  let release: () => void = () => {};
  const held = new Promise<void>((r) => {
    release = r;
  });
  api.on("POST /api/library/sources/s1/fetch", async () => {
    await held;
    api.on("GET /api/library/skills/source%3As1/gh", () =>
      json(detail("source:s1", "gh", { description: "Reviews code" })),
    );
    return json(REFETCHED);
  });
  return { api, release };
}

test("Fetch again POSTs the source's fetch once", async () => {
  const { api, release } = serveHeldFetch();
  release();
  renderApp("/skills/source%3As1/gh", alice);
  await userEvent.click(await screen.findByRole("button", { name: "Fetch again" }));
  await screen.findByText("Reviews code");
  expect(api.calls.filter((c) => c.method === "POST").map((c) => c.url)).toEqual([
    "/api/library/sources/s1/fetch",
  ]);
});

test("Fetch again shows Fetching… while it runs", async () => {
  const { release } = serveHeldFetch();
  renderApp("/skills/source%3As1/gh", alice);
  await userEvent.click(await screen.findByRole("button", { name: "Fetch again" }));
  expect(await screen.findByText("Fetching…")).toBeInTheDocument();
  release();
});

test("after Fetch again the refetched skill shows", async () => {
  const { release } = serveHeldFetch();
  renderApp("/skills/source%3As1/gh", alice);
  await userEvent.click(await screen.findByRole("button", { name: "Fetch again" }));
  release();
  expect(await screen.findByText("Reviews code")).toBeInTheDocument();
});

test("Fetch again encodes a source id once", async () => {
  const id = "a/b c";
  const api = serve(`source:${id}`, "gh", MISSING);
  api.on("POST /api/library/sources/a%2Fb%20c/fetch", () => json(REFETCHED));
  renderApp(`/skills/${encodeURIComponent(`source:${id}`)}/gh`, alice);
  await userEvent.click(await screen.findByRole("button", { name: "Fetch again" }));
  await waitFor(() =>
    expect(api.calls.filter((c) => c.method === "POST").map((c) => c.url)).toEqual([
      "/api/library/sources/a%2Fb%20c/fetch",
    ]),
  );
});

test("a failed Fetch again shows the server's message", async () => {
  const api = serve("source:s1", "gh", MISSING);
  api.on("POST /api/library/sources/s1/fetch", () =>
    apiError(502, "fetch_failed", "GitHub is unreachable"),
  );
  renderApp("/skills/source%3As1/gh", alice);
  await userEvent.click(await screen.findByRole("button", { name: "Fetch again" }));
  expect(await screen.findByText("GitHub is unreachable")).toBeInTheDocument();
});

test("a failed Fetch again offers Retry", async () => {
  const api = serve("source:s1", "gh", MISSING);
  api.on("POST /api/library/sources/s1/fetch", () =>
    apiError(502, "fetch_failed", "GitHub is unreachable"),
  );
  renderApp("/skills/source%3As1/gh", alice);
  await userEvent.click(await screen.findByRole("button", { name: "Fetch again" }));
  expect(await screen.findByRole("button", { name: "Retry" })).toBeInTheDocument();
});

test("a failed Fetch again replaces Fetch again with Retry", async () => {
  const api = serve("source:s1", "gh", MISSING);
  api.on("POST /api/library/sources/s1/fetch", () =>
    apiError(502, "fetch_failed", "GitHub is unreachable"),
  );
  renderApp("/skills/source%3As1/gh", alice);
  await userEvent.click(await screen.findByRole("button", { name: "Fetch again" }));
  await screen.findByRole("button", { name: "Retry" });
  expect(screen.queryByRole("button", { name: "Fetch again" })).toBeNull();
});

test("a failed Fetch again neutralises hostile characters in the server's message", async () => {
  const api = serve("source:s1", "gh", MISSING);
  api.on("POST /api/library/sources/s1/fetch", () =>
    apiError(502, "fetch_failed", "bad\u202E<img src=x onerror=alert(1)>\u200B"),
  );
  const { container } = renderApp("/skills/source%3As1/gh", alice);
  await userEvent.click(await screen.findByRole("button", { name: "Fetch again" }));
  expect(
    await screen.findByText("bad⟨U+202E⟩<img src=x onerror=alert(1)>⟨U+200B⟩"),
  ).toBeInTheDocument();
  expect(container.querySelector("img")).toBeNull();
});

test("a frontmatter error opens SKILL.md in Source", async () => {
  serve("host", "tdd", { frontmatterError: "bad indent at line 2" });
  renderApp("/skills/host/tdd/SKILL.md", alice);
  await screen.findByText("SKILL.md frontmatter doesn't parse: bad indent at line 2");
  expect(screen.queryByRole("radio", { name: "Rendered" })).toBeNull();
});

test("a frontmatter error puts its message on line 1 of SKILL.md", async () => {
  serve("host", "tdd", { frontmatterError: "bad indent at line 2" });
  renderApp("/skills/host/tdd/SKILL.md", alice);
  expect(
    await screen.findByText("SKILL.md frontmatter doesn't parse: bad indent at line 2"),
  ).toBeInTheDocument();
});

test("a frontmatter error's diagnostic neutralises hostile characters", async () => {
  serve("host", "tdd", { frontmatterError: "bad\u202Eindent\u200B" });
  renderApp("/skills/host/tdd/SKILL.md", alice);
  expect(await screen.findByText(/bad⟨U\+202E⟩indent⟨U\+200B⟩/)).toBeInTheDocument();
});

test("the Overview names a frontmatter that doesn't parse", async () => {
  serve("host", "tdd", { frontmatterError: "bad indent at line 2" });
  renderApp("/skills/host/tdd", alice);
  expect(
    await screen.findByText("SKILL.md frontmatter doesn't parse: bad indent at line 2"),
  ).toBeInTheDocument();
});

const EVIL = "\u202E\u200B<img src=x onerror=alert(1)>[x](javascript:alert(1))";
const SHOWN = "⟨U+202E⟩⟨U+200B⟩<img src=x onerror=alert(1)>[x](javascript:alert(1))";

const BAD = `n${EVIL}`;

function serveHostile(extra: Record<string, unknown>) {
  const api = serve("host", "tdd");
  const hostile = source("s1", { kind: "github", repo: `r${EVIL}` });
  api.on("GET /api/library/skills", () =>
    json(library([hostGroup([skill("tdd")]), sourceGroup(hostile, [skill(BAD)])])),
  );
  const base = `/api/library/skills/${encodeURIComponent("source:s1")}/${encodeURIComponent(BAD)}`;
  api.on(`GET ${base}`, () => json(detail("source:s1", BAD, extra)));
  api.on(`GET ${base}/list?`, () => json(listing("", [entry("SKILL.md", "file")])));
  api.on(`GET ${base}/file?path=SKILL.md`, () => json(textFile("SKILL.md", "# Hi", "h0")));
  api.on(`GET ${base}/file?path=`, () => folder(""));
  return renderApp(`/skills/source%3As1/${encodeURIComponent(BAD)}`, alice);
}

function expectInert(container: HTMLElement) {
  expect(container.querySelector("img")).toBeNull();
  const hrefs = [...container.querySelectorAll("a")].map((a) => a.getAttribute("href") ?? "");
  expect(hrefs.filter((h) => /^javascript:/i.test(h))).toEqual([]);
  expect(document.body.textContent).not.toMatch(/[\u202E\u200B]/);
}

test("hostile text in the facts renders as inert text with visible tokens", async () => {
  const { container } = serveHostile({ state: "unusable", stateDetail: `s${EVIL}` });
  expect(await screen.findByText(`Its files can't be read: s${SHOWN}.`)).toBeInTheDocument();
  expect(screen.getByText(`r${SHOWN}`)).toBeInTheDocument();
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(`n${SHOWN}`);
  expectInert(container);
});

test("hostile text in the Overview and Used by renders as inert text with visible tokens", async () => {
  const { container } = serveHostile({
    description: `d${EVIL}`,
    hooks: [{ event: "Stop", matcher: `m${EVIL}`, command: `c${EVIL}` }],
    users: {
      agents: [{ ref: "ada1", handle: `a${EVIL}` }],
      profiles: [`p${EVIL}`],
      kits: [`k${EVIL}`],
    },
  });
  for (const t of ["d", "m", "c"]) {
    expect(await screen.findByText(`${t}${SHOWN}`)).toBeInTheDocument();
  }
  for (const t of ["a", "p", "k"]) {
    expect(screen.getByRole("link", { name: `${t}${SHOWN}` })).toBeInTheDocument();
  }
  expectInert(container);
});

test("a path that isn't in the skill says so and offers the skill's root", async () => {
  const api = serve("host", "tdd");
  api.on("GET /api/library/skills/host/tdd/file?path=nope.md", () =>
    apiError(404, "path_not_found", "No such path"),
  );
  renderApp("/skills/host/tdd/nope.md", alice);
  expect(await screen.findByText("Nothing at this path")).toBeInTheDocument();
  expect(await screen.findByRole("link", { name: "Open tdd" })).toBeInTheDocument();
});
