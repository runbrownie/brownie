import type { ServerMessage } from "@brownie/shared";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { json, mockApi } from "@/test/mock-api";
import { alice, renderApp } from "@/test/render-app";
import { hostGroup, library, skill, source, sourceGroup } from "./fixtures";

vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
const ws = vi.hoisted(() => ({ push: (_m: ServerMessage) => {} }));
vi.mock("@/lib/ws", () => ({
  connectWs: (o: { onMessage?: (m: ServerMessage) => void }) => {
    ws.push = (m) => o.onMessage?.(m);
    return { close() {}, status: () => "open", send: () => true };
  },
}));

beforeEach(() => {
  fakeMatchMedia.install(false);
  localStorage.clear();
});
afterEach(() => vi.restoreAllMocks());

const agents = () => json({ agents: [], more: false, running: { count: 0 } });
const api = (data: unknown) =>
  mockApi({
    "GET /api/library/skills": () => json(data),
    "GET /api/agents?": agents,
    "GET /api/host": () => json({ platform: "linux", hostname: "box", home: "/home/me", sep: "/" }),
  });

const full = library([
  hostGroup([skill("lint", { usedBy: { kits: 0, profiles: 1, agents: 190 } })]),
  sourceGroup(source("skills"), [skill("review"), skill("deploy")]),
  { group: "profile:dev", kind: "profile", profile: "dev", skills: [skill("local")] },
  { group: "unknown", kind: "unknown", skills: [skill("ghost", { state: "missing" })] },
]);

async function open(data: unknown = full) {
  const mocks = api(data);
  const r = renderApp("/skills", alice);
  await screen.findByRole("heading", { level: 1, name: "Library" });
  return { ...r, mocks };
}

