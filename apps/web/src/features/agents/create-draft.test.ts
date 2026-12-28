import { describe, expect, test } from "vitest";
import { dockerRunner, hostRunner } from "@/test/session-fixtures";
import {
  blankDraft,
  type CreateDraft,
  choicesOf,
  dropUnusableRunner,
  edit,
  effectiveHandle,
  moreSummary,
  type PickableProfile,
  pickProfile,
  setChoice,
  setHarness,
  setModel,
  submitLabel,
  toCreateBody,
} from "./agent-form-state";

const base: CreateDraft = { ...blankDraft(), managerRef: "u_alice" };
const ctx = { harness: "claude" as const, handle: "dev" };
const ALLOW = {};
const HOST = "this-machine-host";
const DOCKER = "this-machine-docker";
/** Only This machine (Docker) can be used: This machine (Host) is turned off. */
const DOCKER_ONLY = { usable: (r: string) => r === DOCKER };

const designer: PickableProfile = {
  name: "designer",
  harness: "claude",
  displayName: "Designer",
  description: "Designs things",
  kits: ["figma"],
  runner: DOCKER,
  image: "img:design",
  model: "opus",
  effort: "high",
};
const dev: PickableProfile = {
  name: "dev",
  harness: "codex",
  displayName: "Developer",
  description: "Writes code",
  kits: ["github", "lint"],
};

test("switching harness keeps typed fields and restores the other harness's choices on return", () => {
  let d: CreateDraft = { ...base, displayName: "Dev", image: "img:x", handle: "dev" };
  d = { ...d, harness: "claude" };
  d = setChoice(d, "claude", { model: "opus", effort: "high", credential: "c1" });
  const original = choicesOf(d, "claude");
  d = setHarness(d, "codex");
  expect(d.displayName).toBe("Dev");
  expect(d.image).toBe("img:x");
  expect(d.managerRef).toBe("u_alice");
  expect(d.switchedTo).toBe("codex");
  d = setHarness(d, "claude");
  expect(choicesOf(d, "claude")).toEqual(original);
  expect(d.switchedTo).toBe("claude");
});

test("switching harness keeps the runner and resets the risk box", () => {
  const d: CreateDraft = { ...base, runner: HOST, acknowledged: true };
  const next = setHarness(d, "codex");
  expect(next.runner).toBe(HOST);
  expect(next.acknowledged).toBe(false);
});

test("any edit clears the switch note", () => {
  const d = setHarness(base, "codex");
  expect(edit(d, "displayName", "Ada").switchedTo).toBeUndefined();
  expect(setChoice(d, "codex", { model: "gpt" }).switchedTo).toBeUndefined();
});

test("a model without the chosen effort resets effort and reports it", () => {
  const d = setChoice(base, "claude", { model: "opus", effort: "high" });
  const { draft, effortReset } = setModel(d, "claude", "haiku", ["low"]);
  expect(effortReset).toBe("high");
  expect(choicesOf(draft, "claude").model).toBe("haiku");
  expect(choicesOf(draft, "claude").effort).toBeUndefined();
  // A model that has the effort keeps it.
  const kept = setModel(d, "claude", "sonnet", ["low", "high"]);
  expect(kept.effortReset).toBeUndefined();
  expect(choicesOf(kept.draft, "claude").effort).toBe("high");
});

test("picking a profile fills display name, model, effort, runner, image, credential, kits and description, each marked from it", () => {
  const p = { ...designer, credential: "team" };
  const d = pickProfile(base, p, {
    ...ALLOW,
    credentials: [{ name: "team", harness: "claude" }],
  });
  expect(d.displayName).toBe("Designer");
  expect(d.description).toBe("Designs things");
  expect(d.runner).toBe(DOCKER);
  expect(d.image).toBe("img:design");
  expect(d.kits).toEqual(["figma"]);
  expect(choicesOf(d, "claude")).toEqual({ model: "opus", effort: "high", credential: "team" });
  expect(d.filledBy).toMatchObject({
    displayName: "designer",
    description: "designer",
    runner: "designer",
    image: "designer",
    model: "designer",
    effort: "designer",
    credential: "designer",
    kits: ["figma"],
  });
  expect(d.profile).toBe("designer");
});

