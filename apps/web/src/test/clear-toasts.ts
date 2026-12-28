import { act, waitFor } from "@testing-library/react";
import { expect } from "vitest";
import { resetToasts } from "@/components/ui/toaster";

/** For the end of a test that mounts the `Toaster`, on real timers. A dismissed toast takes itself
 *  off the page on a timer, which has to run while the page is still there. */
export async function clearToasts() {
  act(() => resetToasts());
  await waitFor(() => expect(document.querySelector("[data-sonner-toast]")).toBeNull());
}

/** For `afterAll` in a file that shows toasts. Sonner takes a dismissed toast off on a 200 ms timer that it never clears,
 *  and one can be left after the toast has gone: it has to run while the page is still there. */
export const toastTimersDone = () => new Promise<void>((done) => setTimeout(done, 250));
