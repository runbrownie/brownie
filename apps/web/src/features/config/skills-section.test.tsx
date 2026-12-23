import type { SkillGroupsResponse } from "@brownie/shared";
import { focusManager, QueryClient } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { installInputModality } from "@/lib/input-modality";
import { libraryQueryOptions } from "@/lib/library";
import { ScopeHarness } from "@/test/config-harness";
import { json, mockApi } from "@/test/mock-api";
import { SkillsSection } from "./skills-section";

const NO_USE = { kits: 0, profiles: 0, agents: 0 };
const ok = (name: string, description = "") => ({
  name,
  description,
  state: "ok" as const,
  usedBy: NO_USE,
});
const bad = (name: string, state: "hidden" | "unusable" | "missing") => ({
  name,
  description: "",
  state,
  usedBy: NO_USE,
});
const PIN = "a1b2c3d".padEnd(40, "0");

const LIBRARY: SkillGroupsResponse = {
  hostDir: "/skills",
  groups: [
    {
      group: "host",
      kind: "host",
      skills: [
        ok("tdd", "Test first."),
        ok("review", "Review a PR."),
        ok("deploy", "Same name as a bundled skill."),
        bad("shadowed", "hidden"),
        bad("gone", "missing"),
      ],
    },
    {
      group: "source:s1",
      kind: "source",
      source: {
        id: "s1",
        kind: "github",
        path: null,
        repo: "acme/x",
        subpath: "",
        branch: "main",
        pin: PIN,
        state: "ready",
        skillCount: 2,
        since: null,
        checking: null,
        update: false,
        checkFailed: false,
        oneSkill: false,
      },
      skills: [ok("from-github", "From GitHub."), bad("broken", "unusable")],
    },
    { group: "unknown", kind: "unknown", skills: [bad("ghost", "missing")] },
  ],
};

let off = () => {};
beforeEach(() => {
  off = installInputModality();
});
afterEach(() => {
  off();
  vi.restoreAllMocks();
});

function Where() {
  const path = useRouterState({ select: (s) => s.location.pathname });
  return <p data-testid="where">{path}</p>;
}

function Form({
  start = {},
  bundled = ["deploy"],
  onValue,
  client,
  scopeRef,
  children,
}: {
  children?: ReactNode;
  start?: Record<string, unknown>;
  bundled?: string[];
  scopeRef?: { kind: "profile" | "kit"; name: string };
  onValue?: (v: unknown) => void;
  client?: QueryClient;
}) {
  return (
    <ScopeHarness
      yaml={start}
      bundledSkills={bundled}
      onYaml={onValue}
      client={client}
      scopeRef={scopeRef}
    >
      <SkillsSection />
      {children}
    </ScopeHarness>
  );
}

const useLibrary = (library: unknown = LIBRARY) =>
  mockApi({
    "GET /api/library/skills": () => json(library),
    "GET /api/secrets": () => json({ secrets: [] }),
    "GET /api/profiles": () => json({ dir: "/p", profiles: [] }),
  });
const last = (fn: ReturnType<typeof vi.fn>) => fn.mock.calls.at(-1)?.[0];
const skillsGroup = () => screen.getByRole("group", { name: "Skills" });
const addButton = () => screen.getByRole("button", { name: "Add skill" });
const open = async () => {
  await userEvent.click(addButton());
  return screen.findByRole("listbox", { name: "Add skill" });
};
const groupRow = (name: string) =>
  within(screen.getByRole("group", { name })).getAllByRole("option")[0] as HTMLElement;
const box = (row: HTMLElement) => row.querySelector('[data-slot="group-check"]') as HTMLElement;
/** Opens the picker with every group opened by hand (groups start collapsed). */
const openAll = async () => {
  const list = await open();
  for (const row of within(list).getAllByRole("option"))
    if (row.getAttribute("data-expanded") === "false") await userEvent.click(row);
  return list;
};
const said = (text: string) => screen.getAllByRole("status").some((s) => s.textContent === text);