test("switching profiles replaces only what the first filled; a field edited in between stays", () => {
  let d = pickProfile(base, designer, ALLOW);
  d = edit(d, "description", "My own words");
  d = pickProfile(d, dev, ALLOW);
  expect(d.description).toBe("My own words");
  expect(d.displayName).toBe("Developer");
  expect(d.kits).toEqual(["github", "lint"]);
  // The first profile's model and effort were taken back from claude; the second's went to codex.
  expect(choicesOf(d, "claude")).toEqual({});
  expect(d.image).toBe("");
  expect(d.runner).toBeUndefined();
  expect(d.profile).toBe("dev");
});

test("clearing the profile takes back what it filled; a kit the user added stays", () => {
  let d = pickProfile(base, dev, ALLOW);
  d = { ...d, kits: [...d.kits, "mine"] };
  d = pickProfile(d, undefined, ALLOW);
  expect(d.kits).toEqual(["mine"]);
  expect(d.description).toBe("");
  expect(d.displayName).toBe("");
  expect(d.profile).toBeUndefined();
  expect(pickProfile(pickProfile(base, dev, ALLOW), undefined, ALLOW).kits).toEqual([]);
});

test("a kit the user had before the pick is theirs and survives the clear", () => {
  const d = pickProfile({ ...base, kits: ["github"] }, dev, ALLOW);
  expect(d.kits).toEqual(["github", "lint"]);
  expect(pickProfile(d, undefined, ALLOW).kits).toEqual(["github"]);
});

test("the profile's runner fills an unset runner; a chosen one stays; one that can't be used is ignored", () => {
  const onHost: PickableProfile = { ...dev, runner: HOST };
  expect(pickProfile(base, onHost, DOCKER_ONLY).runner).toBeUndefined();
  expect(pickProfile(base, onHost, ALLOW).runner).toBe(HOST);
  const chosen = edit(base, "runner", DOCKER);
  expect(pickProfile(chosen, onHost, ALLOW).runner).toBe(DOCKER);
  const filled = pickProfile(base, onHost, ALLOW);
  expect(pickProfile(filled, undefined, ALLOW).runner).toBeUndefined();
});

test("a profile credential that doesn't exist is not filled", () => {
  const p: PickableProfile = { ...dev, credential: "team-key" };
  const d = pickProfile(base, p, { credentials: [] });
  expect(choicesOf(d, "codex").credential).toBeUndefined();
  expect(d.filledBy.credential).toBeUndefined();
});

test("a profile credential is preselected only when it belongs to the picked harness (Review Focus 5)", () => {
  const p: PickableProfile = { ...dev, credential: "team-key" };
  const mine = [{ name: "team-key", harness: "codex" }];
  const other = [{ name: "team-key", harness: "claude" }];
  expect(choicesOf(pickProfile(base, p, { ...ALLOW, credentials: mine }), "codex").credential).toBe(
    "team-key",
  );
  expect(
    choicesOf(pickProfile(base, p, { ...ALLOW, credentials: other }), "codex").credential,
  ).toBeUndefined();
  // Clearing the profile takes back what it filled.
  const picked = pickProfile(base, p, { ...ALLOW, credentials: mine });
  expect(choicesOf(pickProfile(picked, undefined, ALLOW), "codex").credential).toBeUndefined();
});

test.each([
  [["Backend dev", new Set<string>()], { handle: "backend-dev" }],
  [["Backend dev", new Set(["backend-dev"])], { handle: "backend-dev-2", base: "backend-dev" }],
  [["Me", new Set(["me", "humans", "scheduler"])], { handle: "me-2", base: "me" }],
])("effectiveHandle derives from the display name: %j", (args, want) => {
  const [name, taken] = args as [string, Set<string>];
  expect(effectiveHandle({ ...base, displayName: name }, taken)).toEqual(want);
});

test("effectiveHandle returns the manual handle once touched", () => {
  const d = edit({ ...base, displayName: "Backend dev" }, "handle", "x");
  expect(effectiveHandle(d, new Set())).toEqual({ handle: "x" });
});

