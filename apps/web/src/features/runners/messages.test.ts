import { expect, test } from "vitest";
import { terminateDeletes, whatsKept } from "./messages";

const docker = { label: "This machine (Docker)", capabilities: { home: "owned" as const } };
const host = { label: "This machine (Host)", capabilities: { home: "user" as const } };

test("a runner with an agent home: its deletion now, and the drive folder 3 days later", () => {
  expect(terminateDeletes(docker)).toBe(
    "Its home on This machine (Docker) is deleted now, with any code it hasn't pushed. Its drive folder is deleted 3 days later unless you pin it.",
  );
  expect(whatsKept(docker)).toBe(
    "The session history stays here for good. Its home on This machine (Docker) was deleted when it was terminated. Its drive folder (its files and settings) is deleted 3 days after that, unless you pin it.",
  );
});

test("This machine (Host) and an unknown runner have no home: only the drive folder line", () => {
  for (const runner of [host, null, undefined]) {
    expect(terminateDeletes(runner)).toBe(
      "Its drive folder is deleted 3 days later unless you pin it.",
    );
    expect(whatsKept(runner)).toBe(
      "The session history stays here for good. Its drive folder (its files and settings) is deleted 3 days after that, unless you pin it.",
    );
  }
});

test("a browser that is on adds its sign-ins to the home line, or stands alone without a home", () => {
  expect(terminateDeletes(docker, true)).toBe(
    "Its home on This machine (Docker) is deleted now, with any code it hasn't pushed and its browser's sign-ins. Its drive folder is deleted 3 days later unless you pin it.",
  );
  expect(terminateDeletes(host, true)).toBe(
    "Its browser is signed out of every site. Its drive folder is deleted 3 days later unless you pin it.",
  );
  expect(terminateDeletes(null, true)).toBe(
    "Its drive folder is deleted 3 days later unless you pin it.",
  );
});
