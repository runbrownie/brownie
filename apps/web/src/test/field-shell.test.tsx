import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test } from "vitest";
import { FieldShell } from "@/components/field-shell";
import { FormField } from "@/components/form-field";
import { PasswordInput } from "@/components/password-input";
import { TokenField } from "@/features/settings/forms/shared";

const input = (a: { id: string; describedBy?: string; invalid: boolean }) => (
  <input id={a.id} aria-describedby={a.describedBy} aria-invalid={a.invalid || undefined} />
);

test("FieldShell wires label, help and error; error replaces help", () => {
  const { rerender } = render(
    <FieldShell name="handle" label="Handle" help="How others address it.">
      {input}
    </FieldShell>,
  );
  expect(screen.getByLabelText("Handle")).toHaveAccessibleDescription("How others address it.");
  rerender(
    <FieldShell
      name="handle"
      label="Handle"
      help="How others address it."
      error="That handle is taken."
    >
      {input}
    </FieldShell>,
  );
  expect(screen.getByLabelText("Handle")).toHaveAccessibleDescription("That handle is taken.");
  expect(screen.getByLabelText("Handle")).toBeInvalid();
});

test("FieldShell legend is invalid with an error, and its label may carry a marker", () => {
  render(
    <FieldShell
      name="skills"
      label={
        <>
          Skills <span id="m">Custom</span>
        </>
      }
      legend
      describedBy="m"
      error="Skill docs isn't in the Library."
    >
      {() => <input aria-label="x" />}
    </FieldShell>,
  );
  const group = screen.getByRole("group", { name: "Skills Custom" });
  expect(group).toHaveAttribute("aria-invalid", "true");
  expect(group).toHaveAttribute("aria-describedby", "field-skills-error m");
});

test("FormField keeps its API (S1 tests stay green)", () => {
  render(<FormField name="email" label="Email" error="Wrong" />);
  expect(screen.getByLabelText("Email")).toHaveAccessibleDescription("Wrong");
});

test("PasswordInput toggles visibility and opts out of managers", async () => {
  render(
    <>
      <label htmlFor="tok">Token</label>
      <PasswordInput id="tok" />
    </>,
  );
  const field = screen.getByLabelText("Token");
  expect(field).toHaveAttribute("type", "password");
  expect(field).toHaveAttribute("autocomplete", "new-password");
  expect(field).toHaveAttribute("data-1p-ignore");
  await userEvent.click(screen.getByRole("button", { name: "Show value" }));
  expect(field).toHaveAttribute("type", "text");
  expect(screen.getByRole("button", { name: "Hide value" })).toBeInTheDocument();
});

test("the note line is always rendered, also without help or error", () => {
  const { container } = render(
    <FieldShell name="t" label="Title">
      {input}
    </FieldShell>,
  );
  expect(container.querySelector(".field-note")).toBeInTheDocument();
  expect(container.querySelector("[data-field]")).toBeInTheDocument();
  expect(screen.getByLabelText("Title")).not.toHaveAttribute("aria-describedby");
});

test("extra describedBy ids are kept beside the visible note", () => {
  render(
    <FieldShell name="p" label="Skills" legend help="h" describedBy="marker">
      {() => <input aria-label="x" />}
    </FieldShell>,
  );
  expect(screen.getByRole("group", { name: "Skills" })).toHaveAttribute(
    "aria-describedby",
    "field-p-help marker",
  );
});

test("below renders after the note", () => {
  const { container } = render(
    <FieldShell name="t" label="T" below={<p>summary</p>}>
      {input}
    </FieldShell>,
  );
  const note = container.querySelector(".field-note")!;
  expect(note.nextElementSibling).toHaveTextContent("summary");
});

test("a warning describes the control but doesn't mark it invalid", () => {
  render(
    <FieldShell name="tok" label="Token" warning="Couldn't reach Claude. Try again.">
      {input}
    </FieldShell>,
  );
  const el = screen.getByLabelText("Token");
  expect(el).toHaveAccessibleDescription("Couldn't reach Claude. Try again.");
  expect(el).not.toBeInvalid();
});

test("TokenField shows a warning in its note, not in a second alert", () => {
  render(
    <TokenField
      name="credential-value"
      label="Token"
      value=""
      onChange={() => {}}
      verdict={{ warning: "Couldn't reach Claude. Try again." }}
    />,
  );
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByLabelText("Token")).toHaveAccessibleDescription(
    "Couldn't reach Claude. Try again.",
  );
});

test("TokenField shows the OAuth help for oauth_token only", () => {
  const props = {
    name: "credential-value",
    label: "Token",
    value: "",
    onChange: () => {},
    verdict: {},
  };
  const { rerender } = render(<TokenField {...props} kind="oauth_token" />);
  expect(screen.getByLabelText("Token")).toHaveAccessibleDescription(
    "Create one with claude setup-token. You won't be warned before it expires.",
  );
  rerender(<TokenField {...props} kind="api_key" />);
  expect(screen.getByLabelText("Token")).not.toHaveAccessibleDescription();
});

test("FormField puts its action in the label row and not on the input", () => {
  render(<FormField name="p" label="Path" action={<button type="button">Help</button>} />);
  const input = screen.getByLabelText("Path");
  expect(input).not.toHaveAttribute("action");
  expect(screen.getByRole("button", { name: "Help" })).toBeInTheDocument();
});

test("a subgrid field spans its parent's three rows and renders exactly label row, control and note", () => {
  const { container } = render(
    <FieldShell
      name="v"
      label="Value"
      subgrid
      className="col-span-2"
      action={<button type="button">Insert secret</button>}
    >
      {input}
    </FieldShell>,
  );
  const field = container.querySelector("[data-field]") as HTMLElement;
  expect(field).toHaveClass("grid-rows-subgrid", "row-span-3", "col-span-2");
  expect(field.children).toHaveLength(3);
  expect(field.children[1]).toBe(screen.getByLabelText("Value"));
  expect(field.children[2]).toHaveClass("field-note");
});

test("a field that isn't a subgrid keeps its own rows", () => {
  const { container } = render(
    <FieldShell name="t" label="Title">
      {input}
    </FieldShell>,
  );
  expect(container.querySelector("[data-field]")).not.toHaveClass("grid-rows-subgrid");
});