test("submitLabel names the handle up to 24 characters", () => {
  expect(submitLabel("a".repeat(24))).toBe(`Create @${"a".repeat(24)}`);
  expect(submitLabel("a".repeat(25))).toBe("Create agent");
  expect(submitLabel("")).toBe("Create agent");
});

describe("toCreateBody", () => {
  test("a blank agent sends its harness, handle, manager and display name", () => {
    expect(toCreateBody({ ...base, displayName: "Dev" }, ctx)).toEqual({
      harness: "claude",
      handle: "dev",
      reportsTo: "u_alice",
      displayName: "Dev",
    });
  });

  test("with a profile, a value reset to empty is sent as null; an unchanged one is not sent", () => {
    const d = pickProfile({ ...base, displayName: "Dev" }, designer, ALLOW);
    const same = toCreateBody(d, { harness: "claude", handle: "dev" });
    expect(same).not.toHaveProperty("model");
    expect(same).not.toHaveProperty("effort");
    expect(same).not.toHaveProperty("image");
    expect(same).not.toHaveProperty("description");
    expect(same).not.toHaveProperty("harness");
    expect(same.profile).toBe("designer");

    const cleared = toCreateBody(
      {
        ...d,
        choices: { claude: {} },
        image: "",
        description: "",
      },
      { harness: "claude", handle: "dev" },
    );
    expect(cleared.model).toBeNull();
    expect(cleared.effort).toBeNull();
    expect(cleared.image).toBeNull();
    expect(cleared.description).toBe("");
  });

  test("image is not sent for a runner that takes none", () => {
    const d = { ...base, displayName: "Dev", runner: HOST, image: "img:x" };
    expect(toCreateBody(d, { ...ctx, runner: hostRunner })).not.toHaveProperty("image");
    expect(toCreateBody({ ...d, runner: DOCKER }, { ...ctx, runner: dockerRunner }).image).toBe(
      "img:x",
    );
  });

  test("a profile's image is cleared with null on a runner that takes none", () => {
    const d = pickProfile({ ...base, displayName: "Dev" }, designer, ALLOW);
    expect(
      toCreateBody(edit(d, "runner", HOST), {
        harness: "claude",
        handle: "dev",
        runner: hostRunner,
      }).image,
    ).toBeNull();
  });

  test("the runner is sent when chosen, never when it is the profile's or the untouched default", () => {
    const c = { harness: "claude" as const, handle: "dev", defaultRunner: DOCKER };
    const blank = { ...base, displayName: "Dev" };
    expect(toCreateBody(blank, { ...c, runner: dockerRunner })).not.toHaveProperty("runner");
    expect(toCreateBody(edit(blank, "runner", HOST), { ...c, runner: hostRunner }).runner).toBe(
      HOST,
    );
    // The default can't be used, so the form shows another: that one is sent.
    expect(toCreateBody(blank, { ...c, runner: hostRunner }).runner).toBe(HOST);
    const fromProfile = pickProfile(blank, { ...designer, runner: HOST }, ALLOW);
    expect(toCreateBody(fromProfile, { ...c, runner: hostRunner })).not.toHaveProperty("runner");
  });

  test("a profile's runner filled before the runner list loaded, found unusable once it is in, sends the form's own runner", () => {
    const c = { harness: "claude" as const, handle: "dev", defaultRunner: DOCKER };
    const filled = pickProfile(
      { ...base, displayName: "Dev" },
      { ...designer, runner: HOST },
      ALLOW,
    );
    expect(filled.runner).toBe(HOST);
    const loaded = dropUnusableRunner(filled, DOCKER_ONLY.usable);
    expect(loaded.runner).toBeUndefined();
    expect(toCreateBody(loaded, { ...c, runner: dockerRunner }).runner).toBe(DOCKER);
    // A runner that is usable is left alone.
    expect(dropUnusableRunner(filled, () => true)).toBe(filled);
  });

  test("the risk acknowledgement is sent only for a runner that isn't sandboxed", () => {
    const d = { ...base, displayName: "Dev", acknowledged: true };
    const c = { harness: "codex" as const, handle: "dev", localRisk: "codex-local" };
    expect(toCreateBody(d, { ...c, runner: hostRunner }).acknowledgedRisk).toBe("codex-local");
    expect(toCreateBody(d, { ...c, runner: dockerRunner })).not.toHaveProperty("acknowledgedRisk");
  });

  test("a credential a profile filled is still sent, the server never reads the profile's", () => {
    const p = { ...designer, credential: "team" };
    const d = pickProfile({ ...base, displayName: "Dev" }, p, {
      ...ALLOW,
      credentials: [{ name: "team", harness: "claude" }],
    });
    expect(d.filledBy.credential).toBeDefined();
    expect(toCreateBody(d, { harness: "claude", handle: "dev" }).credential).toBe("team");
  });

  test("without a profile, the harness's own model, effort and credential are sent", () => {
    const d = setChoice({ ...base, displayName: "Dev" }, "codex", {
      model: "gpt-6-luna",
      effort: "low",
      credential: "alt",
    });
    expect(toCreateBody(d, { harness: "codex", handle: "dev" })).toMatchObject({
      model: "gpt-6-luna",
      effort: "low",
      credential: "alt",
    });
    expect(toCreateBody(d, ctx)).not.toHaveProperty("model");
  });

  test("a profile's runner that can't be used is replaced by the form's, so the server can't use it", () => {
    const onHost: PickableProfile = { ...dev, runner: HOST };
    const c = {
      harness: "codex" as const,
      handle: "dev",
      defaultRunner: DOCKER,
      runner: dockerRunner,
    };
    const d = pickProfile({ ...base, displayName: "Dev" }, onHost, DOCKER_ONLY);
    expect(toCreateBody(d, c).runner).toBe(DOCKER);
    expect(toCreateBody(pickProfile(base, onHost, ALLOW), c).runner).toBeUndefined();
  });

  test("kits are sent exactly when they differ from the profile's, including none", () => {
    const d = pickProfile({ ...base, displayName: "Dev" }, dev, ALLOW);
    const c = { harness: "codex" as const, handle: "dev" };
    expect(toCreateBody(d, c)).not.toHaveProperty("kits");
    expect(toCreateBody({ ...d, kits: [] }, c).kits).toEqual([]);
    expect(toCreateBody({ ...d, kits: ["github"] }, c).kits).toEqual(["github"]);
    expect(toCreateBody({ ...base, displayName: "Dev", kits: ["x"] }, ctx).kits).toEqual(["x"]);
  });

  test("an edit to a profile's description is sent", () => {
    const d = pickProfile({ ...base, displayName: "Dev" }, dev, ALLOW);
    expect(
      toCreateBody(edit(d, "description", "Reviews code"), { harness: "codex", handle: "dev" })
        .description,
    ).toBe("Reviews code");
  });
});

