import { expect, test } from "vitest";
import type { IdentityKey } from "./identity";
import { outcomeLine } from "./outcome";

const line = (
  over: Partial<{
    running: boolean;
    changedIdentity: IdentityKey[];
    filesChanged: boolean;
    runningReports: number;
    dockerChanged: boolean;
    projectsChanged: boolean;
    tense: "before" | "after";
  }>,
) =>
  outcomeLine({
    handle: "dev",
    running: true,
    changedIdentity: [],
    filesChanged: false,
    runningReports: 0,
    ...over,
  });

test("colour only saves without a restart, even with running reports", () => {
  expect(line({ changedIdentity: ["color"], runningReports: 2 })).toBe("Saves without a restart.");
});

test("a display name with 2 running reports restarts them too", () => {
  expect(line({ changedIdentity: ["displayName"], runningReports: 2 })).toBe(
    "Restarts @dev and 2 running reports when idle.",
  );
});

test("1 running report is singular", () => {
  expect(line({ changedIdentity: ["reportsTo"], runningReports: 1 })).toBe(
    "Restarts @dev and 1 running report when idle.",
  );
});

test("a handle-only change restarts the agent (and its reports)", () => {
  expect(line({ changedIdentity: ["handle"] })).toBe("Restarts @dev when idle.");
  expect(line({ changedIdentity: ["handle"], runningReports: 3 })).toBe(
    "Restarts @dev and 3 running reports when idle.",
  );
});

test("a file-only change restarts the agent, never its reports", () => {
  expect(line({ filesChanged: true, runningReports: 2 })).toBe("Restarts @dev when idle.");
});

test("colour plus a file restarts", () => {
  expect(line({ changedIdentity: ["color"], filesChanged: true })).toBe("Restarts @dev when idle.");
});

test("not running: anything but colour alone applies at next start", () => {
  expect(line({ running: false, changedIdentity: ["displayName"], runningReports: 2 })).toBe(
    "Applies at next start.",
  );
  expect(line({ running: false, filesChanged: true })).toBe("Applies at next start.");
  expect(line({ running: false, changedIdentity: ["color"], filesChanged: true })).toBe(
    "Applies at next start.",
  );
});

test("colour alone wins over not running: a hibernated agent's colour draft saves without a restart", () => {
  expect(line({ running: false, changedIdentity: ["color"] })).toBe("Saves without a restart.");
});

test.each([
  [{ filesChanged: true }, "Restarting @dev when idle."],
  [
    { changedIdentity: ["displayName"] as IdentityKey[], runningReports: 2 },
    "Restarting @dev and 2 running reports when idle.",
  ],
  [{ running: false, filesChanged: true }, "Applies at next start."],
  [{ changedIdentity: ["color"] as IdentityKey[] }, undefined],
])("once saved, the line says what the save is doing (%o)", (over, expected) => {
  expect(line({ ...over, tense: "after" })).toBe(expected);
});

test("Docker inside turned on or off recreates the agent's container, and its Docker data is kept", () => {
  expect(line({ filesChanged: true, dockerChanged: true })).toBe(
    "Recreates @dev's container when idle. Its Docker data is kept.",
  );
});

test("Docker inside with a display name seen by running reports restarts the reports, not a recreate", () => {
  expect(
    line({
      changedIdentity: ["displayName"],
      filesChanged: true,
      dockerChanged: true,
      runningReports: 2,
    }),
  ).toBe("Restarts @dev and 2 running reports when idle.");
});

test("Docker inside on a stopped agent applies at its next start", () => {
  expect(line({ running: false, filesChanged: true, dockerChanged: true })).toBe(
    "Applies at next start.",
  );
});

test("after the save, the Docker inside line says the container is being recreated", () => {
  expect(line({ filesChanged: true, dockerChanged: true, tense: "after" })).toBe(
    "Recreating @dev's container when idle. Its Docker data is kept.",
  );
});

const NOTE = "@dev gets a note about its projects.";
const COLOUR: IdentityKey[] = ["color"];
const HANDLE: IdentityKey[] = ["handle"];
test.each([
  ["alone, running", {}, NOTE, NOTE],
  ["alone, sleeping", { running: false }, NOTE, NOTE],
  [
    "with a file",
    { filesChanged: true },
    `Restarts @dev when idle. ${NOTE}`,
    `Restarting @dev when idle. ${NOTE}`,
  ],
  [
    "with a file, sleeping",
    { filesChanged: true, running: false },
    `Applies at next start. ${NOTE}`,
    `Applies at next start. ${NOTE}`,
  ],
  ["with a colour alone", { changedIdentity: COLOUR }, `Saves without a restart. ${NOTE}`, NOTE],
  [
    "with a rename",
    { changedIdentity: HANDLE },
    `Restarts @dev when idle. ${NOTE}`,
    `Restarting @dev when idle. ${NOTE}`,
  ],
])("changed projects say the agent gets a note: %s", (_case, over, before, after) => {
  expect(line({ ...over, projectsChanged: true })).toBe(before);
  expect(line({ ...over, projectsChanged: true, tense: "after" })).toBe(after);
});
