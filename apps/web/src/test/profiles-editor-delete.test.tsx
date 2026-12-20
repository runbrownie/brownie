import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { closeSheet } from "@/features/sheets/sheet-store";
import { json, type MockApi, mockApi } from "@/test/mock-api";
import { alice, renderApp } from "@/test/render-app";

vi.mock("@/components/code-editor/code-editor", () =>
  Promise.reject(new Error("Failed to fetch dynamically imported module")),
);
vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
vi.mock("@/lib/ws", () => ({
  connectWs: () => ({ close() {}, status: () => "open", send: () => true }),
}));
afterEach(() => {
  act(() => closeSheet());
  vi.unstubAllGlobals();
});

type Agent = { ref: string; handle: string; archived: boolean };
const agent = (n: number, archived = false): Agent => ({
  ref: `a${String(n).padStart(7, "0")}`,
  handle: `dev${n}`,
  archived,
});
const detail = (spawnableBy: Agent[] = []) => ({
  profile: {
    name: "designer",
    issues: [],
    spawnableBy,
    avatar: { version: null, tooLarge: false },
    config: {
      displayName: "Designer",
      description: "Reviews designs.",
      harness: "claude",
      permissionMode: "auto",
      skills: [],
      kits: [],
      secrets: {},
      env: {},
    },
    files: [
      { file: "profile.yaml", content: "description: Reviews designs.\n", hash: "h-y1" },
      { file: "AGENTS.md", content: "# Designer\n", hash: "h-a1" },
      { file: "settings.json", content: "{}\n", hash: "h-s1" },
      { file: "mcp.json", content: null, hash: null },
    ],
  },
});
const inUse = (agents: Agent[]) =>
  json(
    {
      error: {
        code: "profile_in_use",
        message: `Can't delete designer: ${agents.map((a) => `<@${a.ref}|${a.handle}>`).join(", ")} may spawn it. Remove it from their Spawning first.`,
        agents,
      },
    },
    409,
  );

const configBody = {
  doc: { yaml: { description: "Reviews designs." }, settings: {}, mcp: { mcpServers: {} } },
  hashes: { "profile.yaml": "h-y1", "settings.json": "h-s1", "codex.toml": null, "mcp.json": null },
  issues: [],
  bundledSkills: [],
};

function setup(over: Record<string, () => Response> = {}, spawnableBy: Agent[] = []): MockApi {
  return mockApi({
    "GET /api/profiles/designer": () => json(detail(spawnableBy)),
    "GET /api/profiles/designer/config": () => json(configBody),
    "GET /api/library/skills": () => json({ hostDir: "/s", groups: [] }),
    "GET /api/secrets": () => json({ secrets: [] }),
    "GET /api/profiles": () => json({ dir: "/p", profiles: [] }),
    ...over,
  });
}

async function pressDelete() {
  const r = renderApp("/profiles/designer", alice);
  await userEvent.click(await screen.findByRole("button", { name: "Delete…" }));
  return r;
}
const deletes = (api: MockApi) => api.calls.filter((c) => c.method === "DELETE");

test("a permitted delete is a destructive confirm naming the files; agents made from it are unaffected", async () => {
  const api = setup({ "DELETE /api/profiles/designer": () => json(null, 204) });
  const { router } = await pressDelete();
  const dialog = screen.getByRole("alertdialog", { name: "Delete profile designer?" });
  expect(dialog).toHaveTextContent("/profiles/designer");
  expect(dialog).toHaveTextContent("profile.yaml, AGENTS.md and settings.json");
  expect(dialog).toHaveTextContent("Agents already created from it are unaffected.");
  expect(deletes(api)).toHaveLength(0);
  await userEvent.click(within(dialog).getByRole("button", { name: "Delete profile designer" }));
  expect(await screen.findByText("Deleted designer.")).toBeInTheDocument();
  expect(deletes(api)).toHaveLength(1);
  expect(router.state.location.pathname).toBe("/profiles");
});

test("a 409 turns the confirm into the refusal: the agents as links, archived marked, Close only", async () => {
  const blockers = [agent(1), agent(2, true)];
  const api = setup({ "DELETE /api/profiles/designer": () => inUse(blockers) });
  const { router } = await pressDelete();
  await userEvent.click(
    within(screen.getByRole("alertdialog")).getByRole("button", {
      name: "Delete profile designer",
    }),
  );
  const refusal = await screen.findByRole("alertdialog", { name: "Delete profile designer" });
  expect(refusal).toHaveTextContent(
    "Can't delete designer: @dev1, @dev2 (archived) may spawn it. Remove it from their Spawning first.",
  );
  expect(within(refusal).getByRole("link", { name: "@dev1" })).toHaveAttribute(
    "href",
    `/agents/${blockers[0]?.ref}/config`,
  );
  // Close only: no destructive action, no raw mention syntax.
  expect(
    within(refusal)
      .getAllByRole("button")
      .map((b) => b.textContent),
  ).toEqual(["Close"]);
  expect(refusal).not.toHaveTextContent("<@");
  expect(deletes(api)).toHaveLength(1);
  await userEvent.click(within(refusal).getByRole("button", { name: "Close" }));
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(router.state.location.pathname).toBe("/profiles/designer");
});

