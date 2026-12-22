import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import { type HarnessProps, ScopeHarness } from "@/test/config-harness";
import { PermissionsSection } from "./permissions-section";
import { readTomlRecord } from "./toml-record";

const TOML =
  'web_search = "live"\nforbidden_commands = [["git", "push", "--force"], ["rm", "-rf", "/"]]\n';

function show(props: HarnessProps & { readOnly?: boolean } = {}) {
  const { readOnly, ...draft } = props;
  return render(
    <ScopeHarness
      yaml={{ harness: "codex", runner: "this-machine-docker" }}
      files={{ "codex.toml": TOML }}
      readOnly={readOnly}
      {...draft}
    >
      <PermissionsSection harness="codex" />
    </ScopeHarness>,
  );
}
const filesOf = (fn: ReturnType<typeof vi.fn>): Record<string, string> =>
  fn.mock.lastCall?.[0] ?? {};
const lastToml = (fn: ReturnType<typeof vi.fn>) => readTomlRecord(filesOf(fn)["codex.toml"] ?? "");

test("the Codex form: the container note, Web search On/Off, the count in the group label, entries as text", () => {
  show();
  expect(
    screen.getByText(
      "Codex runs without approval prompts. Its limits are its container and the rules below.",
    ),
  ).toBeInTheDocument();
  expect(screen.getByRole("radio", { name: "On" })).toBeChecked();
  expect(screen.getByRole("radio", { name: "Off" })).not.toBeChecked();
  expect(screen.getByText("Forbidden commands · 2")).toBeInTheDocument();
  expect(screen.getByText("git push --force")).toBeInTheDocument();
  expect(screen.getByText("rm -rf /")).toBeInTheDocument();
  expect(
    screen.getByText(
      "Blocks any command that starts with an entry. A guard against mistakes, not a security boundary.",
    ),
  ).toBeInTheDocument();
  // No Claude-style mode field.
  expect(screen.queryByText("Permission mode")).toBeNull();
  expect(screen.queryByRole("radio", { name: "Auto" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Show in file" })).toBeNull();
});

test("a pending Host runner changes the note", () => {
  show({ yaml: { harness: "codex", runner: "this-machine-host" } });
  expect(
    screen.getByText(
      "Codex runs without approval prompts. Here its only limit is the forbidden commands below.",
    ),
  ).toBeInTheDocument();
});

test("web search Off writes codex.toml; On removes the key", async () => {
  const onFiles = vi.fn();
  show({ onFiles });
  await userEvent.click(screen.getByRole("radio", { name: "Off" }));
  expect(lastToml(onFiles)).toMatchObject({ web_search: "disabled" });
  await userEvent.click(screen.getByRole("radio", { name: "On" }));
  expect(lastToml(onFiles)?.web_search).toBeUndefined();
  // Never settings.json.
  expect(filesOf(onFiles)["settings.json"]).toBe("");
});

test("Add appends an entry as tokens; a duplicate is refused in the note", async () => {
  const onFiles = vi.fn();
  show({ onFiles });
  await userEvent.click(screen.getByRole("button", { name: "Add" }));
  await userEvent.type(
    screen.getByRole("textbox", { name: "Add forbidden command" }),
    "git reset --hard{Enter}",
  );
  expect(lastToml(onFiles)?.forbidden_commands).toEqual([
    ["git", "push", "--force"],
    ["rm", "-rf", "/"],
    ["git", "reset", "--hard"],
  ]);
  await userEvent.click(screen.getByRole("button", { name: "Add" }));
  await userEvent.type(
    screen.getByRole("textbox", { name: "Add forbidden command" }),
    "rm -rf /{Enter}",
  );
  expect(screen.getByText("Already in the list.")).toBeInTheDocument();
});

test("the ⋯ menu has Edit and Remove", async () => {
  const onFiles = vi.fn();
  show({ onFiles });
  await userEvent.click(screen.getByRole("button", { name: "More actions for git push --force" }));
  expect(screen.getByRole("menuitem", { name: "Edit" })).toBeInTheDocument();
  await userEvent.click(screen.getByRole("menuitem", { name: "Remove" }));
  expect(lastToml(onFiles)?.forbidden_commands).toEqual([["rm", "-rf", "/"]]);
});

test("Edit changes the entry in place", async () => {
  const onFiles = vi.fn();
  show({ onFiles });
  await userEvent.click(screen.getByRole("button", { name: "More actions for rm -rf /" }));
  await userEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
  const box = screen.getByRole("textbox", { name: "Edit forbidden command" });
  await userEvent.clear(box);
  await userEvent.type(box, "rm -rf ~{Enter}");
  expect(lastToml(onFiles)?.forbidden_commands).toEqual([
    ["git", "push", "--force"],
    ["rm", "-rf", "~"],
  ]);
});

test("empty: No forbidden commands.", () => {
  show({ files: { "codex.toml": "" } });
  expect(screen.getByText("Forbidden commands · 0")).toBeInTheDocument();
  expect(screen.getByText("No forbidden commands.")).toBeInTheDocument();
});

test("a refused change shows the validator's message inline under its entry, not as a toast", () => {
  show({
    issues: [
      {
        severity: "error",
        file: "codex.toml",
        path: "forbidden_commands.1",
        message: "Forbidden commands can only be removed by a human.",
      },
      {
        severity: "error",
        file: "codex.toml",
        path: "web_search",
        message: "Web search can only be turned on by a human.",
      },
    ],
  });
  const row = screen.getByText("rm -rf /").closest("li") as HTMLElement;
  expect(
    within(row).getByText("Forbidden commands can only be removed by a human."),
  ).toBeInTheDocument();
  expect(screen.getByText("Web search can only be turned on by a human.")).toBeInTheDocument();
});

test("read-only (an agent's or archived page): values as text, no controls", () => {
  show({ readOnly: true });
  expect(screen.queryAllByRole("radio")).toEqual([]);
  expect(screen.queryByRole("button", { name: "Add" })).toBeNull();
  expect(screen.queryByRole("button", { name: /More actions/ })).toBeNull();
  expect(screen.getByText("Web search", { selector: "dt" }).nextElementSibling).toHaveTextContent(
    "On",
  );
  expect(screen.getByText("git push --force")).toBeInTheDocument();
});

const SPACED = 'forbidden_commands = [["sh", "-c", "rm -rf /"], ["a b"], ["a", "b"]]\n';
const SPACED_LIST = [["sh", "-c", "rm -rf /"], ["a b"], ["a", "b"]];

test("an entry with a spaced token shows quoted, and Edit then Save leaves it identical", async () => {
  const onFiles = vi.fn();
  show({ onFiles, files: { "codex.toml": SPACED } });
  expect(screen.getByText('sh -c "rm -rf /"')).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: 'More actions for sh -c "rm -rf /"' }));
  await userEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
  expect(screen.getByRole("textbox", { name: "Edit forbidden command" })).toHaveValue(
    'sh -c "rm -rf /"',
  );
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  // Nothing changed, so what is written (if anything) is the same list.
  const written = onFiles.mock.lastCall ? lastToml(onFiles)?.forbidden_commands : SPACED_LIST;
  expect(written).toEqual(SPACED_LIST);
});

test("a typed spaced token is kept as one token; a single token and two tokens are not duplicates", async () => {
  const onFiles = vi.fn();
  show({ onFiles, files: { "codex.toml": 'forbidden_commands = [["a", "b"]]\n' } });
  await userEvent.click(screen.getByRole("button", { name: "Add" }));
  await userEvent.type(
    screen.getByRole("textbox", { name: "Add forbidden command" }),
    '"a b"{Enter}',
  );
  expect(screen.queryByText("Already in the list.")).toBeNull();
  expect(lastToml(onFiles)?.forbidden_commands).toEqual([["a", "b"], ["a b"]]);
});

test("a quote that never closes is an inline error and writes nothing", async () => {
  const onFiles = vi.fn();
  show({ onFiles });
  await userEvent.click(screen.getByRole("button", { name: "Add" }));
  await userEvent.type(
    screen.getByRole("textbox", { name: "Add forbidden command" }),
    'sh -c "rm -rf /{Enter}',
  );
  expect(screen.getByText("Close the quote.")).toBeInTheDocument();
  expect(onFiles).not.toHaveBeenCalled();
});