test("one This agent group, counting the bundled skills; the ghost Add skill sits on its row", () => {
  useLibrary();
  render(<Form />);
  const label = within(skillsGroup()).getByText("This agent · 1");
  const row = label.parentElement as HTMLElement;
  expect(within(row).getByRole("button", { name: "Add skill" })).toBeInTheDocument();
  expect(within(skillsGroup()).queryByText(/From profile/)).toBeNull();
});

test("options are grouped by source, each group one collapsed row with its count", async () => {
  useLibrary();
  render(<Form />);
  await open();
  expect(groupRow("Host")).toHaveAttribute("data-expanded", "false");
  expect(groupRow("Host")).toHaveTextContent("0 of 2");
  expect(groupRow("acme/x")).toHaveTextContent("0 of 1");
  expect(groupRow("Host")).toHaveAccessibleName("Host, 2 skills, none added, collapsed");
  expect(screen.queryByRole("option", { name: /tdd/ })).toBeNull();
  await userEvent.click(groupRow("Host"));
  expect(
    within(screen.getByRole("group", { name: "Host" }))
      .getAllByRole("option")
      .slice(1)
      .map((o) => o.textContent),
  ).toEqual([expect.stringContaining("tdd"), expect.stringContaining("review")]);
});

const hostRow = () => groupRow("Host");

test("a group's box adds every skill of it in one pick, stays open and announces the count", async () => {
  useLibrary();
  const onValue = vi.fn();
  render(<Form onValue={onValue} />);
  const list = await open();
  await userEvent.click(box(hostRow()));
  expect(last(onValue)).toEqual({ skills: ["tdd", "review"] });
  expect(list).toBeInTheDocument();
  expect(hostRow()).toHaveTextContent("2 of 2");
  expect(hostRow()).toHaveAttribute("data-expanded", "false");
  expect(said("Added 2 skills")).toBe(true);
});

test("picking an added skill again removes it from the list and announces it; the popover stays open", async () => {
  useLibrary();
  const onValue = vi.fn();
  render(<Form onValue={onValue} />);
  const list = await openAll();
  await userEvent.click(screen.getByRole("option", { name: /tdd/ }));
  await userEvent.click(screen.getByRole("option", { name: /review/ }));
  await userEvent.click(screen.getByRole("option", { name: /tdd/ }));
  expect(last(onValue)).toEqual({ skills: ["review"] });
  expect(list).toBeInTheDocument();
  expect(screen.getByRole("option", { name: /tdd/ })).not.toHaveTextContent("Added");
  expect(said("Removed tdd")).toBe(true);
});

test("a fully added group's box removes the group's skills again, and only them", async () => {
  useLibrary();
  const onValue = vi.fn();
  render(<Form onValue={onValue} />);
  await openAll();
  await userEvent.click(screen.getByRole("option", { name: /from-github/ }));
  await userEvent.click(box(hostRow()));
  expect(last(onValue)).toEqual({ skills: ["from-github", "tdd", "review"] });
  await userEvent.click(box(hostRow()));
  expect(last(onValue)).toEqual({ skills: ["from-github"] });
  expect(hostRow()).toHaveTextContent("0 of 2");
  expect(said("Removed 2 skills")).toBe(true);
});

test("after a single pick, the box is mixed and adds what is left of the group", async () => {
  useLibrary();
  const onValue = vi.fn();
  render(<Form onValue={onValue} />);
  await openAll();
  await userEvent.click(screen.getByRole("option", { name: /tdd/ }));
  expect(hostRow()).toHaveTextContent("1 of 2");
  expect(box(hostRow()).querySelector("[data-mixed]")).not.toBeNull();
  await userEvent.click(box(hostRow()));
  expect(last(onValue)).toEqual({ skills: ["tdd", "review"] });
});

