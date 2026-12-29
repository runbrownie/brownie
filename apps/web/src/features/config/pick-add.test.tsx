import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ComboOption } from "@/components/ui/combobox";
import { installInputModality } from "@/lib/input-modality";
import { PickAddMany } from "./pick-add";

let off = () => {};
beforeEach(() => {
  off = installInputModality();
});
afterEach(() => off());

const OPTIONS: ComboOption[] = [
  { value: "a", label: "a", group: "G" },
  { value: "secret", label: "secret", group: "G" },
  { value: "c", label: "c", group: "G" },
];

function Host({ add }: { add: (v: string) => void }) {
  const [names, setNames] = useState<string[]>([]);
  return (
    <PickAddMany
      slot={{
        id: "s",
        invalid: false,
        add: (v) => {
          add(v);
          setNames((n) => [...n, v]);
        },
        reveal: () => {},
        remove: (v) => setNames((n) => n.filter((x) => x !== v)),
      }}
      label="Add skill"
      options={OPTIONS}
      emptyText="None."
      groupRows
      noun={{ one: "skill", many: "skills" }}
      picked={names}
      onPick={(v) => (v === "secret" ? "secret can't be added here." : undefined)}
      refusalExtra={(v) => <p>Extra for {v}</p>}
      trigger={<button type="button">Add skill</button>}
    />
  );
}

test("a group's tick adds what passes; the refusal of one of its values stays shown and is announced", async () => {
  const add = vi.fn();
  render(<Host add={add} />);
  await userEvent.click(screen.getByRole("button", { name: "Add skill" }));
  const list = await screen.findByRole("listbox");
  const row = within(list).getAllByRole("option")[0] as HTMLElement;
  await userEvent.click(row.querySelector('[data-slot="group-check"]') as HTMLElement);
  expect(add.mock.calls.map(([v]) => v)).toEqual(["a", "c"]);
  // "c" passed after "secret" was refused: the refusal is still there.
  expect(screen.getByText("secret can't be added here.", { selector: "p" })).toBeInTheDocument();
  expect(screen.getByText("Extra for secret")).toBeInTheDocument();
  expect(
    screen
      .getAllByRole("status")
      .some((s) => s.textContent === "Added 2 skills. secret can't be added here."),
  ).toBe(true);
});

test("with `said`, a pick says nothing until the caller does", async () => {
  const picker = (said: string) => (
    <PickAddMany
      slot={{ id: "", invalid: false, add: () => {}, reveal: () => {}, remove: () => {} }}
      label="Add agents"
      options={OPTIONS}
      emptyText="None."
      picked={[]}
      said={said}
      trigger={<button type="button">Add</button>}
    />
  );
  const { rerender } = render(picker(""));
  await userEvent.click(screen.getByRole("button", { name: "Add" }));
  await userEvent.click(screen.getByRole("option", { name: "a" }));
  const region = () => screen.getByRole("status", { hidden: true });
  expect(region()).toBeEmptyDOMElement();
  rerender(picker("Added a"));
  expect(region()).toHaveTextContent("Added a");
});

test("without it, a pick is announced at once", async () => {
  const slot = { id: "", invalid: false, add: () => {}, reveal: () => {}, remove: () => {} };
  const trigger = <button type="button">Add</button>;
  render(
    <PickAddMany
      slot={slot}
      label="Add skill"
      options={OPTIONS}
      emptyText="None."
      picked={[]}
      trigger={trigger}
    />,
  );
  await userEvent.click(screen.getByRole("button", { name: "Add" }));
  await userEvent.click(screen.getByRole("option", { name: "a" }));
  expect(screen.getByRole("status", { hidden: true })).toHaveTextContent("Added a");
});
