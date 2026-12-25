import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import { type HarnessProps, ScopeHarness } from "@/test/config-harness";
import { PermissionsSection } from "./permissions-section";
import type { RawTarget } from "./scope";

const JSON_TEXT = `${JSON.stringify({ deny: ["command(git push)", "read_file(~/.ssh)"] }, null, 2)}\n`;
const FILES_HELP =
  "Blocks this file, or everything in this folder. ~/ is the agent's home on its runner. A guard against mistakes, not a security boundary.";

function show(
  props: HarnessProps & { readOnly?: boolean; onShowRaw?: (at: RawTarget) => void } = {},
) {
  const { readOnly, onShowRaw, ...draft } = props;
  return render(
    <ScopeHarness
      yaml={{ harness: "antigravity", runner: "this-machine-docker" }}
      files={{ "antigravity.json": JSON_TEXT }}
      readOnly={readOnly}
      onShowRaw={onShowRaw}
      {...draft}
    >
      <PermissionsSection harness="antigravity" />
    </ScopeHarness>,
  );
}
const filesOf = (fn: ReturnType<typeof vi.fn>): Record<string, string> =>
  fn.mock.lastCall?.[0] ?? {};
const lastDeny = (fn: ReturnType<typeof vi.fn>): unknown =>
  JSON.parse(filesOf(fn)["antigravity.json"] ?? "{}").deny;
const denyList = () => screen.getByRole("list", { name: "Deny rules · 2" });

async function pickAction(name: string) {
  await userEvent.click(screen.getByRole("combobox", { name: "Action" }));
  await userEvent.click(await screen.findByRole("option", { name: new RegExp(`^${name}`) }));
}

test("the note follows the runner: container vs host copy", () => {
  const { unmount } = show();
  expect(
    screen.getByText(
      "Antigravity runs without approval prompts. Its limits are its container and the rules below.",
    ),
  ).toBeInTheDocument();
  // The interim Claude note is gone.
  expect(screen.queryByText(/settings\.json/)).toBeNull();
  unmount();
  show({ yaml: { harness: "antigravity", runner: "this-machine-host" } });
  expect(
    screen.getByText(
      "Antigravity runs without approval prompts. Here its only limit is the deny rules below.",
    ),
  ).toBeInTheDocument();
});

test("lists stored rules as 'Run a command · command' with the target, as typed", () => {
  show();
  expect(screen.getByText("Deny rules · 2")).toBeInTheDocument();
  const rows = within(denyList()).getAllByRole("listitem");
  expect(within(rows[0] as HTMLElement).getByText("Run a command · command")).toBeInTheDocument();
  expect(within(rows[0] as HTMLElement).getByText("git push")).toBeInTheDocument();
  expect(within(rows[1] as HTMLElement).getByText("Read a file · read_file")).toBeInTheDocument();
  // Never the expanded path.
  expect(within(rows[1] as HTMLElement).getByText("~/.ssh")).toBeInTheDocument();
  expect(
    screen.getByText(
      "A command rule blocks commands that start with the target; start with regex: for a pattern. A guard against mistakes, not a security boundary.",
    ),
  ).toBeInTheDocument();
});

test("empty: No deny rules.", () => {
  show({ files: { "antigravity.json": "" } });
  expect(screen.getByText("Deny rules · 0")).toBeInTheDocument();
  expect(screen.getByText("No deny rules.")).toBeInTheDocument();
});

test("Add → pick Read a file → shows the ~/.ssh placeholder and the files help", async () => {
  show();
  await userEvent.click(screen.getByRole("button", { name: "Add" }));
  const box = screen.getByRole("textbox", { name: "Add deny rule" });
  expect(box).toHaveAttribute("placeholder", "git push");
  expect(
    screen.getByText(
      "Blocks commands that start with this; start with regex: for a pattern. A guard against mistakes, not a security boundary.",
    ),
  ).toBeInTheDocument();
  await pickAction("Read a file");
  expect(screen.getByRole("textbox", { name: "Add deny rule" })).toHaveAttribute(
    "placeholder",
    "~/.ssh",
  );
  expect(screen.getByText(FILES_HELP)).toBeInTheDocument();
});