test("moreSummary: description, kits and spawning; kits at most three then + N more", () => {
  expect(moreSummary(base)).toBe("No description · default kit · spawning off");
  expect(moreSummary({ ...base, description: "x" })).toMatch(/^Description · /);
  expect(moreSummary({ ...base, kits: ["a", "b", "c", "d", "e"] })).toContain(
    "default kit + a, b, c + 2 more",
  );
  expect(moreSummary({ ...base, maySpawn: ["x"] })).toContain("may spawn 1 profile");
  expect(moreSummary({ ...base, maySpawn: ["x", "y"] })).toContain("may spawn 2 profiles");
  expect(moreSummary(base)).not.toMatch(/Docker|org/);
});

test("the body carries the picked projects, and nothing when there are none", () => {
  const body = (projects: string[]) =>
    toCreateBody(
      { ...base, displayName: "Dev", projects },
      { ...ctx, runner: dockerRunner, defaultRunner: DOCKER },
    );
  expect(body([])).not.toHaveProperty("projects");
  expect(body(["a", "b"]).projects).toEqual(["a", "b"]);
});

test("picking and clearing a profile keeps the picked projects", () => {
  const picked = pickProfile({ ...base, projects: ["a"] }, designer, ALLOW);
  expect(picked.projects).toEqual(["a"]);
  expect(pickProfile(picked, undefined, {}).projects).toEqual(["a"]);
});
