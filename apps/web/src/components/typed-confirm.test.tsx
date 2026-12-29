import { ApiError } from "@brownie/shared";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ComponentProps, useState } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { TypedConfirm } from "@/components/typed-confirm";
import { fakeMatchMedia } from "@/test/fake-match-media";

beforeEach(() => {
  fakeMatchMedia.install(false);
});
afterEach(() => vi.useRealTimers());

const NOTE = "Type the project's name exactly as shown.";
type Props = ComponentProps<typeof TypedConfirm>;

function show(over: Partial<Props> = {}) {
  const onConfirm = vi.fn<Props["onConfirm"]>();
  const onOpenChange = vi.fn();
  const props: Props = {
    open: true,
    onOpenChange,
    name: "Brownie",
    title: "Delete it?",
    body: "It goes.",
    confirmLabel: "Delete project",
    pendingLabel: "Deleting…",
    onConfirm,
    ...over,
  };
  const view = render(<TypedConfirm {...props} />);
  const update = (next: Partial<Props>) => view.rerender(<TypedConfirm {...props} {...next} />);
  return { onConfirm, onOpenChange, update };
}
const field = () => screen.getByRole<HTMLInputElement>("textbox");
const action = () => screen.getByRole("button", { name: "Delete project" });

test.each([
  ["desktop", false],
  ["a phone", true],
])("on %s the field has the focus and asks for the name", (_, mobile) => {
  fakeMatchMedia.install(mobile);
  const focus = vi.spyOn(HTMLInputElement.prototype, "focus");
  show();
  expect(field()).toHaveFocus();
  // The body stays at its top, where it says what goes.
  expect(focus.mock.calls).toEqual([[{ preventScroll: true }]]);
  focus.mockRestore();
  expect(field()).toHaveAccessibleName("Type “Brownie” to confirm.");
  expect(field()).toHaveAccessibleDescription(NOTE);
});

test("a phone's or a browser's help doesn't change what is typed", () => {
  show();
  expect(field()).toHaveAttribute("autocapitalize", "none");
  expect(field()).toHaveAttribute("autocorrect", "off");
  expect(field()).toHaveAttribute("spellcheck", "false");
  expect(field()).toHaveAttribute("autocomplete", "off");
});

test.each([
  ["nothing", "Brownie", ""],
  ["a part of the name", "Brownie", "Browni"],
  ["another case", "Brownie", "brownie"],
  ["the quotes too", "Brownie", "“Brownie”"],
])("with %s typed, the action is held and says why", async (_, name, typed) => {
  const { onConfirm } = show({ name });
  if (typed) await userEvent.type(field(), typed);
  expect(action()).toHaveAttribute("aria-disabled", "true");
  expect(action()).toHaveAccessibleDescription(NOTE);
  act(() => action().focus());
  expect(action()).toHaveFocus();
  await userEvent.click(action());
  await userEvent.type(field(), "{Enter}");
  expect(onConfirm).not.toHaveBeenCalled();
});

test.each([
  ["the name", "Brownie", "Brownie"],
  ["the name with white space around it", "Brownie", "  Brownie "],
  ["an accent in another Unicode form", "Café", "Cafe\u0301"],
  ["a name with quotes in it", "The “big” one's", "The “big” one's"],
])("%s, typed or pasted, frees the action", async (_, name, typed) => {
  const { onConfirm } = show({ name });
  await userEvent.type(field(), typed);
  expect(action()).not.toHaveAttribute("aria-disabled");
  await userEvent.clear(field());
  expect(action()).toHaveAttribute("aria-disabled", "true");
  await userEvent.click(field());
  await userEvent.paste(typed);
  await userEvent.click(action());
  expect(onConfirm).toHaveBeenCalledExactlyOnceWith(typed);
});

test("Enter in the field confirms once the name matches", async () => {
  const { onConfirm } = show();
  await userEvent.type(field(), "Brownie{Enter}");
  expect(onConfirm).toHaveBeenCalledTimes(1);
});

test("at 390px a name of 40 wide characters is there whole and can be confirmed", async () => {
  fakeMatchMedia.install(true);
  const name = "漢".repeat(40);
  const { onConfirm } = show({ name });
  expect(field()).toHaveAccessibleName(`Type “${name}” to confirm.`);
  await userEvent.click(field());
  await userEvent.paste(name);
  await userEvent.click(action());
  expect(onConfirm).toHaveBeenCalledTimes(1);
});