test("a 409 naming only a Chief of Staff the viewer can't see reads its owner label, as plain text", async () => {
  const api = setup({
    "DELETE /api/profiles/designer": () =>
      json(
        {
          error: {
            code: "profile_in_use",
            message:
              "Can't delete designer: @dev1, Or's Chief of Staff may spawn it. Remove it from their Spawning first.",
            agents: [agent(1)],
            chiefsOfStaff: ["Or's Chief of Staff"],
          },
        },
        409,
      ),
  });
  await pressDelete();
  await userEvent.click(
    within(screen.getByRole("alertdialog")).getByRole("button", {
      name: "Delete profile designer",
    }),
  );
  const refusal = await screen.findByRole("alertdialog", { name: "Delete profile designer" });
  expect(refusal).toHaveTextContent(
    "Can't delete designer: @dev1, Or's Chief of Staff may spawn it. Remove it from their Spawning first.",
  );
  expect(
    within(refusal)
      .getAllByRole("link")
      .map((l) => l.textContent),
  ).toEqual(["@dev1"]);
  expect(deletes(api)).toHaveLength(1);
});

test("agents the page already knows: Delete opens the refusal at once, capped at 8 with Show all", async () => {
  const blockers = Array.from({ length: 10 }, (_, i) => agent(i + 1));
  const api = setup({}, blockers);
  await pressDelete();
  const refusal = screen.getByRole("alertdialog", { name: "Delete profile designer" });
  expect(within(refusal).getAllByRole("link")).toHaveLength(8);
  expect(refusal).toHaveTextContent("@dev8 and 2 more may spawn it.");
  await userEvent.click(within(refusal).getByRole("button", { name: "Show all" }));
  expect(within(refusal).getAllByRole("link")).toHaveLength(10);
  expect(within(refusal).queryByRole("button", { name: "Show all" })).toBeNull();
  expect(deletes(api)).toHaveLength(0);
});

/** Deleted on the server: from the DELETE on, the profile's GETs are 404s, as they would be. Records whether the
 *  page ever showed its load error and which profile GETs went out after the DELETE. */
function deletedOnServer(deleteResponse: () => Response) {
  let deleted = false;
  const gone = () => json({ error: { code: "profile_not_found", message: "Gone." } }, 404);
  const api = setup({
    "DELETE /api/profiles/designer": () => {
      deleted = true;
      return deleteResponse();
    },
  });
  const live = { ...detail() };
  api.on("GET /api/profiles/designer", () => (deleted ? gone() : json(live)));
  const config = { ...configBody };
  api.on("GET /api/profiles/designer/config", () => (deleted ? gone() : json(config)));
  const flashes: string[] = [];
  const seen = new MutationObserver(() => {
    if (document.body.textContent?.includes("Couldn't load this profile."))
      flashes.push("load error");
  });
  seen.observe(document.body, { childList: true, subtree: true, characterData: true });
  const afterDelete = () => {
    const i = api.calls.findIndex((c) => c.method === "DELETE");
    return api.calls
      .slice(i + 1)
      .filter((c) => c.method === "GET" && c.url.startsWith("/api/profiles/designer"));
  };
  return { api, flashes, afterDelete, stop: () => seen.disconnect() };
}

test.each([
  ["a delete", () => json(null, 204)],
  [
    "a delete of a profile already gone",
    () => json({ error: { code: "profile_not_found", message: "Gone." } }, 404),
  ],
])(
  "%s leaves for the list without flashing the load error or refetching the profile",
  async (_, res) => {
    const s = deletedOnServer(res);
    const { router, queryClient } = await pressDelete();
    // Where the page was each time one of the profile's caches went: always already on the list.
    const removedAt: string[] = [];
    const unsubscribe = queryClient.getQueryCache().subscribe((e) => {
      if (e.type === "removed" && e.query.queryKey.includes("designer"))
        removedAt.push(router.state.location.pathname);
    });
    await userEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Delete profile designer",
      }),
    );
    expect(await screen.findByText("Deleted designer.")).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/profiles");
    s.stop();
    expect(s.flashes).toEqual([]);
    expect(s.afterDelete()).toEqual([]);
    unsubscribe();
    expect(removedAt.length).toBeGreaterThanOrEqual(2);
    expect(new Set(removedAt)).toEqual(new Set(["/profiles"]));
  },
);