test("groups render in order: Host, each source, Profile dev, Unknown, each a list named by its header", async () => {
  await open();
  await screen.findByRole("link", { name: /^lint/ });
  const lists = ["Host", "acme/skills", "Profile dev", "Unknown"].map((name) =>
    screen.getByRole("list", { name }),
  );
  lists.slice(1).forEach((list, i) => {
    expect(lists[i]?.compareDocumentPosition(list)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });
});

test("a skill row is a link to its page", async () => {
  await open();
  const row = await screen.findByRole("link", { name: /^review/ });
  expect(row).toHaveAttribute("href", "/skills/source%3Askills/review");
  expect(screen.getByRole("link", { name: /^lint/ })).toHaveAttribute("href", "/skills/host/lint");
});

test("a skill row has data-row", async () => {
  await open();
  expect(await screen.findByRole("link", { name: /^review/ })).toHaveAttribute("data-row");
});

test("a skill row has no aria-expanded", async () => {
  await open();
  expect(await screen.findByRole("link", { name: /^review/ })).not.toHaveAttribute("aria-expanded");
});

test("a source header is a button with dialog popup semantics that toggles aria-expanded", async () => {
  await open();
  const header = await screen.findByRole("button", { name: /^acme\/skills/ });
  expect(header).toHaveAttribute("aria-haspopup", "dialog");
  expect(header).toHaveAttribute("aria-expanded", "false");
  await userEvent.click(header);
  expect(header).toHaveAttribute("aria-expanded", "true");
});

test("clicking a skill row navigates to its page", async () => {
  const { router } = await open();
  await userEvent.click(await screen.findByRole("link", { name: /^lint/ }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/skills/host/lint"));
});

test("j and k visit source headers as well as skill rows", async () => {
  const user = userEvent.setup();
  await open();
  const lint = await screen.findByRole("link", { name: /^lint/ });
  lint.focus();
  await user.keyboard("j");
  expect(screen.getByRole("button", { name: /^acme\/skills/ })).toHaveFocus();
  await user.keyboard("j");
  expect(screen.getByRole("link", { name: /^review/ })).toHaveFocus();
  await user.keyboard("k");
  await user.keyboard("k");
  expect(lint).toHaveFocus();
});

test("j and k move focus from one skill row link to the next and back", async () => {
  const user = userEvent.setup();
  await open();
  const review = await screen.findByRole("link", { name: /^review/ });
  review.focus();
  await user.keyboard("j");
  const deploy = screen.getByRole("link", { name: /^deploy/ });
  expect(deploy).toHaveFocus();
  await user.keyboard("k");
  expect(review).toHaveFocus();
});

test("with a source peek open, j onto a skill row leaves the peek as it is", async () => {
  const user = userEvent.setup();
  await open();
  const header = await screen.findByRole("button", { name: /^acme\/skills/ });
  await user.click(header);
  header.focus();
  await user.keyboard("j");
  expect(screen.getByRole("link", { name: /^review/ })).toHaveFocus();
  expect(header).toHaveAttribute("aria-expanded", "true");
});

test("F6 moves focus from the list into the source peek, and a second F6 returns it to the shown header", async () => {
  const user = userEvent.setup();
  await open();
  const header = await screen.findByRole("button", { name: /^acme\/skills/ });
  await user.click(header);
  header.focus();
  await user.keyboard("{F6}");
  const peek = await screen.findByRole("dialog");
  expect(peek).toContainElement(document.activeElement as HTMLElement);
  await user.keyboard("{F6}");
  expect(header).toHaveFocus();
  expect(header).toHaveAttribute("aria-expanded", "true");
});

test("Space opens a source header's peek and, on the header already shown, closes it", async () => {
  const user = userEvent.setup();
  await open();
  const header = await screen.findByRole("button", { name: /^acme\/skills/ });
  header.focus();
  await user.keyboard(" ");
  expect(header).toHaveAttribute("aria-expanded", "true");
  await user.keyboard(" ");
  await waitFor(() => expect(header).toHaveAttribute("aria-expanded", "false"));
});

test("a row says what uses it: zero kinds are left out, 'Not used' when none, and a number keeps its noun", async () => {
  await open(
    library([
      hostGroup([
        skill("both", { usedBy: { kits: 0, profiles: 3, agents: 2 } }),
        skill("agents-only", { usedBy: { kits: 0, profiles: 0, agents: 2 } }),
        skill("many", { usedBy: { kits: 0, profiles: 0, agents: 190 } }),
        skill("kit-only", { usedBy: { kits: 2, profiles: 0, agents: 0 } }),
        skill("all-three", { usedBy: { kits: 1, profiles: 2, agents: 4 } }),
        skill("idle"),
      ]),
    ]),
  );
  expect((await screen.findByText("Used by 2 kits")).textContent).toBe("Used by 2\u00a0kits");
  expect(screen.getByText("Used by 4 agents · 2 profiles · 1 kit")).toBeInTheDocument();
  // getByText collapses a non-breaking space to a plain one, so the exact text is read from the node.
  expect((await screen.findByText("Used by 2 agents · 3 profiles")).textContent).toBe(
    "Used by 2\u00a0agents · 3\u00a0profiles",
  );
  expect(screen.getByText("Used by 2 agents").textContent).toBe("Used by 2\u00a0agents");
  expect(screen.getByText("Used by 190 agents").textContent).toBe("Used by 190\u00a0agents");
  expect(screen.getByText("Not used")).toBeInTheDocument();
});

test("a source with several states shows the highest by precedence", async () => {
  await open(
    library([
      hostGroup(),
      sourceGroup(source("both", { update: true, checkFailed: true }), [skill("a")]),
      sourceGroup(source("upd", { update: true }), [skill("b")]),
    ]),
  );
  const both = await screen.findByRole("button", { name: /^acme\/both/ });
  expect(within(both).getByText("Couldn't check")).toBeInTheDocument();
  expect(within(both).queryByText("Update available")).toBeNull();
  expect(
    within(screen.getByRole("button", { name: /^acme\/upd/ })).getByText("Update available"),
  ).toBeInTheDocument();
});

test("a skill row shows its own state; an ok skill shows none", async () => {
  await open(
    library([
      hostGroup([
        skill("fine"),
        skill("gone", { state: "missing" }),
        skill("odd", { state: "hidden" }),
      ]),
    ]),
  );
  expect(
    within(await screen.findByRole("link", { name: /^gone/ })).getByText("Missing"),
  ).toBeInTheDocument();
  expect(
    within(screen.getByRole("link", { name: /^odd/ })).getByText("Hidden"),
  ).toBeInTheDocument();
  expect(
    within(screen.getByRole("link", { name: /^fine/ })).queryByText(/Missing|Hidden|Unusable/),
  ).toBeNull();
});

test("a GitHub skill whose cache holds no code reads Not fetched, not Missing", async () => {
  await open(
    library([
      hostGroup([
        skill("cold", { state: "missing", stateDetail: "Fetch again", fetchAgain: true }),
      ]),
    ]),
  );
  const row = await screen.findByRole("link", { name: /^cold/ });
  expect(within(row).getByText("Not fetched")).toBeInTheDocument();
  expect(within(row).queryByText("Missing")).toBeNull();
});

test("a source header shows its pin as a short sha, 'Live' for a folder, and the skill count", async () => {
  await open(
    library([
      hostGroup(),
      sourceGroup(source("skills", { skillCount: 40 }), [skill("a")]),
      sourceGroup(
        source("dir", {
          kind: "folder",
          path: "/srv/skills",
          repo: null,
          pin: null,
          skillCount: 1,
        }),
        [skill("b")],
      ),
    ]),
  );
  const gh = await screen.findByRole("button", { name: /^acme\/skills/ });
  expect(within(gh).getByText("0123456")).toBeInTheDocument();
  expect(within(gh).getByText("40 skills").textContent).toBe("40\u00a0skills");
  const folder = screen.getByRole("button", { name: /^\/srv\/skills/ });
  expect(within(folder).getByText("Live")).toBeInTheDocument();
  expect(within(folder).getByText("1 skill").textContent).toBe("1\u00a0skill");
});

test("third-party text is shown with its control characters made visible", async () => {
  await open(library([hostGroup([skill("x", { description: "safe‮evil" })])]));
  expect(await screen.findByText("safe⟨U+202E⟩evil")).toBeInTheDocument();
});

test("the empty state names the host skills folder from the API", async () => {
  await open(library([hostGroup()], "/home/me/.claude/"));
  expect(
    await screen.findByText(
      /No skills yet\. A skill is a folder with a SKILL\.md that an agent can use\. Add some, or put a folder in/,
    ),
  ).toBeInTheDocument();
  expect(screen.getByText("/home/me/.claude/skills")).toBeInTheDocument();
});

test("a failed load says so with Retry, and Retry loads the list", async () => {
  let fail = true;
  mockApi({
    "GET /api/library/skills": () =>
      fail ? json({ error: { code: "x", message: "boom" } }, 500) : json(full),
    "GET /api/agents?": agents,
    "GET /api/host": () => json({ platform: "linux", hostname: "box", home: "/h", sep: "/" }),
  });
  renderApp("/skills", alice);
  expect(await screen.findByText("Couldn't load skills.")).toBeInTheDocument();
  fail = false;
  await userEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByRole("link", { name: /^lint/ })).toBeInTheDocument();
});

test("arriving with a source peek opens it and scrolls its header once; a library_changed afterwards does not scroll again", async () => {
  const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
  const { router, mocks, queryClient } = await open();
  await screen.findByRole("link", { name: /^review/ });
  expect(scroll).not.toHaveBeenCalled();
  await act(() =>
    router.navigate({
      to: "/skills",
      state: { peek: { kind: "source", id: "skills" } } as never,
    }),
  );
  const header = await screen.findByRole("button", { name: /^acme\/skills/ });
  await waitFor(() => expect(header).toHaveAttribute("aria-expanded", "true"));
  await waitFor(() => expect(scroll).toHaveBeenCalledTimes(1));
  expect(header).toHaveFocus();
  // The refetch returns changed data, so a component that depends on the data re-renders once it lands.
  mocks.on("GET /api/library/skills", () =>
    json(
      library([
        hostGroup([skill("lint")]),
        sourceGroup(source("skills"), [
          skill("review", { description: "now reads differently" }),
          skill("deploy"),
        ]),
      ]),
    ),
  );
  act(() => ws.push({ type: "library_changed" }));
  expect(await screen.findByText("now reads differently")).toBeInTheDocument();
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  expect(scroll).toHaveBeenCalledTimes(1);
});

test("a second arrival on the mounted page opens its source peek", async () => {
  const { router } = await open(
    library([
      hostGroup(),
      sourceGroup(source("skills"), [skill("review")]),
      sourceGroup(source("other"), [skill("lint")]),
    ]),
  );
  await screen.findByRole("link", { name: /^review/ });
  await act(() =>
    router.navigate({
      to: "/skills",
      state: { peek: { kind: "source", id: "skills" } } as never,
    }),
  );
  await waitFor(() =>
    expect(screen.getByRole("button", { name: /^acme\/skills/ })).toHaveAttribute(
      "aria-expanded",
      "true",
    ),
  );
  await act(() =>
    router.navigate({
      to: "/skills",
      state: { peek: { kind: "source", id: "other" } } as never,
    }),
  );
  await waitFor(() =>
    expect(screen.getByRole("button", { name: /^acme\/other/ })).toHaveAttribute(
      "aria-expanded",
      "true",
    ),
  );
  expect(screen.getByRole("button", { name: /^acme\/skills/ })).toHaveAttribute(
    "aria-expanded",
    "false",
  );
});

test("a GitHub source shows what it is doing: Adding with no pin yet, Checking with the server's elapsed time", async () => {
  const minuteAgo = new Date(Date.now() - 65_000).toISOString();
  await open(
    library([
      hostGroup(),
      sourceGroup(
        source("new", { state: "adding", pin: null, since: minuteAgo, skillCount: 2 }),
        [],
      ),
      sourceGroup(source("busy", { checking: { since: minuteAgo } }), [skill("a")]),
    ]),
  );
  const adding = await screen.findByRole("button", { name: /^acme\/new/ });
  expect(within(adding).getByText("Adding…")).toBeInTheDocument();
  expect(within(adding).getByText(/^1m 0\ds$/)).toBeInTheDocument();
  expect(within(adding).queryByText("Live")).toBeNull();
  const busy = screen.getByRole("button", { name: /^acme\/busy/ });
  expect(within(busy).getByText("Checking…")).toBeInTheDocument();
  expect(within(busy).getByText(/^1m 0\ds$/)).toBeInTheDocument();
});

test("a group's chevron collapses its list to the header, and the choice is remembered on the next visit", async () => {
  const first = await open();
  const toggle = await screen.findByRole("button", { name: "Skills in acme/skills" });
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  await userEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByRole("list", { name: "acme/skills" })).toBeNull();
  expect(screen.queryByRole("link", { name: /^review/ })).toBeNull();
  // The header stays, with its count; the other groups are untouched.
  expect(screen.getByRole("button", { name: /^acme\/skills/ })).toBeInTheDocument();
  expect(screen.getByRole("list", { name: "Host" })).toBeInTheDocument();
  first.unmount();
  await open();
  expect(await screen.findByRole("button", { name: "Skills in acme/skills" })).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  await userEvent.click(screen.getByRole("button", { name: "Skills in acme/skills" }));
  expect(screen.getByRole("link", { name: /^review/ })).toBeInTheDocument();
});

test("the filter lists skills whose name or description holds it, leaves out groups with none, and opens collapsed groups", async () => {
  await open();
  await userEvent.click(await screen.findByRole("button", { name: "Skills in acme/skills" }));
  await userEvent.type(screen.getByRole("searchbox", { name: "Search skills" }), "REV");
  await waitFor(() => expect(screen.getByRole("link", { name: /^review/ })).toBeInTheDocument());
  expect(screen.queryByRole("link", { name: /^deploy/ })).toBeNull();
  expect(screen.queryByRole("list", { name: "Host" })).toBeNull();
  expect(screen.queryByRole("list", { name: "Profile dev" })).toBeNull();
  await userEvent.clear(screen.getByRole("searchbox", { name: "Search skills" }));
  await userEvent.type(screen.getByRole("searchbox", { name: "Search skills" }), "lint desc");
  await waitFor(() => expect(screen.getByRole("link", { name: /^lint/ })).toBeInTheDocument());
  expect(screen.queryByRole("link", { name: /^review/ })).toBeNull();
  // Cleared: everything is back, and the collapsed group is collapsed again.
  await userEvent.clear(screen.getByRole("searchbox", { name: "Search skills" }));
  await waitFor(() => expect(screen.getByRole("list", { name: "Host" })).toBeInTheDocument());
  expect(screen.queryByRole("link", { name: /^review/ })).toBeNull();
});

test("a filter matching a group's name lists the whole group; one matching nothing says so", async () => {
  await open();
  const filter = await screen.findByRole("searchbox", { name: "Search skills" });
  await userEvent.type(filter, "acme");
  await waitFor(() => expect(screen.getByRole("link", { name: /^deploy/ })).toBeInTheDocument());
  expect(screen.getByRole("link", { name: /^review/ })).toBeInTheDocument();
  expect(screen.queryByRole("link", { name: /^lint/ })).toBeNull();
  await userEvent.type(filter, "zzz");
  expect(await screen.findByText("No matches.")).toBeInTheDocument();
});
