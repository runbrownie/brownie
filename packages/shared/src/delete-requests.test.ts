import { expect, test } from "vitest";
import { requestProjectDeletionArgsSchema } from "./delete-requests.ts";

const parse = (args: object) => requestProjectDeletionArgsSchema.safeParse(args);

test("the project's name is trimmed, and the reason becomes one line", () => {
  expect(parse({ project: " Brownie ", reason: "  We   are\n\ndone. " }).data).toEqual({
    project: "Brownie",
    reason: "We are done.",
  });
});

test.each([
  ["no project", { reason: "Done." }],
  ["an empty project", { project: " ", reason: "Done." }],
  ["no reason", { project: "Brownie" }],
  ["a reason of white space", { project: "Brownie", reason: " \n " }],
  ["a reason over 500 characters", { project: "Brownie", reason: "x".repeat(501) }],
  ["another argument", { project: "Brownie", reason: "Done.", force: true }],
])("%s is refused", (_, args) => {
  expect(parse(args).success).toBe(false);
});
