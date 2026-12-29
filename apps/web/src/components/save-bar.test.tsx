import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ComponentProps, useRef, useState } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { installInputModality } from "@/lib/input-modality";
import { SaveBar, SaveBarSlot } from "./save-bar";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type Props = Partial<ComponentProps<typeof SaveBar>>;

/** A page with one field and the bar: the column is the bar's focus target. */
function Page(props: Props) {
  const column = useRef<HTMLDivElement>(null);
  return (
    <div ref={column} tabIndex={-1} data-testid="column">
      <input aria-label="Name" />
      <SaveBar
        dirty={false}
        saving={false}
        outcomeKey={0}
        canSave
        onSave={() => {}}
        onDiscard={() => {}}
        returnFocus={column}
        {...props}
      />
    </div>
  );
}

/** Saving succeeds at once: the buttons give way to Saved. */
function Saving() {
  const [saved, setSaved] = useState(false);
  return (
    <Page
      dirty={!saved}
      outcomeKey={saved ? 1 : 0}
      outcome={saved ? { kind: "saved", text: "Saved." } : undefined}
      onSave={() => setSaved(true)}
    />
  );
}

/** Discard cleans the page. */
function Discarding() {
  const [dirty, setDirty] = useState(true);
  return <Page dirty={dirty} onDiscard={() => setDirty(false)} />;
}

const bar = () => screen.queryByRole("region", { name: "Save" });
/** The bar while it plays its exit: hidden from assistive tech (so it has no accessible name), still on screen. */
const barEvenLeaving = () => document.querySelector("[data-slot=save-bar]");
const save = () => screen.getByRole("button", { name: "Save changes" });

test("a clean page with no outcome shows no bar", () => {
  render(<Page />);
  expect(barEvenLeaving()).toBeNull();
});

test("a dirty page shows Unsaved changes, what saving does, Discard and Save", async () => {
  const onSave = vi.fn();
  const onDiscard = vi.fn();
  render(
    <Page dirty consequence="Restarts @dev when idle." onSave={onSave} onDiscard={onDiscard} />,
  );
  expect(bar()).toHaveTextContent("Unsaved changes");
  expect(bar()).toHaveTextContent("Restarts @dev when idle.");
  await userEvent.click(save());
  expect(onSave).toHaveBeenCalledOnce();
  await userEvent.click(screen.getByRole("button", { name: "Discard" }));
  expect(onDiscard).toHaveBeenCalledOnce();
});

test("Save is enabled whenever the bar shows, and held only when the save is blocked", async () => {
  const onSave = vi.fn();
  const { rerender } = render(<Page dirty onSave={onSave} />);
  expect(save()).not.toHaveAttribute("aria-disabled");
  rerender(<Page dirty canSave={false} consequence="Fix the errors to save." onSave={onSave} />);
  expect(save()).toHaveAttribute("aria-disabled", "true");
  expect(save()).toHaveAccessibleDescription("Fix the errors to save.");
  await userEvent.click(save());
  expect(onSave).not.toHaveBeenCalled();
});

test("while saving, Save reads Saving… and neither button acts", async () => {
  const onSave = vi.fn();
  const onDiscard = vi.fn();
  render(<Page dirty saving onSave={onSave} onDiscard={onDiscard} />);
  const pending = screen.getByRole("button", { name: "Saving…" });
  expect(pending).toHaveAttribute("aria-disabled", "true");
  expect(pending).toHaveAttribute("aria-busy", "true");
  await userEvent.click(pending);
  await userEvent.click(screen.getByRole("button", { name: "Discard" }));
  expect(onSave).not.toHaveBeenCalled();
  expect(onDiscard).not.toHaveBeenCalled();
});

test("Saved shows its consequence with no buttons, announced as a status", () => {
  render(
    <Page
      outcomeKey={1}
      outcome={{ kind: "saved", text: "Saved.", consequence: "Restarting @dev when idle." }}
    />,
  );
  expect(screen.getByRole("status")).toHaveTextContent("Saved. Restarting @dev when idle.");
  expect(screen.queryByRole("button")).toBeNull();
});

test("Saved leaves 4 s after the pointer leaves the bar, not while it is over it", () => {
  vi.useFakeTimers();
  render(<Page outcomeKey={1} outcome={{ kind: "saved", text: "Saved." }} />);
  fireEvent.pointerEnter(bar() as HTMLElement);
  act(() => vi.advanceTimersByTime(10_000));
  expect(bar()).not.toBeNull();
  fireEvent.pointerLeave(bar() as HTMLElement);
  act(() => vi.advanceTimersByTime(3_900));
  expect(bar()).not.toBeNull();
  act(() => vi.advanceTimersByTime(100));
  expect(bar()).toBeNull();
  act(() => vi.advanceTimersByTime(150));
  expect(barEvenLeaving()).toBeNull();
});