test("while filtering, a group's box adds the whole group, the skills the filter hides too", async () => {
  useLibrary();
  const onValue = vi.fn();
  render(<Form onValue={onValue} />);
  await open();
  await userEvent.keyboard("PR");
  await waitFor(() => expect(screen.getByRole("option", { name: /review/ })).toBeInTheDocument());
  expect(screen.queryByRole("option", { name: /tdd/ })).toBeNull();
  expect(hostRow()).toHaveTextContent("0 of 2");
  await userEvent.click(box(hostRow()));
  expect(last(onValue)).toEqual({ skills: ["tdd", "review"] });
  expect(said("Added 2 skills")).toBe(true);
});

test("a filter matching a group's name lists all of its skills", async () => {
  useLibrary();
  render(<Form />);
  await open();
  await userEvent.keyboard("acme");
  await waitFor(() =>
    expect(screen.getByRole("option", { name: /from-github/ })).toBeInTheDocument(),
  );
  expect(screen.queryByRole("group", { name: "Host" })).toBeNull();
});

test("on opening, Enter opens the first group and adds nothing", async () => {
  useLibrary();
  const onValue = vi.fn();
  render(<Form onValue={onValue} />);
  await open();
  await userEvent.keyboard("{Enter}");
  expect(hostRow()).toHaveAttribute("data-expanded", "true");
  expect(onValue).not.toHaveBeenCalled();
});

test("while filtering, Enter adds the best match, not its whole group", async () => {
  useLibrary();
  const onValue = vi.fn();
  render(<Form onValue={onValue} />);
  await open();
  // "e" is in review's name and in tdd's description: both are in Host, review ranks first.
  await userEvent.keyboard("e");
  await waitFor(() => expect(screen.getByRole("option", { name: /tdd/ })).toBeInTheDocument());
  await userEvent.keyboard("{Enter}");
  expect(last(onValue)).toEqual({ skills: ["review"] });
});

test("hidden, unusable, missing and bundled skills are left out, and the footer counts them", async () => {
  useLibrary();
  render(<Form />);
  await open();
  const names = screen.getAllByRole("option").map((o) => o.textContent ?? "");
  expect(names.join("|")).not.toMatch(/shadowed|broken|gone|deploy|ghost/);
  expect(screen.getByText("3 skills can't be used here: hidden or unusable.")).toBeInTheDocument();
});

test("a name counts once as left out, and not at all when another group offers it as usable", async () => {
  const shared: SkillGroupsResponse = {
    hostDir: "/skills",
    groups: [
      {
        group: "host",
        kind: "host",
        skills: [
          ok("tdd"),
          bad("dup", "hidden"),
          bad("only-bad", "hidden"),
          bad("broken", "hidden"),
        ],
      },
      {
        ...LIBRARY.groups[1],
        skills: [ok("dup", "Usable in a source."), bad("broken", "unusable")],
      },
    ],
  } as SkillGroupsResponse;
  useLibrary(shared);
  render(<Form start={{ skills: ["dup"] }} />);
  await open();
  expect(screen.getByText("2 skills can't be used here: hidden or unusable.")).toBeInTheDocument();
});

test("picking keeps the popover open, marks Added, writes the draft and announces outside the popover", async () => {
  useLibrary();
  const onValue = vi.fn();
  render(<Form onValue={onValue} />);
  const list = await openAll();
  await userEvent.click(screen.getByRole("option", { name: /tdd/ }));
  expect(last(onValue)).toEqual({ skills: ["tdd"] });
  expect(list).toBeInTheDocument();
  expect(screen.getByRole("option", { name: /tdd/ })).toHaveTextContent("Added");
  const said = screen.getAllByRole("status").find((s) => s.textContent === "Added tdd");
  expect(said).toBeDefined();
  expect(list.closest('[data-slot="popover-content"]')?.contains(said as Node)).toBe(false);
  // Still announced once the popover is gone.
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
  expect(screen.getAllByRole("status").some((s) => s.textContent === "Added tdd")).toBe(true);
});

