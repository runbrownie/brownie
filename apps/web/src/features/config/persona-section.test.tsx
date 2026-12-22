import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import { type HarnessProps, ScopeHarness } from "@/test/config-harness";
import { PersonaSection } from "./persona-section";

function show(props: HarnessProps & { readOnly?: boolean } = {}) {
  const { readOnly, ...draft } = props;
  return render(
    <ScopeHarness yaml={{ runner: "this-machine-docker" }} readOnly={readOnly} {...draft}>
      <PersonaSection />
    </ScopeHarness>,
  );
}

test("Persona edits the persona.md draft and nothing else", async () => {
  const onFiles = vi.fn();
  show({ files: { "persona.md": "You review UI.\n" }, onFiles });
  const box = screen.getByRole("textbox", { name: "Persona" });
  expect(box).toHaveValue("You review UI.\n");
  await userEvent.type(box, "!");
  const files = onFiles.mock.calls.at(-1)?.[0];
  expect(files["persona.md"]).toBe("You review UI.\n!");
  expect(files["agent.yaml"]).toBe("runner: this-machine-docker\n");
});

test("an empty persona is an empty editor; the workspace notes are never shown", () => {
  show();
  expect(screen.getByRole("textbox", { name: "Persona" })).toHaveValue("");
  expect(screen.queryByText(/notes/i)).toBeNull();
});

test("read-only: the persona is text, its lines kept, with no textarea", () => {
  show({ files: { "persona.md": "# Role\nYou review." }, readOnly: true });
  expect(screen.queryByRole("textbox")).toBeNull();
  const value = screen.getByText("Persona", { selector: "dt" }).nextElementSibling;
  expect(value?.textContent).toBe("# Role\nYou review.");
});
