import { agentYamlSchema } from "@brownie/shared";
import { expect, test } from "vitest";
import { type ChildConfig, droppedNote, inheritFrom, type SpawnerState } from "./inherit.ts";

/** The child as agent.yaml gives it (the profile copy at a spawn, the child's own config at its start). */
const child = (o: Record<string, unknown> = {}): ChildConfig =>
  agentYamlSchema.parse({ harness: "claude", runner: "this-machine-docker", ...o });
const spawner = (o: Partial<SpawnerState> = {}): SpawnerState => ({
  grants: [
    { id: "p1", name: "app", hostPath: "/r/app" },
    { id: "p2", name: "web", hostPath: "/r/web" },
  ],
  ...o,
});

test("every project the spawner holds; no credential (it follows the spawner live) and no secrets (the child's own config grants them)", () => {
  const r = inheritFrom(
    spawner(),
    child({ projects: ["app", "docs"], secrets: { GH_TOKEN: "gh-work", NPM_TOKEN: "npm" } }),
  );
  expect(r).toEqual({
    grants: [
      { id: "p1", name: "app", hostPath: "/r/app" },
      { id: "p2", name: "web", hostPath: "/r/web" },
    ],
    dropped: { projects: ["docs"] },
  });
});

test("a child that lists no projects still gets every project its spawner holds", () => {
  const r = inheritFrom(spawner(), child({ projects: [] }));
  expect(r.grants.map((g) => g.name)).toEqual(["app", "web"]);
  expect(r.dropped.projects).toEqual([]);
});

test("nothing about the child's runner or permission mode refuses it: it runs on its spawner's runner", () => {
  for (const c of [
    child({ runner: "this-machine-host" }),
    child({ permission_mode: "bypass" }),
    child({ runner: "no-such-runner" }),
  ])
    expect(inheritFrom(spawner(), c).grants.map((g) => g.name)).toEqual(["app", "web"]);
});

test("droppedNote only when something was dropped", () => {
  expect(droppedNote({ projects: [] })).toBeUndefined();
  expect(droppedNote({ projects: ["app", "web"] })).toBe(
    "Not passed on, because you don't hold them: projects app, web.",
  );
});
