import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import { type HarnessProps, ScopeHarness } from "@/test/config-harness";
import { PermissionsSection } from "./permissions-section";
import type { RawTarget } from "./scope";

function show(
  props: HarnessProps & {
    onShowRaw?: (at: RawTarget) => void;
    readOnly?: boolean;
  } = {},
) {
  const { onShowRaw, readOnly, ...draft } = props;
  return render(
    <ScopeHarness
      yaml={{ runner: "this-machine-docker" }}
      onShowRaw={onShowRaw}
      readOnly={readOnly}
      {...draft}
    >
      <PermissionsSection harness="claude" />
    </ScopeHarness>,
  );
}

test("Permission mode reads auto when unset; Bypass writes permission_mode", async () => {
  const onYaml = vi.fn();
  show({ onYaml });
  expect(screen.getByRole("heading", { name: "Permissions and harness settings" })).toBeVisible();
  expect(screen.getByRole("radio", { name: "Auto" })).toBeChecked();
  await userEvent.click(screen.getByRole("radio", { name: "Bypass" }));
  expect(onYaml).toHaveBeenLastCalledWith({
    runner: "this-machine-docker",
    permission_mode: "bypass",
  });
});

test("an agent on a Host runner can't pick Bypass", async () => {
  const onYaml = vi.fn();
  show({ yaml: { runner: "this-machine-host" }, onYaml });
  expect(screen.getByText("Bypass mode needs a sandboxed runner.")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("radio", { name: "Bypass" }));
  expect(onYaml).not.toHaveBeenCalled();
});

test("rules and hooks are edited in settings.json: Show in file opens it", async () => {
  const onShowRaw = vi.fn();
  show({ onShowRaw });
  await userEvent.click(screen.getByRole("button", { name: "Show in file" }));
  expect(onShowRaw).toHaveBeenCalledWith({ file: "settings.json" });
});

test("on a read-only page Permission mode is its value as text, with no radios", () => {
  show({ yaml: { runner: "this-machine-docker", permission_mode: "bypass" }, readOnly: true });
  expect(screen.queryAllByRole("radio")).toEqual([]);
  expect(
    screen.getByText("Permission mode", { selector: "dt" }).nextElementSibling,
  ).toHaveTextContent("Bypass");
});