test.each([
  ["desktop", false, "Escape"],
  ["desktop", false, "Close"],
  ["a phone", true, "Escape"],
  ["a phone", true, "Close"],
])("on %s (mobile: %s) it can be closed while it runs, by %s", async (_, mobile, how) => {
  fakeMatchMedia.install(mobile);
  const { onOpenChange } = show({ onConfirm: () => new Promise<void>(() => {}) });
  await userEvent.type(field(), "Brownie{Enter}");
  const running = screen.getByRole("button", { name: "Deleting…" });
  expect(running).toHaveAttribute("aria-busy", "true");
  expect(field()).toHaveAttribute("readonly");
  expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
  await userEvent.click(running);
  expect(onOpenChange).not.toHaveBeenCalled();
  if (how === "Escape") await userEvent.keyboard("{Escape}");
  else await userEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(onOpenChange).toHaveBeenCalledWith(false);
});

test("after 10 s it shows the time that has passed", async () => {
  show({ onConfirm: () => new Promise<void>(() => {}) });
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  await user.type(field(), "Brownie{Enter}");
  const running = screen.getByRole("button", { name: "Deleting…" });
  expect(running).not.toHaveTextContent(/\d/);
  await act(() => vi.advanceTimersByTimeAsync(11_000));
  // One space, in one element: the button puts a gap between its own children.
  expect(running.querySelector(":scope > span")?.textContent).toMatch(/^Deleting…\u00a01\ds$/);
  // Its ticks aren't read out.
  expect(running).toHaveAccessibleName("Deleting…");
});

test("a failure is said above the buttons, and the typed name is kept", async () => {
  show({ onConfirm: () => Promise.reject(new ApiError(500, "x", "It failed.")) });
  await userEvent.type(field(), "Brownie{Enter}");
  expect(await within(screen.getByRole("alert")).findByText("It failed.")).toBeInTheDocument();
  expect(field()).toHaveValue("Brownie");
  expect(action()).not.toHaveAttribute("aria-disabled");
  expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
});

test("blocked, it says why and holds the action until it isn't any more", async () => {
  const { onConfirm, update } = show();
  await userEvent.type(field(), "Brownie");
  update({ blocked: "Somebody else does it." });
  expect(screen.getByRole("alert")).toHaveTextContent("Somebody else does it.");
  expect(action()).toHaveAttribute("aria-disabled", "true");
  await userEvent.type(field(), "{Enter}");
  expect(onConfirm).not.toHaveBeenCalled();
  update({ blocked: undefined });
  expect(screen.queryByText("Somebody else does it.")).toBeNull();
  await userEvent.type(field(), "{Enter}");
  expect(onConfirm).toHaveBeenCalledTimes(1);
});

test("once it can't be done any more it says why, and offers only Close, which has the focus", async () => {
  const { onOpenChange, update } = show();
  update({ over: "It was restored." });
  expect(await screen.findByText("It was restored.")).toBeInTheDocument();
  expect(screen.queryByRole("textbox")).toBeNull();
  const buttons = within(screen.getByRole("alertdialog")).getAllByRole("button");
  expect(buttons.map((b) => b.textContent)).toEqual(["Close"]);
  await waitFor(() => expect(buttons[0]).toHaveFocus());
  await userEvent.keyboard("{Enter}");
  expect(onOpenChange).toHaveBeenCalledWith(false);
});

function Twice() {
  const [open, setOpen] = useState(true);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Again
      </button>
      <TypedConfirm
        open={open}
        onOpenChange={setOpen}
        name="Brownie"
        title="T"
        body="B"
        confirmLabel="Delete project"
        pendingLabel="Deleting…"
        onConfirm={() => {}}
      />
    </>
  );
}

test("opened again, the field is empty", async () => {
  render(<Twice />);
  await userEvent.type(field(), "Brownie");
  await userEvent.keyboard("{Escape}");
  await userEvent.click(await screen.findByRole("button", { name: "Again" }));
  expect(field()).toHaveValue("");
});
