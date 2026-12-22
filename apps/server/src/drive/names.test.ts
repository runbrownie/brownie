import { describe, expect, test } from "vitest";
import { DRIVE_NAME_REFUSED, DriveError } from "./client.ts";
import { checkDriveName, DRIVE_REJECTED_NAMES } from "./names.ts";

describe("checkDriveName", () => {
  test.each([
    "/t/__pycache__/x",
    "/t/.tox",
    "/t/.mypy_cache/x",
    "/t/.pytest_cache",
    "/t/.cache/x",
    "/t/a/b.swp",
    "/t/a/b.swo",
    "/t/foo~",
    "/t/.#lock",
    "/t/4913",
    "/4913/x",
  ])("refuses %s with the drive's name message", (path) => {
    let err: unknown;
    try {
      checkDriveName(path);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(DriveError);
    expect(err).toMatchObject({ status: 400, code: "name_refused", message: DRIVE_NAME_REFUSED });
  });

  test.each(["/t/.gitignore", "/t/cache", "/t/4913x", "/t/a.swap", "/t/a/b.txt", "/"])(
    "allows %s",
    (path) => {
      expect(() => checkDriveName(path)).not.toThrow();
    },
  );

  test("lists the names the mount's default rejects", () => {
    expect(DRIVE_REJECTED_NAMES).toHaveLength(10);
  });
});
