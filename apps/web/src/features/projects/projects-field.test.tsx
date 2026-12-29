import type { Project } from "@brownie/shared";
import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ComponentProps, useState } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createQueryClient } from "@/lib/query-client";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { type Handler, json, mockApi } from "@/test/mock-api";
import { ProjectsField } from "./projects-field";

beforeEach(() => fakeMatchMedia.install(false));
afterEach(() => vi.unstubAllGlobals());

const project = (folder: string, over: Partial<Project> = {}): Project => ({
  id: folder,
  name: folder[0]?.toUpperCase() + folder.slice(1),
  folder,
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
const FOLDERS = ["brownie", "mindmount", "radar", "shop", "site"];
const answer = (projects: Project[]) => () =>
  json({ projects, archived: [], everyone: { blocked: false } });

type Props = Partial<ComponentProps<typeof ProjectsField>>;
function Field({ start = [], onChange, ...p }: Props & { start?: string[] }) {
  const [value, setValue] = useState<readonly string[]>(start);
  return (
    <ProjectsField
      host={false}
      {...p}
      value={value}
      onChange={(next) => {
        onChange?.(next);
        setValue(next);
      }}
    />
  );
}

function show(projects: Project[] | Handler, props: Props & { start?: string[] } = {}) {
  const api = mockApi({
    "GET /api/projects": Array.isArray(projects) ? answer(projects) : projects,
  });
  const view = render(
    <QueryClientProvider client={createQueryClient({ queries: { retry: false } })}>
      <Field {...props} />
    </QueryClientProvider>,
  );
  return { api, ...view };
}

const group = () => screen.findByRole("group", { name: /^Projects/ });
const add = () => screen.getByRole("button", { name: "Add projects" });
const removeButton = (name: string) => screen.getByRole("button", { name: `Remove ${name}` });
const option = (name: RegExp) => screen.findByRole("option", { name });
const HELP =
  "@dev can read and write these projects' folders and Everyone. People and Chiefs of Staff can open every project.";
const HOST =
  "@dev runs on a Host runner: other agents on that machine can open these projects' files too.";

test("with no live project nothing is drawn, and nothing while the list loads", async () => {
  const { api, container } = show([]);
  expect(container).toBeEmptyDOMElement();
  await waitFor(() => expect(api.calls).toHaveLength(1));
  await new Promise((r) => setTimeout(r));
  expect(container).toBeEmptyDOMElement();
});

test("a list that can't be loaded says so, and Retry loads it and leaves the focus on Add", async () => {
  let fail = true;
  show(
    () =>
      fail
        ? json({ error: { code: "internal", message: "x" } }, 500)
        : json({ projects: [project("brownie")], archived: [], everyone: { blocked: false } }),
    { handle: "dev" },
  );
  const field = await group();
  expect(within(field).getByText("Couldn't load the list.")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Add projects" })).toBeNull();
  fail = false;
  await userEvent.tab();
  await userEvent.keyboard("{Enter}");
  await waitFor(() => expect(add()).toHaveFocus());
  expect(screen.queryByText("Couldn't load the list.")).toBeNull();
});

test("with none picked there are no chips and no note, and the help", async () => {
  show([project("brownie", { blocked: true })], { handle: "dev", host: true });
  const field = await group();
  expect(field).toHaveAccessibleName("Projects Optional");
  expect(field).toHaveAccessibleDescription(HELP);
  expect(screen.queryByRole("list")).toBeNull();
  expect(screen.queryByRole("img", { name: "Warning" })).toBeNull();
});

test("Add is described by what describes the field", async () => {
  show([project("brownie")], { handle: "dev" });
  await group();
  expect(add()).toHaveAccessibleDescription(HELP);
});

test("without a handle the help says This agent, and Optional is left out in Configure", async () => {
  show([project("brownie")], { onNewProject: () => {} });
  const field = await group();
  expect(field).toHaveAccessibleName("Projects");
  expect(field).toHaveAccessibleDescription(
    "This agent can read and write these projects' folders and Everyone. People and Chiefs of Staff can open every project.",
  );
});

test("picked projects are chips, each with a folder glyph and its own ✕", async () => {
  show(
    FOLDERS.map((f) => project(f)),
    { start: ["brownie", "radar", "site"] },
  );
  await group();
  const chips = within(screen.getByRole("list", { name: "Picked projects" })).getAllByRole(
    "listitem",
  );
  expect(chips.map((c) => c.textContent)).toEqual(["Brownie", "Radar", "Site"]);
  for (const c of chips) expect(c.querySelector("svg.lucide-folder")).not.toBeNull();
  expect(removeButton("Radar")).toBeInTheDocument();
});

test("a pick leaves the popover open, and an option has its folder", async () => {
  const onChange = vi.fn();
  show([project("brownie"), project("mindmount", { name: "Drive" })], { onChange });
  await group();
  await userEvent.click(add());
  const brownie = await option(/Brownie/);
  expect(brownie).toHaveTextContent("shared/brownie");
  expect(within(brownie).getByText("shared/brownie")).toHaveClass(
    "font-mono",
    "text-muted-foreground",
  );
  await userEvent.click(brownie);
  expect(onChange).toHaveBeenCalledWith(["brownie"]);
  expect(screen.getByRole("listbox")).toBeInTheDocument();
  expect(await option(/Brownie/)).toHaveAttribute("aria-disabled", "true");
});

test("the search finds a project by its name and by its folder", async () => {
  show([project("brownie"), project("mindmount", { name: "Drive" })]);
  await group();
  await userEvent.click(add());
  await option(/Brownie/);
  const search = screen.getByRole("combobox", { name: "Search" });
  await userEvent.type(search, "mindmount");
  expect(screen.getAllByRole("option")).toHaveLength(1);
  await userEvent.clear(search);
  await userEvent.type(search, "Driv");
  expect(screen.getByRole("option", { name: /Drive/ })).toBeInTheDocument();
  await userEvent.clear(search);
  await userEvent.type(search, "zzz");
  expect(await screen.findByText("No project matches.")).toBeInTheDocument();
});

test("with every project picked the picker says there are none to add", async () => {
  show([project("brownie")], { start: ["brownie"] });
  await group();
  await userEvent.click(add());
  expect(await screen.findByText("No projects to add.")).toBeInTheDocument();
});

test("a chip's ✕ is 40px wide on touch, and its focus ring stays off the name", async () => {
  show([project("brownie")], { start: ["brownie"] });
  expect(await screen.findByRole("button", { name: "Remove Brownie" })).toHaveClass(
    "pointer-coarse:min-h-10",
    "pointer-coarse:min-w-10",
    "focus-visible:outline-offset-[-2px]",
  );
});

test("removing a chip moves the focus to the next one, the one before, then Add", async () => {
  show(
    FOLDERS.map((f) => project(f)),
    { start: ["brownie", "mindmount", "radar"] },
  );
  await group();
  await userEvent.click(removeButton("Mindmount"));
  expect(removeButton("Radar")).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(removeButton("Brownie")).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(add()).toHaveFocus();
});

test("the picker's last row, New project…, closes it and is reached by keyboard", async () => {
  const onNewProject = vi.fn();
  const onChange = vi.fn();
  show([project("brownie")], { onNewProject, onChange });
  await group();
  add().focus();
  await userEvent.keyboard("{Enter}");
  await option(/Brownie/);
  await userEvent.tab();
  const row = screen.getByRole("button", { name: "New project…" });
  expect(row).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(onNewProject).toHaveBeenCalledOnce();
  expect(onChange).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
  expect(add()).toHaveFocus();
});

test("in New agent the picker has no New project… row", async () => {
  show([project("brownie")]);
  await group();
  await userEvent.click(add());
  await option(/Brownie/);
  expect(screen.queryByRole("button", { name: "New project…" })).toBeNull();
});

test.each([
  [
    "dev",
    1,
    "The folder shared/brownie needs repair on the drive. Until then, @dev may not have access.",
  ],
  [
    "dev",
    2,
    "The folders shared/brownie and shared/mindmount need repair on the drive. Until then, @dev may not have access.",
  ],
  [
    "dev",
    3,
    "The folders shared/brownie, shared/mindmount and 1 more need repair on the drive. Until then, @dev may not have access.",
  ],
  [
    "dev",
    5,
    "The folders shared/brownie, shared/mindmount and 3 more need repair on the drive. Until then, @dev may not have access.",
  ],
  [
    undefined,
    1,
    "The folder shared/brownie needs repair on the drive. Until then, this agent may not have access.",
  ],
  [
    undefined,
    2,
    "The folders shared/brownie and shared/mindmount need repair on the drive. Until then, this agent may not have access.",
  ],
  [
    undefined,
    3,
    "The folders shared/brownie, shared/mindmount and 1 more need repair on the drive. Until then, this agent may not have access.",
  ],
  [
    undefined,
    5,
    "The folders shared/brownie, shared/mindmount and 3 more need repair on the drive. Until then, this agent may not have access.",
  ],
])("the repair note for %s with %i blocked, in place of the help", async (handle, n, text) => {
  show(
    FOLDERS.map((f, i) => project(f, { blocked: i < n })),
    { start: FOLDERS, ...(handle ? { handle } : {}) },
  );
  const field = await group();
  expect(field).toHaveAccessibleDescription(text);
  expect(screen.getByRole("img", { name: "Warning" })).toBeInTheDocument();
  expect(screen.queryByText(/read and write/)).toBeNull();
});

test.each([
  ["dev", HOST],
  [
    undefined,
    "This agent runs on a Host runner: other agents on that machine can open these projects' files too.",
  ],
])("the Host note for %s, in place of the help", async (handle, text) => {
  show([project("brownie")], { start: ["brownie"], host: true, ...(handle ? { handle } : {}) });
  expect(await group()).toHaveAccessibleDescription(text);
  expect(screen.getByRole("img", { name: "Warning" })).toBeInTheDocument();
  expect(screen.queryByText(/read and write/)).toBeNull();
});

const REPAIR =
  "The folder shared/brownie needs repair on the drive. Until then, @dev may not have access.";

test("both notes show, the repair one first, each with its icon", async () => {
  show([project("brownie", { blocked: true })], {
    start: ["brownie"],
    handle: "dev",
    host: true,
  });
  expect(await group()).toHaveAccessibleDescription(`${REPAIR} ${HOST}`);
  const icons = screen.getAllByRole("img", { name: "Warning" });
  expect(icons.map((i) => i.parentElement?.textContent)).toEqual([REPAIR, HOST]);
});

test("a blocked project that isn't picked has no note", async () => {
  show([project("brownie"), project("radar", { blocked: true })], {
    start: ["brownie"],
    handle: "dev",
  });
  expect(await group()).toHaveAccessibleDescription(HELP);
  expect(screen.queryByRole("img", { name: "Warning" })).toBeNull();
});

test("an error is the field's note, above the lines, in place of the help", async () => {
  show([project("brownie", { blocked: true })], {
    start: ["brownie"],
    handle: "dev",
    error: "Couldn't save the projects.",
  });
  const field = await group();
  expect(field).toHaveAccessibleDescription(`Couldn't save the projects. ${REPAIR}`);
  expect(field).toBeInvalid();
  expect(screen.queryByText(HELP)).toBeNull();
});

test("disabled, neither Add nor a ✕ does anything", async () => {
  show([project("brownie")], { start: ["brownie"], disabled: true });
  await group();
  expect(add()).toBeDisabled();
  expect(removeButton("Brownie")).toBeDisabled();
});

test("a long name without spaces wraps in its chip and its option", async () => {
  const name = "x".repeat(40);
  show([project("long", { name }), project("brownie", { name: `${name}y` })], {
    start: ["long"],
  });
  await group();
  expect(screen.getByText(name)).toHaveClass("min-w-0", "[overflow-wrap:anywhere]");
  await userEvent.click(add());
  expect(within(await option(/x{40}y/)).getByText(`${name}y`)).toHaveClass(
    "whitespace-normal",
    "[overflow-wrap:anywhere]",
  );
});

test("a bidi control character in a name shows as a token", async () => {
  show([project("brownie", { name: "Brow\u202enie" }), project("radar", { name: "Ra\u202edar" })], {
    start: ["brownie"],
  });
  await group();
  expect(screen.getByText("Brow⟨U+202E⟩nie")).toBeInTheDocument();
  expect(removeButton("Brow⟨U+202E⟩nie")).toBeInTheDocument();
  await userEvent.click(add());
  expect(await option(/Ra⟨U\+202E⟩dar/)).toBeInTheDocument();
});
