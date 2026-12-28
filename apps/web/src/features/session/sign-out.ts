import type { QueryClient } from "@tanstack/react-query";
import { resetToasts } from "@/components/ui/toaster";
import { resetPushWithin } from "@/features/notifications/push-state";
import { resetAgentChanges } from "@/features/projects/agent-changes";
import { resetArchive } from "@/features/projects/archive";
import { resetDeletes } from "@/features/projects/deletes";
import { resetUploads } from "@/features/session/uploads";
import { resetSignIn } from "@/features/settings/sign-in/use-sign-in";
import { resetDrafts } from "@/features/sheets/drafts";
import { resetSheets } from "@/features/sheets/sheet-store";
import { authClient } from "@/lib/auth-client";
import { reportSignedOut } from "@/lib/embedded";
import { refreshSession } from "@/lib/session";

/** How long sign-out waits for the browser to drop its push subscription before ending the session anyway. */
const PUSH_RESET_WAIT_MS = 2000;

/**
 * Ends the session and forgets this user's in-memory state, from the shell's user menu and the onboarding frame alike.
 * The caller navigates to /sign-in afterwards. True when the server ended the session; false when its call failed
 * (the session is still live).
 */
export async function signOut(qc: QueryClient): Promise<boolean> {
  // In-flight uploads stop and every file of this user is dropped from memory (U3 §13.5).
  resetUploads();
  resetSheets();
  // This browser forgets its push switch and drops its subscription, before the session goes.
  // Bounded: with no active service worker the browser never answers, and the session must still end.
  await resetPushWithin(PUSH_RESET_WAIT_MS);
  resetDrafts();
  resetAgentChanges();
  resetArchive();
  resetDeletes();
  // Every sign-in wait loop stops and this tab forgets which attempts it submitted (I3 §8.3, R3).
  resetSignIn();
  resetToasts();
  let ended = false;
  try {
    ended = !(await authClient.signOut()).error;
  } catch {
    // The call never reached the server: the session is still live.
  }
  // Embedded, the shell is told (spec §5.4) and the frame drops its token, only once the server ended the session:
  // after a failed call the session is live, and the shell must keep its token.
  if (ended) reportSignedOut();
  // Every cached answer was this user's view (their principals, agents, chats; a hidden Chief of Staff is visible to
  // its owner only; step 2's preview is keyed by credential and name, not by user): the next person in this tab must
  // see none of it. Only the session stays, refreshed below; sign-in and sign-up refetch their own state.
  qc.removeQueries({ predicate: (q) => q.queryKey[0] !== "session" });
  await refreshSession(qc);
  return ended;
}
