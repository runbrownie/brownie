/**
 * Add SSH runner opens the new runner's page with focus on its Setup heading (design C1). The page is a route away, so
 * the sheet leaves a one-shot note here and the page's Setup takes it when it mounts.
 */
let pending: string | undefined;

export const focusSetupOf = (name: string) => {
  pending = name;
};

/** True once for the runner the sheet just added. */
export function takeSetupFocus(name: string): boolean {
  if (pending !== name) return false;
  pending = undefined;
  return true;
}
