import { afterEach, expect, test, vi } from "vitest";
import { projectHistory } from "@/features/files/history-api";
import { json, mockApi } from "@/test/mock-api";

afterEach(() => vi.unstubAllGlobals());

const API = "/api/projects/p1";
const row = {
  kind: "file" as const,
  path: "a b/#1.txt",
  files: 1,
  id: 7,
  at: "2026-12-20T10:00:00.000Z",
  by: "brownie" as const,
};

test("restoring a deleted row sends its path, kind and id", async () => {
  const api = mockApi({
    [`POST ${API}/deleted/restore`]: () =>
      json({ path: row.path, renamed: false, files: 1, failed: 0 }),
  });
  await projectHistory(API, false).restoreDeleted(row);
  expect(api.calls[0]?.body).toEqual({ kind: "file", path: "a b/#1.txt", id: 7 });
});

test("the deleted files are read further back from where the answer before ended", async () => {
  const answer = () => json({ entries: [], since: "2026-12-20T10:00:00.000Z" });
  const api = mockApi({
    [`GET ${API}/deleted`]: answer,
    [`GET ${API}/deleted?before=41`]: answer,
  });
  const history = projectHistory(API, false);
  await history.deleted();
  await history.deleted("41");
  expect(api.calls.map((c) => c.url)).toEqual([`${API}/deleted`, `${API}/deleted?before=41`]);
});

test("a version's address keeps every character of the file's name", () => {
  expect(projectHistory(API, false).rawVersionPath("a b/#1?.txt", 3, true)).toBe(
    `${API}/versions/a%20b/%231%3F.txt?version=3&as=raw&download=1`,
  );
});
