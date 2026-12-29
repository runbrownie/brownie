import { ApiError } from "@brownie/shared";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterAll, afterEach, beforeEach, expect, test, vi } from "vitest";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { notify, resetToasts, Toaster, toastDuration } from "./toaster";

beforeEach(() => fakeMatchMedia.install(false));
// A toast dismissed while mounted (Undo, an action) is removed by a 200 ms timer sonner never clears. Let the last
// ones run before the file's environment is torn down, or their setState throws "window is not defined".
afterAll(() => new Promise((r) => setTimeout(r, 250)));
afterEach(() => {
  vi.restoreAllMocks();
  // Sonner's store outlives a render; clear it so the next test starts with no toasts.
  act(() => {
    toast.dismiss();
  });
});

test("a toast shows its text and Undo runs once", async () => {
  const undo = vi.fn(async () => {});
  render(<Toaster />);
  act(() => notify({ text: "Archived @ada.", undo }));
  const button = await screen.findByRole("button", { name: "Undo" });
  await userEvent.click(button);
  expect(button).toBeDisabled();
  button.removeAttribute("disabled");
  fireEvent.click(button);
  expect(undo).toHaveBeenCalledTimes(1);
  expect(screen.getByText("Archived @ada.")).toBeInTheDocument();
});

test("a failing undo shows the server's message", async () => {
  const undo = async () => {
    throw new ApiError(409, "conflict", "Already restored.", {});
  };
  render(<Toaster />);
  act(() => notify({ text: "Deleted S-1.", undo }));
  await userEvent.click(await screen.findByRole("button", { name: "Undo" }));
  expect(await screen.findByText("Already restored.")).toBeInTheDocument();
});

test("an undo that throws synchronously shows the fallback", async () => {
  const undo = (() => {
    throw new Error("boom");
  }) as () => Promise<void>;
  render(<Toaster />);
  act(() => notify({ text: "Deleted S-2.", undo }));
  await userEvent.click(await screen.findByRole("button", { name: "Undo" }));
  expect(await screen.findByText("Couldn't undo: can't reach the server.")).toBeInTheDocument();
});

test("an action button runs its callback", async () => {
  const run = vi.fn();
  render(<Toaster />);
  act(() => notify({ text: "Created T-1.", action: { label: "Open", run } }));
  await userEvent.click(await screen.findByRole("button", { name: "Open" }));
  expect(run).toHaveBeenCalledTimes(1);
});

test("a toast is held while a modal is open, shown when it closes, and the observer disconnects", async () => {
  const disconnect = vi.spyOn(MutationObserver.prototype, "disconnect");
  const modal = document.createElement("div");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("data-state", "open");
  document.body.append(modal);
  render(<Toaster />);
  act(() => notify({ text: "Held toast." }));
  await new Promise((r) => setTimeout(r, 50));
  expect(screen.queryByText("Held toast.")).toBeNull();
  disconnect.mockClear();
  await act(async () => {
    modal.remove();
    await new Promise((r) => setTimeout(r, 0));
  });
  expect(await screen.findByText("Held toast.")).toBeInTheDocument();
  await waitFor(() => expect(disconnect).toHaveBeenCalled());
});

test("a held toast waits until the toaster is no longer aria-hidden", async () => {
  const root = document.createElement("div");
  document.body.append(root);
  root.setAttribute("aria-hidden", "true");
  const modal = document.createElement("div");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("data-state", "open");
  document.body.append(modal);
  render(<Toaster />, { container: root });
  act(() => notify({ text: "Late toast." }));
  // The modal's state flips to closed while Radix's aria-hidden is still on the toaster's tree.
  await act(async () => {
    modal.setAttribute("data-state", "closed");
    await new Promise((r) => setTimeout(r, 50));
  });
  expect(screen.queryByText("Late toast.")).toBeNull();
  await act(async () => {
    root.removeAttribute("aria-hidden");
    modal.remove();
    await new Promise((r) => setTimeout(r, 0));
  });
  expect(await screen.findByText("Late toast.")).toBeInTheDocument();
  root.remove();
});

test("resetToasts drops held toasts and stops watching", async () => {
  const disconnect = vi.spyOn(MutationObserver.prototype, "disconnect");
  const modal = document.createElement("div");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("data-state", "open");
  document.body.append(modal);
  render(<Toaster />);
  act(() => notify({ text: "Previous user's toast." }));
  disconnect.mockClear();
  resetToasts();
  expect(disconnect).toHaveBeenCalled();
  await act(async () => {
    modal.remove();
    await new Promise((r) => setTimeout(r, 50));
  });
  expect(screen.queryByText("Previous user's toast.")).toBeNull();
  // The next toast is not queued behind the dropped one.
  act(() => notify({ text: "Fresh toast." }));
  expect(await screen.findByText("Fresh toast.")).toBeInTheDocument();
});

test("duration is 60ms per character, at least 5s", () => {
  expect(toastDuration("x".repeat(120))).toBe(7200);
  expect(toastDuration("short")).toBe(5000);
});

test("a toast with the id of one on screen updates it in place, never a second toast", async () => {
  render(<Toaster />);
  act(() => notify({ id: "turn-1", text: "Chief of Staff created @qa" }));
  await screen.findByText("Chief of Staff created @qa");
  act(() => notify({ id: "turn-1", text: "Chief of Staff made 2 changes" }));
  await screen.findByText("Chief of Staff made 2 changes");
  expect(screen.queryByText("Chief of Staff created @qa")).toBeNull();
  expect(screen.getAllByText(/^Chief of Staff/)).toHaveLength(1);
});

test("a toast with no end stays until its Close button is pressed", async () => {
  render(<Toaster />);
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    act(() => {
      notify({ text: "Passing by." });
      notify({ text: "Stays here.", durationMs: Number.POSITIVE_INFINITY });
    });
    const kept = (await screen.findByText("Stays here.")).closest("li") as HTMLElement;
    const passing = (await screen.findByText("Passing by.")).closest("li") as HTMLElement;
    expect(within(passing).queryByRole("button", { name: "Close" })).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(screen.queryByText("Passing by.")).toBeNull();
    expect(kept).toBeInTheDocument();
    fireEvent.click(within(kept).getByRole("button", { name: "Close" }));
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(screen.queryByText("Stays here.")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

test("a toast with no end runs its action and leaves", async () => {
  const run = vi.fn();
  render(<Toaster />);
  act(() =>
    notify({
      text: "Not all of it.",
      durationMs: Number.POSITIVE_INFINITY,
      action: { label: "Details", run },
    }),
  );
  await userEvent.click(await screen.findByRole("button", { name: "Details" }));
  expect(run).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(screen.queryByText("Not all of it.")).toBeNull());
});

test("after a sign-out, the next user doesn't see a toast that was still there", async () => {
  const first = render(<Toaster />);
  act(() => notify({ text: "Alice's toast.", durationMs: Number.POSITIVE_INFINITY }));
  await screen.findByText("Alice's toast.");
  resetToasts();
  first.unmount();
  render(<Toaster />);
  act(() => notify({ text: "Bo's toast." }));
  await screen.findByText("Bo's toast.");
  expect(screen.queryByText("Alice's toast.")).toBeNull();
});