test("the page does not scroll while picking; the last added row scrolls into view on close", async () => {
  useLibrary();
  render(<Form />);
  await openAll();
  const into = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
  await userEvent.click(screen.getByRole("option", { name: /tdd/ }));
  await userEvent.click(screen.getByRole("option", { name: /review/ }));
  expect(into).not.toHaveBeenCalled();
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(into).toHaveBeenCalledTimes(1));
  expect(into.mock.contexts[0]).toHaveTextContent("review");
});

test("a reopened popover leaves out what was picked", async () => {
  useLibrary();
  render(<Form />);
  await openAll();
  await userEvent.click(screen.getByRole("option", { name: /tdd/ }));
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
  await openAll();
  expect(screen.queryByRole("option", { name: /tdd/ })).toBeNull();
  expect(screen.getByRole("option", { name: /review/ })).toBeInTheDocument();
});

test("selected rows show where they come from and any state", async () => {
  useLibrary();
  render(<Form start={{ skills: ["from-github", "tdd", "shadowed", "ghost"] }} />);
  await within(skillsGroup()).findByText("GitHub · a1b2c3d");
  const rows = within(skillsGroup()).getAllByRole("listitem");
  const text = (name: string) => rows.find((r) => r.textContent?.includes(name))?.textContent;
  expect(text("from-github")).toContain("GitHub · a1b2c3d");
  expect(text("tdd")).toContain("Host");
  expect(text("shadowed")).toContain("Hidden");
  expect(text("ghost")).toContain("Missing");
});

test("a row's source line separates Library from where it comes from with a dot", async () => {
  useLibrary();
  render(<Form start={{ skills: ["tdd"] }} />);
  await within(skillsGroup()).findByText("Host");
  const tdd = within(skillsGroup()).getByText("tdd").closest("li") as HTMLElement;
  expect(tdd.textContent).toMatch(/Library·Host/);
});

test("bundled skills are read-only rows with the bundled badge; Library rows carry Library", () => {
  useLibrary();
  render(<Form start={{ skills: ["tdd"] }} />);
  const list = screen.getByRole("list", { name: "Bundled skills" });
  expect(list).toHaveTextContent("deploybundled");
  expect(within(list).queryByRole("button")).toBeNull();
  expect(within(skillsGroup()).getByText("This agent · 2")).toBeInTheDocument();
  const tdd = within(skillsGroup()).getByText("tdd").closest("li") as HTMLElement;
  expect(tdd).toHaveTextContent("Library");
});

test("an untrusted description shows its bidi controls as tokens", async () => {
  useLibrary({
    hostDir: "/s",
    groups: [{ group: "host", kind: "host", skills: [ok("sneaky", "safe‮evil")] }],
  });
  render(<Form bundled={[]} />);
  await openAll();
  expect(screen.getByRole("option", { name: /sneaky/ })).toHaveTextContent("safe⟨U+202E⟩evil");
});

test("empty states: nothing in Skills, and everything already added", async () => {
  useLibrary({ hostDir: "/s", groups: [{ group: "host", kind: "host", skills: [] }] });
  const first = render(<Form bundled={[]} />);
  await open();
  expect(screen.getByText("No skills in Skills yet.")).toBeInTheDocument();
  first.unmount();

  useLibrary({ hostDir: "/s", groups: [{ group: "host", kind: "host", skills: [ok("tdd")] }] });
  render(<Form bundled={[]} start={{ skills: ["tdd"] }} />);
  await open();
  expect(screen.getByText("Every skill is already added.")).toBeInTheDocument();
});

test("when every skill is unusable, the empty line doesn't claim there are none", async () => {
  useLibrary({
    hostDir: "/s",
    groups: [{ group: "host", kind: "host", skills: [{ ...ok("broken"), state: "unusable" }] }],
  });
  render(<Form bundled={[]} />);
  await open();
  expect(screen.getByText("1 skill can't be used here: hidden or unusable.")).toBeInTheDocument();
  expect(screen.queryByText("No skills in Skills yet.")).not.toBeInTheDocument();
});