test.each([
  ["Write a file", ".github/workflows", FILES_HELP],
  [
    "Read a URL",
    "example.com",
    "Blocks this domain and its subdomains. A guard against mistakes, not a security boundary.",
  ],
  [
    "Open a page in the browser",
    "example.com",
    "Blocks this domain and its subdomains. A guard against mistakes, not a security boundary.",
  ],
  [
    "Download a URL",
    "example.com",
    "Blocks this domain and its subdomains. A guard against mistakes, not a security boundary.",
  ],
  [
    "Use an MCP tool",
    "github/delete_repo",
    "Blocks this tool; use server/* for all of a server's tools. A guard against mistakes, not a security boundary.",
  ],
])("%s shows the %s placeholder and its help", async (action, placeholder, help) => {
  show();
  await userEvent.click(screen.getByRole("button", { name: "Add" }));
  await pickAction(action);
  expect(screen.getByRole("textbox", { name: "Add deny rule" })).toHaveAttribute(
    "placeholder",
    placeholder,
  );
  expect(screen.getByText(help)).toBeInTheDocument();
});

test("saving command(git push) writes it to antigravity.json", async () => {
  const onFiles = vi.fn();
  show({ onFiles, files: { "antigravity.json": "" } });
  await userEvent.click(screen.getByRole("button", { name: "Add" }));
  await userEvent.type(screen.getByRole("textbox", { name: "Add deny rule" }), "git push");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(lastDeny(onFiles)).toEqual(["command(git push)"]);
  expect(screen.queryByRole("textbox", { name: "Add deny rule" })).toBeNull();
  // Never settings.json.
  expect(filesOf(onFiles)["settings.json"]).toBe("");
});

test("Add with a picked action and Enter appends the rule as typed", async () => {
  const onFiles = vi.fn();
  show({ onFiles });
  await userEvent.click(screen.getByRole("button", { name: "Add" }));
  await pickAction("Use an MCP tool");
  await userEvent.type(screen.getByRole("textbox", { name: "Add deny rule" }), "github/*{Enter}");
  expect(lastDeny(onFiles)).toEqual(["command(git push)", "read_file(~/.ssh)", "mcp(github/*)"]);
});

test("a glob target shows 'Use a folder path, not a glob.' and keeps the editor open", async () => {
  const onFiles = vi.fn();
  show({ onFiles });
  await userEvent.click(screen.getByRole("button", { name: "More actions for read_file(~/.ssh)" }));
  await userEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
  const box = screen.getByRole("textbox", { name: "Edit deny rule" });
  expect(box).toHaveValue("~/.ssh");
  await userEvent.clear(box);
  await userEvent.type(box, "src/*.ts{Enter}");
  expect(screen.getByText("Use a folder path, not a glob.")).toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "Edit deny rule" })).toHaveValue("src/*.ts");
  expect(screen.getByRole("textbox", { name: "Edit deny rule" })).toHaveAttribute(
    "aria-invalid",
    "true",
  );
  expect(onFiles).not.toHaveBeenCalled();
});

test.each([
  ["Read a file", "~bob/.ssh", "Use ~/ or an absolute path."],
  ["Run a command", "regex:(?=x)curl", "This regex doesn't compile."],
  ["Run a command", "regex:(", "This regex doesn't compile."],
])("%s %s is refused inline: %s", async (action, target, message) => {
  const onFiles = vi.fn();
  show({ onFiles });
  await userEvent.click(screen.getByRole("button", { name: "Add" }));
  await pickAction(action);
  await userEvent.type(screen.getByRole("textbox", { name: "Add deny rule" }), target);
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(screen.getByText(message)).toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "Add deny rule" })).toBeInTheDocument();
  expect(onFiles).not.toHaveBeenCalled();
});

test("a duplicate is refused inline", async () => {
  const onFiles = vi.fn();
  show({ onFiles });
  await userEvent.click(screen.getByRole("button", { name: "Add" }));
  await userEvent.type(screen.getByRole("textbox", { name: "Add deny rule" }), "git push{Enter}");
  expect(screen.getByText("Already in the list.")).toBeInTheDocument();
  expect(onFiles).not.toHaveBeenCalled();
});

