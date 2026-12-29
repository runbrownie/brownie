import { describe, expect, test } from "vitest";
import {
  createdProjectSchema,
  createProjectSchema,
  needsRepair,
  PROJECT_DESCRIPTION_MAX,
  projectFolderPreviewSchema,
  projectSchema,
  projectsSchema,
  shortList,
  updateProjectSchema,
} from "./projects.ts";
import { serverMessageSchema } from "./ws.ts";

const project = {
  id: "p1",
  name: "Brownie",
  folder: "brownie",
  description: "",
  agents: [{ ref: "a1", sessions: 1, spawned: 0, host: false }],
  hostAccess: false,
  blocked: false,
  createdBy: null,
  createdAt: "2026-12-27T00:00:00.000Z",
  archived: null,
  deletion: null,
};

describe("project shapes", () => {
  test("the list, with Everyone, and a created project parse whole", () => {
    const at = "2026-12-28T00:00:00.000Z";
    const archived = [
      { ...project, archived: { at, by: "u1" } },
      { ...project, archived: { at, by: null }, deletion: { state: "stopped" } },
      {
        ...project,
        archived: { at, by: "u1" },
        deletion: { state: "running", startedAt: at, by: null },
      },
    ];
    const list = { projects: [project], archived, everyone: { blocked: true } };
    expect(projectsSchema.parse(list)).toEqual(list);
    const created = { project: { ...project, createdBy: "u1" }, notAdded: ["a2"] };
    expect(createdProjectSchema.parse(created)).toEqual(created);
  });

  test("a running delete without its start is refused", () => {
    const deletion = { state: "running", by: null };
    expect(projectSchema.safeParse({ ...project, deletion }).success).toBe(false);
  });

  test("a new project needs a name and takes at most 100 agents", () => {
    expect(createProjectSchema.parse({ name: "Brownie" })).toEqual({ name: "Brownie" });
    expect(createProjectSchema.safeParse({}).success).toBe(false);
    const agents = Array.from({ length: 100 }, (_, i) => `a${i}`);
    expect(createProjectSchema.safeParse({ name: "B", agents }).success).toBe(true);
    expect(createProjectSchema.safeParse({ name: "B", agents: [...agents, "x"] }).success).toBe(
      false,
    );
  });

  test("an empty update is refused", () => {
    expect(updateProjectSchema.safeParse({}).success).toBe(false);
    expect(updateProjectSchema.parse({ name: "Brownie" })).toEqual({ name: "Brownie" });
    expect(updateProjectSchema.parse({ description: "" })).toEqual({ description: "" });
  });

  test("the name and description rules are the service's, not the schemas'", () => {
    const description = "d".repeat(PROJECT_DESCRIPTION_MAX + 1);
    expect(PROJECT_DESCRIPTION_MAX).toBe(300);
    expect(createProjectSchema.parse({ name: "", description })).toEqual({ name: "", description });
    expect(updateProjectSchema.parse({ description })).toEqual({ description });
  });

  test("a folder preview is the folder", () => {
    expect(projectFolderPreviewSchema.parse({ folder: "brownie" })).toEqual({ folder: "brownie" });
    expect(projectFolderPreviewSchema.safeParse({}).success).toBe(false);
  });

  test("the projects_changed event carries ids", () => {
    const frame = { type: "projects_changed", ids: ["p1", "everyone"] };
    expect(serverMessageSchema.parse(frame)).toEqual(frame);
    expect(serverMessageSchema.safeParse({ type: "projects_changed" }).success).toBe(false);
  });
});

test.each(["brownie", "everyone"])("needsRepair names the folder shared/%s", (folder) => {
  expect(needsRepair(folder)).toBe(
    `The folder shared/${folder} needs repair on the drive. The server log says what's wrong.`,
  );
});

test.each([
  [["@a"], "@a"],
  [["@a", "@b"], "@a and @b"],
  [["@a", "@b", "@c"], "@a, @b and 1 more"],
  [["@a", "@b", "@c", "@d", "@e"], "@a, @b and 3 more"],
])("shortList of %j", (names, text) => {
  expect(shortList(names)).toBe(text);
});
