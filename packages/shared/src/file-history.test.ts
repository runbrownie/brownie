import { expect, test } from "vitest";
import {
  type DeletedEntry,
  type DeletedFiles,
  fileVersionsSchema,
  joinDeleted,
  restoreDeletedSchema,
  restoreVersionSchema,
} from "./file-history.ts";

const version = {
  id: 3,
  at: "2026-12-28T10:00:00.000Z",
  by: { ref: "k3n7wq2d" },
  size: 4,
  restoredFrom: null,
};
const reads = (more: object) =>
  fileVersionsSchema.safeParse({ versions: [{ ...version, ...more }] }).success;

test.each([[{ ref: "k3n7wq2d" }], ["brownie"], ["unknown"]])("a version can be by %j", (by) => {
  expect(reads({ by })).toBe(true);
});

test.each([["somebody"], [{ handle: "or" }], [null]])("a version by %j is refused", (by) => {
  expect(reads({ by })).toBe(false);
});

test.each([
  [{ path: "", version: 3 }],
  [{ path: "a.md", version: 1.5 }],
  [{ path: "a.md", version: "2026-12-28T10:00:00Z" }],
])("a restore of %j is refused", (body) => {
  expect(restoreVersionSchema.safeParse(body).success).toBe(false);
});

test("a restore names a delete, for a file and for a folder", () => {
  const parsed = (body: object) => restoreDeletedSchema.safeParse(body);
  expect(parsed({ path: "a.md", kind: "file", id: 3 }).success).toBe(true);
  expect(parsed({ path: "a", kind: "folder", id: 3 }).success).toBe(true);
  for (const body of [
    { path: "a", kind: "folder" },
    { path: "a.md", kind: "file" },
    { path: "a.md", kind: "file", id: "3" },
    { path: "", kind: "file", id: 3 },
    { path: "a.md", id: 3 },
  ])
    expect(parsed(body).success, JSON.stringify(body)).toBe(false);
});

/** A row of the deleted files, from this minute of the day. */
const gone = (
  path: string,
  minute: number,
  o: { kind?: "folder"; files?: number; by?: DeletedEntry["by"] } = {},
): DeletedEntry => {
  const at = `2026-12-28T10:${minute}:00.000Z`;
  return { kind: "file", id: minute, path, files: 1, at, by: "brownie", ...o };
};
const answer = (entries: DeletedEntry[], minute: number, next?: string): DeletedFiles => ({
  entries,
  since: `2026-12-28T10:${minute}:00.000Z`,
  ...(next === undefined ? {} : { next }),
});

test("a folder in two answers is one row, with both counts and the newer id, time and name", () => {
  const or = { ref: "or" };
  const joined = joinDeleted(
    answer([gone("a.md", 50), gone("old", 40, { kind: "folder", files: 2, by: or })], 30, "30"),
    answer([gone("b.md", 25), gone("old", 20, { kind: "folder", files: 3 })], 10, "10"),
  );
  expect(joined).toEqual(
    answer(
      [gone("a.md", 50), gone("old", 40, { kind: "folder", files: 5, by: or }), gone("b.md", 25)],
      10,
      "10",
    ),
  );
});

test("joined answers have a file once, at its newest delete with that one's id, and end where the second does", () => {
  const joined = joinDeleted(
    answer([gone("a.md", 50)], 30, "30"),
    answer([gone("a.md", 20), gone("a.md", 15, { kind: "folder", files: 4 })], 10),
  );
  expect(joined).toEqual(
    answer([gone("a.md", 50), gone("a.md", 15, { kind: "folder", files: 4 })], 10),
  );
  expect("next" in joined).toBe(false);
});
