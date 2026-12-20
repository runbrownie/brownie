/**
 * Add SSH runner opens the new runner's page with focus on its Setup heading (design C1). The page is a route away, so
 * the sheet leaves a one-shot note here and the page's Setup takes it when it mounts. The note expires, and the sheet
 * drops it when the navigation fails, so a later page can't take focus that was meant for another.
 */
const EXPIRES_MS = 10_000;

let pending: { name: string; at: number } | undefined;

export const focusSetupOf = (name: string) => {
  pending = { name, at: Date.now() };
};

/** The navigation failed: nobody is coming for the note. */
export const forgetSetupFocus = () => {
  pending = undefined;
};

/** True once for the runner the sheet just added. */
export function takeSetupFocus(name: string): boolean {
  const note = pending;
  if (!note || note.name !== name) return false;
  pending = undefined;
  return Date.now() - note.at <= EXPIRES_MS;
}