test("Edit changes the action and target in place", async () => {
  const onFiles = vi.fn();
  show({ onFiles });
  await userEvent.click(screen.getByRole("button", { name: "More actions for command(git push)" }));
  await userEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
  await pickAction("Write a file");
  const box = screen.getByRole("textbox", { name: "Edit deny rule" });
  await userEvent.clear(box);
  await userEvent.type(box, ".github/workflows{Enter}");
  expect(lastDeny(onFiles)).toEqual(["write_file(.github/workflows)", "read_file(~/.ssh)"]);
});

test("Cancel and Escape close the editor without writing", async () => {
  const onFiles = vi.fn();
  show({ onFiles });
  await userEvent.click(screen.getByRole("button", { name: "Add" }));
  await userEvent.type(screen.getByRole("textbox", { name: "Add deny rule" }), "rm");
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("textbox", { name: "Add deny rule" })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Add" }));
  await userEvent.type(screen.getByRole("textbox", { name: "Add deny rule" }), "rm{Escape}");
  expect(screen.queryByRole("textbox", { name: "Add deny rule" })).toBeNull();
  expect(onFiles).not.toHaveBeenCalled();
});

test("Remove takes the rule out", async () => {
  const onFiles = vi.fn();
  show({ onFiles });
  await userEvent.click(screen.getByRole("button", { name: "More actions for command(git push)" }));
  await userEvent.click(screen.getByRole("menuitem", { name: "Remove" }));
  expect(lastDeny(onFiles)).toEqual(["read_file(~/.ssh)"]);
});

test("a bad entry is skipped, and the rows keep the file's own indices", async () => {
  const onFiles = vi.fn();
  show({
    onFiles,
    files: { "antigravity.json": JSON.stringify({ deny: [7, "command(rm)", "nope"] }) },
  });
  expect(screen.getByText("Deny rules · 1")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "More actions for command(rm)" }));
  await userEvent.click(screen.getByRole("menuitem", { name: "Remove" }));
  expect(lastDeny(onFiles)).toEqual([7, "nope"]);
});

test("a refused change shows the validator's message under its row", () => {
  show({
    issues: [
      {
        severity: "error",
        file: "antigravity.json",
        path: "deny.1",
        message: "Deny rules can only be removed by a human.",
      },
    ],
  });
  const row = within(denyList()).getAllByRole("listitem")[1] as HTMLElement;
  expect(within(row).getByText("Deny rules can only be removed by a human.")).toBeInTheDocument();
});

test("Built in · 2 lists the two agy rules, without a menu", () => {
  show();
  const builtIn = screen.getByRole("list", { name: "Built in · 2" });
  const rows = within(builtIn).getAllByRole("listitem");
  expect(rows).toHaveLength(2);
  expect(within(rows[0] as HTMLElement).getByText("Run a command · command")).toBeInTheDocument();
  expect(within(rows[0] as HTMLElement).getByText("agy logout")).toBeInTheDocument();
  expect(within(rows[1] as HTMLElement).getByText("agy login")).toBeInTheDocument();
  expect(within(builtIn).queryByRole("button")).toBeNull();
  // The bwn run twins are never shown.
  expect(screen.queryByText(/bwn run/)).toBeNull();
});

test("unreadable antigravity.json shows the unreadable line and Show in file", async () => {
  const onShowRaw = vi.fn();
  show({ onShowRaw, files: { "antigravity.json": '{ "deny": [' } });
  expect(
    screen.getByText("Couldn't read antigravity.json. Fix the file to change these."),
  ).toBeInTheDocument();
  // Never an empty list someone could save over.
  expect(screen.queryByText(/Deny rules ·/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Add" })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Show in file" }));
  expect(onShowRaw).toHaveBeenCalledWith({ file: "antigravity.json" });
});

test("read-only scope shows static values and no Add", () => {
  show({ readOnly: true });
  expect(screen.queryByRole("button", { name: "Add" })).toBeNull();
  expect(screen.queryByRole("button", { name: /More actions/ })).toBeNull();
  expect(within(denyList()).getByText("git push")).toBeInTheDocument();
  expect(screen.getByRole("list", { name: "Built in · 2" })).toBeInTheDocument();
});