test("a Discarded note stays while focus is in the bar (its Undo), and leaves 4 s after focus goes", () => {
  vi.useFakeTimers();
  render(
    <Page
      outcomeKey={1}
      outcome={{ kind: "note", text: "Discarded", action: <button type="button">Undo</button> }}
    />,
  );
  act(() => screen.getByRole("button", { name: "Undo" }).focus());
  act(() => vi.advanceTimersByTime(10_000));
  expect(bar()).not.toBeNull();
  act(() => screen.getByRole("textbox", { name: "Name" }).focus());
  act(() => vi.advanceTimersByTime(4_000));
  expect(bar()).toBeNull();
});

test("a new outcome after Saved shows again (the next save's Saved is not dismissed)", () => {
  vi.useFakeTimers();
  const { rerender } = render(<Page outcomeKey={1} outcome={{ kind: "saved", text: "Saved." }} />);
  act(() => vi.advanceTimersByTime(5_000));
  expect(bar()).toBeNull();
  rerender(<Page outcomeKey={2} outcome={{ kind: "saved", text: "Saved." }} />);
  expect(bar()).toHaveTextContent("Saved.");
});

test("Discarded is announced as its own words, not as Saved", () => {
  render(<Page outcomeKey={1} outcome={{ kind: "note", text: "Discarded" }} />);
  expect(screen.getByRole("status")).toHaveTextContent(/^Discarded$/);
});

test("an error is an alert beside Discard and Save, and stays", () => {
  vi.useFakeTimers();
  render(
    <Page dirty outcomeKey={1} outcome={{ kind: "error", text: "Couldn't save. Try again." }} />,
  );
  expect(screen.getByRole("alert")).toHaveTextContent("Couldn't save. Try again.");
  expect(save()).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Discard" })).toBeInTheDocument();
  act(() => vi.advanceTimersByTime(10_000));
  expect(bar()).not.toBeNull();
});

test("a stale file shows its notice with Reload and no Save", async () => {
  const onReload = vi.fn();
  render(
    <Page
      dirty
      outcomeKey={1}
      outcome={{ kind: "stale", text: "This configuration changed since you opened it.", onReload }}
    />,
  );
  expect(screen.getByRole("alert")).toHaveTextContent("This configuration changed");
  expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Reload" }));
  expect(onReload).toHaveBeenCalledOnce();
});

test.each([
  ["Meta", { metaKey: true }],
  ["Control", { ctrlKey: true }],
])("%s+S saves a dirty page and keeps the browser's Save page away", (_, mod) => {
  const onSave = vi.fn();
  render(<Page dirty onSave={onSave} />);
  const e = new KeyboardEvent("keydown", { key: "s", bubbles: true, cancelable: true, ...mod });
  act(() => void screen.getByRole("textbox", { name: "Name" }).dispatchEvent(e));
  expect(onSave).toHaveBeenCalledOnce();
  expect(e.defaultPrevented).toBe(true);
});

test("⌘S on a clean page saves nothing, and the bar never saves a key an editor already handled", () => {
  const onSave = vi.fn();
  const { rerender } = render(<Page onSave={onSave} />);
  fireEvent.keyDown(document.body, { key: "s", metaKey: true });
  expect(onSave).not.toHaveBeenCalled();
  rerender(<Page dirty onSave={onSave} />);
  const handled = new KeyboardEvent("keydown", {
    key: "s",
    metaKey: true,
    bubbles: true,
    cancelable: true,
  });
  handled.preventDefault();
  act(() => void document.body.dispatchEvent(handled));
  expect(onSave).not.toHaveBeenCalled();
});

test("Save names its shortcut for assistive tech", () => {
  render(<Page dirty />);
  expect(save()).toHaveAttribute("aria-keyshortcuts", expect.stringMatching(/^(Meta|Control)\+S$/));
});

test("when Save's own click removes the buttons, focus goes to the form column", async () => {
  render(<Saving />);
  await userEvent.click(save());
  expect(screen.getByTestId("column")).toHaveFocus();
});

test("when the bar leaves while it holds focus, focus goes to the form column", async () => {
  render(<Discarding />);
  await userEvent.click(screen.getByRole("button", { name: "Discard" }));
  expect(screen.getByTestId("column")).toHaveFocus();
});

