import { expect, test } from "vitest";
import type { InboxItem } from "./api";
import { formLine } from "./form-row";

type Form = NonNullable<InboxItem["form"]>;
const form = (o: Partial<Form>): Form => ({
  id: "fr1",
  kind: "access",
  capability: "browser",
  state: "open",
  title: null,
  fieldCount: 0,
  secretFieldCount: 0,
  resolvedAt: null,
  outcome: null,
  reason: null,
  projectName: null,
  ...o,
});
const now = new Date(2026, 11, 8, 12, 30);
const at = new Date(2026, 11, 8, 11, 53).toISOString();

test.each([
  ["open", form({}), "Asked for the Browser"],
  ["open, Docker inside", form({ capability: "docker" }), "Asked for Docker inside"],
  [
    "approved",
    form({ state: "answered", outcome: "approved", resolvedAt: at }),
    "Approved · Browser · 11:53",
  ],
  [
    "already on",
    form({ state: "answered", outcome: "already_on", resolvedAt: at }),
    "Already on · Browser · 11:53",
  ],
  ["declined", form({ state: "declined", resolvedAt: at }), "Declined · Browser · 11:53"],
  ["expired", form({ state: "expired", resolvedAt: at }), "Expired · Browser · 11:53"],
  [
    "withdrawn, Docker inside",
    form({ state: "withdrawn", capability: "docker", resolvedAt: at }),
    "Withdrawn · Docker inside · 11:53",
  ],
  [
    "approved on another day",
    form({
      state: "answered",
      outcome: "approved",
      resolvedAt: new Date(2026, 11, 7, 13, 17).toISOString(),
    }),
    "Approved · Browser · 7 Dec, 13:17",
  ],
  [
    "expired on another day",
    form({ state: "expired", resolvedAt: new Date(2026, 11, 7, 13, 17).toISOString() }),
    "Expired · Browser · 7 Dec, 13:17",
  ],
])("an access request row, %s", (_, f, line) => {
  expect(formLine(f, now)).toBe(line);
});

const deletion = (o: Partial<Form> = {}) =>
  form({ kind: "delete_project", capability: null, projectName: "Brownie", resolvedAt: at, ...o });

test.each([
  ["open", deletion({ resolvedAt: null }), "Asked to delete a project"],
  ["approved", deletion({ state: "answered" }), "Approved · Delete Brownie · 11:53"],
  ["declined", deletion({ state: "declined" }), "Declined · Delete Brownie · 11:53"],
  ["expired", deletion({ state: "expired" }), "Expired · Delete Brownie · 11:53"],
  ["withdrawn", deletion({ state: "withdrawn" }), "Withdrawn · Delete Brownie · 11:53"],
])("the row of a request to delete a project, %s", (_, f, line) => {
  expect(formLine(f, now)).toBe(line);
});