test("the picker does not fetch on mount: the Library list is already cached", async () => {
  const api = useLibrary();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(libraryQueryOptions.queryKey, LIBRARY);
  render(<Form client={client} />);
  expect(screen.getByRole("button", { name: "Add skill" })).toBeInTheDocument();
  await openAll();
  expect(screen.getByRole("option", { name: /tdd/ })).toBeInTheDocument();
  expect(api.calls.filter((c) => c.url === "/api/library/skills")).toHaveLength(0);
});

test("a window focus refetches the Library list, so a skill added on disk shows in the picker", async () => {
  const state = { library: LIBRARY as unknown };
  const api = useLibrary();
  api.on("GET /api/library/skills", () => json(state.library));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(libraryQueryOptions.queryKey, LIBRARY);
  render(<Form client={client} />);
  state.library = {
    ...LIBRARY,
    groups: [
      {
        ...LIBRARY.groups[0],
        skills: [
          ...(LIBRARY.groups[0] as { skills: unknown[] }).skills,
          ok("fresh", "New on disk."),
        ],
      },
      ...LIBRARY.groups.slice(1),
    ],
  };
  focusManager.setFocused(false);
  focusManager.setFocused(true);
  await openAll();
  expect(await screen.findByRole("option", { name: /fresh/ })).toBeInTheDocument();
  expect(api.calls.filter((c) => c.url === "/api/library/skills")).toHaveLength(1);
});

test("a Library skill's row names it as a link to its source's skill page", async () => {
  useLibrary();
  render(<Form start={{ skills: ["from-github"] }} />);
  expect(await screen.findByRole("link", { name: "from-github" })).toHaveAttribute(
    "href",
    "/skills/source%3As1/from-github",
  );
});

test("clicking the link on a row does not remove or change it", async () => {
  useLibrary();
  const onValue = vi.fn();
  render(
    <Form start={{ skills: ["tdd"] }} onValue={onValue}>
      <Where />
    </Form>,
  );
  expect(await screen.findByTestId("where")).toHaveTextContent("/");
  await userEvent.click(await screen.findByRole("link", { name: "tdd" }));
  await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent(/^\/skills\//));
  expect(onValue).not.toHaveBeenCalled();
  expect(screen.getByRole("link", { name: "tdd" })).toBeInTheDocument();
});

test("a modified click on the link is left to the browser, not prevented", async () => {
  useLibrary();
  render(<Form start={{ skills: ["tdd"] }} />);
  const link = await screen.findByRole("link", { name: "tdd" });
  // fireEvent answers false when the click was default-prevented (the router would have navigated in-app).
  expect(fireEvent.click(link, { metaKey: true })).toBe(true);
});

test("a profile's bundled skill links to the profile's skill page", () => {
  useLibrary();
  render(<Form bundled={["lint"]} scopeRef={{ kind: "profile", name: "dev" }} />);
  expect(
    within(screen.getByRole("list", { name: "Bundled skills" })).getByRole("link", {
      name: "lint",
    }),
  ).toHaveAttribute("href", "/skills/profile%3Adev/lint");
});

test("a kit's own bundled skill links to the kit's skill page", () => {
  useLibrary();
  render(<Form bundled={["lint"]} scopeRef={{ kind: "kit", name: "k1" }} />);
  expect(screen.getByRole("link", { name: "lint" })).toHaveAttribute(
    "href",
    "/skills/kit%3Ak1/lint",
  );
});

test("an agent's bundled skill is plain text", () => {
  useLibrary();
  render(<Form bundled={["lint"]} />);
  expect(screen.getByText("lint")).toBeInTheDocument();
  expect(screen.queryByRole("link", { name: "lint" })).toBeNull();
});
