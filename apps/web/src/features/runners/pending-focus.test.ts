import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { focusSetupOf, forgetSetupFocus, takeSetupFocus } from "./pending-focus";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  forgetSetupFocus();
  vi.useRealTimers();
});

test("the note is taken once, by the runner it was left for", () => {
  focusSetupOf("gpu-box");
  expect(takeSetupFocus("other-box")).toBe(false);
  expect(takeSetupFocus("gpu-box")).toBe(true);
  expect(takeSetupFocus("gpu-box")).toBe(false);
});

test("a note nobody came for expires, so a later mount can't take it", () => {
  focusSetupOf("gpu-box");
  vi.advanceTimersByTime(60_000);
  expect(takeSetupFocus("gpu-box")).toBe(false);
});

test("a failed navigation drops the note", () => {
  focusSetupOf("gpu-box");
  forgetSetupFocus();
  expect(takeSetupFocus("gpu-box")).toBe(false);
});
