import type { IdentityKey } from "./identity";
import {
  CONFIG_PAGE_MSG,
  projectsNote,
  recreatesWhenIdle,
  recreatingWhenIdle,
  restartingWhenIdle,
  restartingWithReports,
  restartsWhenIdle,
  restartsWithReports,
} from "./messages";
import { joinNotices } from "./page-outcome";

/** The identity fields the agent's direct reports see in their own context (their manager's name and handle). */
const SEEN_BY_REPORTS: readonly IdentityKey[] = [
  "displayName",
  "description",
  "reportsTo",
  "handle",
];

/**
 * The save bar's consequence for a Configure draft (spec §13.3a, DA2): before the save, what saving will do ("Restarts
 * @dev when idle."); once saved, what it is doing ("Restarting @dev when idle.", nothing for colour alone). Colour alone never
 * restarts, and wins over not running (anything else on an agent that isn't running applies at its next start); the running reports count only when a field they see changed, and only when there
 * are any. `handle` is the saved handle: the rename takes effect at the save. Changed projects add that the agent gets a
 * note, and alone they say only that.
 */
export function outcomeLine({ projectsChanged, ...i }: Saves & { projectsChanged?: boolean }) {
  const alone = projectsChanged && !i.filesChanged && i.changedIdentity.length === 0;
  return joinNotices(
    alone ? undefined : restartLine(i),
    projectsChanged ? projectsNote(i.handle) : undefined,
  );
}

type Saves = {
  handle: string;
  running: boolean;
  changedIdentity: readonly IdentityKey[];
  filesChanged: boolean;
  runningReports: number;
  /** The save turns Docker inside on or off (`docker.enabled`): the container is recreated (spec §8.1). */
  dockerChanged?: boolean;
  /** "after": the line under Saved. Then `handle` is the handle the save left. */
  tense?: "before" | "after";
};

function restartLine(i: Saves): string | undefined {
  const after = i.tense === "after";
  const colourOnly =
    !i.filesChanged &&
    i.changedIdentity.length > 0 &&
    i.changedIdentity.every((k) => k === "color");
  if (colourOnly) return after ? undefined : CONFIG_PAGE_MSG.savesWithoutRestart;
  if (!i.running) return CONFIG_PAGE_MSG.appliesAtNextStart;
  const reportsSee = i.changedIdentity.some((k) => SEEN_BY_REPORTS.includes(k));
  if (reportsSee && i.runningReports > 0)
    return (after ? restartingWithReports : restartsWithReports)(i.handle, i.runningReports);
  if (i.dockerChanged) return (after ? recreatingWhenIdle : recreatesWhenIdle)(i.handle);
  return (after ? restartingWhenIdle : restartsWhenIdle)(i.handle);
}