test("a bar a click dismissed lingers for its exit; one dismissed from the keyboard goes at once", async () => {
  const off = installInputModality();
  const { unmount } = render(<Discarding />);
  await userEvent.click(screen.getByRole("button", { name: "Discard" }));
  expect(bar()).toBeNull();
  expect(barEvenLeaving()).not.toBeNull();
  unmount();

  render(<Discarding />);
  screen.getByRole("button", { name: "Discard" }).focus();
  await userEvent.keyboard("{Enter}");
  expect(barEvenLeaving()).toBeNull();
  off();
});

test("under a SaveBarSlot the bar renders in the slot, outside the page body", () => {
  render(
    <SaveBarSlot>
      <div data-testid="body">
        <Page dirty />
      </div>
    </SaveBarSlot>,
  );
  expect(bar()).not.toBeNull();
  expect(screen.getByTestId("body")).not.toContainElement(bar());
});

/** The window is 768px high here, and the bar 200px: it covers what is below 568px. */
function fieldAt(top: number, height = 40) {
  const el = screen.getByRole("textbox", { name: "Name" });
  el.getBoundingClientRect = () => new DOMRect(0, top, 300, height);
  const scroll = vi.fn();
  el.scrollIntoView = scroll;
  return { el, scroll };
}
const inSlot = (props: Props) => (
  <SaveBarSlot>
    <Page {...props} />
  </SaveBarSlot>
);
test.each([
  ["covers", 600, 1],
  ["covers in part", 540, 1],
  ["leaves clear", 500, 0],
])("a bar that comes up scrolls the focused field into view when it %s it", (_, top, times) => {
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(200);
  const { rerender } = render(inSlot({}));
  const { el, scroll } = fieldAt(top);
  el.focus();
  rerender(inSlot({ dirty: true }));
  expect(scroll).toHaveBeenCalledTimes(times);
  if (times) expect(scroll).toHaveBeenCalledWith({ block: "nearest" });
});

test("a bar that comes up scrolls nothing when no field is focused, or the focused one was out of view", () => {
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(200);
  const { rerender } = render(inSlot({}));
  const { el, scroll } = fieldAt(600);
  rerender(inSlot({ dirty: true }));
  rerender(inSlot({ active: false }));
  const below = fieldAt(900);
  el.focus();
  rerender(inSlot({ dirty: true }));
  expect(scroll).not.toHaveBeenCalled();
  expect(below.scroll).not.toHaveBeenCalled();
});

test("a bar that comes up doesn't scroll a focused field with no room above it", () => {
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(200);
  const { rerender } = render(inSlot({}));
  const { el, scroll } = fieldAt(0, 2000);
  el.focus();
  rerender(inSlot({ dirty: true }));
  expect(scroll).not.toHaveBeenCalled();
});

/** Two tabs with a bar each; only the shown tab's is active. */
function Tabs({ on }: { on: "a" | "b" }) {
  return (
    <SaveBarSlot>
      <Page dirty active={on === "a"} consequence="Tab a" />
      <Page dirty active={on === "b"} consequence="Tab b" />
    </SaveBarSlot>
  );
}

test("switching tabs swaps the bars at once and keeps the scroll margin", () => {
  const { rerender } = render(<Tabs on="a" />);
  rerender(<Tabs on="b" />);
  const bars = document.querySelectorAll("[data-slot=save-bar]");
  expect(bars).toHaveLength(1);
  expect(bars[0]).toHaveTextContent("Tab b");
  expect(document.documentElement.style.getPropertyValue("--page-footer-clearance")).not.toBe("");
});

test("a bar that left under the pointer still lets the next Saved linger out", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { rerender } = render(<Page dirty />);
  fireEvent.pointerEnter(bar() as HTMLElement);
  rerender(<Page />);
  act(() => vi.advanceTimersByTime(200));
  expect(barEvenLeaving()).toBeNull();
  rerender(<Page outcomeKey={1} outcome={{ kind: "saved", text: "Saved." }} />);
  act(() => vi.advanceTimersByTime(4_000));
  expect(bar()).toBeNull();
});

test("clicking the page's blank space leaves focus where the click put it", async () => {
  render(<Page dirty />);
  save().focus();
  await userEvent.click(document.body);
  expect(screen.getByTestId("column")).not.toHaveFocus();
});

test("a Saved reached from the keyboard still animates its timed exit", async () => {
  const off = installInputModality();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  render(<Saving />);
  save().focus();
  await user.keyboard("{Enter}");
  expect(bar()).toHaveTextContent("Saved.");
  act(() => vi.advanceTimersByTime(4_000));
  expect(bar()).toBeNull();
  expect(barEvenLeaving()).not.toBeNull();
  act(() => vi.advanceTimersByTime(150));
  expect(barEvenLeaving()).toBeNull();
  off();
});
