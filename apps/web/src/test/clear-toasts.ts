import { act, waitFor } from "@testing-library/react";
import { expect } from "vitest";
import { resetToasts } from "@/components/ui/toaster";

/** For the end of a test that mounts the `Toaster`, on real timers. A dismissed toast takes itself
 *  off the page on a timer, which has to run while the page is still there. */
export async function clearToasts() {
  act(() => resetToasts());
  await waitFor(() => expect(document.querySelector("[data-sonner-toast]")).toBeNull());
}
