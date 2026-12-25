import { expect, test } from "vitest";
import { spawnAgentToolSchema } from "./agents.ts";
import {
  createProfileBodySchema,
  imageRefSchema,
  type ProfileConfig,
  parseProfileYaml,
  profileConfigSchema,
} from "./profiles.ts";

const messages = (name: string, y: unknown) => {
  const r = parseProfileYaml(name, y);
  return r.success ? [] : r.error.issues.map((i) => i.message);
};

test("defaults: display name is the folder name, runner unset", () => {
  const r = parseProfileYaml("designer", {
    harness: "claude",
    description: "Reviews UI.",
  });
  expect(r.data).toEqual({
    displayName: "designer",
    description: "Reviews UI.",
    harness: "claude",
    permissionMode: "auto",
    skills: [],
    kits: [],
    secrets: {},
    env: {},
  });
  expect(profileConfigSchema.parse(r.data)).toEqual(r.data);
  expect(
    parseProfileYaml("d1", {
      harness: "claude",
      description: "d",
      display_name: " Dee ",
      runner: "this-machine-host",
    }).data,
  ).toMatchObject({ displayName: "Dee", runner: "this-machine-host" });
});

test("description: required, one line, 200 characters at most", () => {
  expect(messages("x1", { harness: "claude", description: "" })).toEqual([
    "Add a one-line description.",
  ]);
  expect(messages("x1", { harness: "claude" })).toEqual(["Add a one-line description."]);
  expect(messages("x1", { harness: "claude", description: "a\nb" })).toEqual(["One line only."]);
  expect(messages("x1", { harness: "claude", description: "a".repeat(201) })).toEqual([
    "200 characters at most.",
  ]);
  expect(parseProfileYaml("x1", { harness: "claude", description: "a".repeat(200) }).success).toBe(
    true,
  );
});

test.each(["name", "local_skills", "can_spawn", "projects", "may_spawn", "chief_of_staff"])(
  "%s is an unknown field, and its key stays out of the message",
  (key) => {
    const r = parseProfileYaml("x1", {
      harness: "claude",
      description: "d",
      [key]: "v",
    });
    expect(r.success).toBe(false);
    const issues = r.error?.issues ?? [];
    expect(issues.map((i) => i.message)).toEqual(["Unknown field."]);
    expect(issues[0]?.path).toEqual([key]);
  },
);

test("strict: bad values are errors", () => {
  const bad = [{ effort: "Huge!" }, { skills: [".."] }, { secrets: ["PATH"] }, { modle: "opus" }];
  for (const b of bad)
    expect(parseProfileYaml("x1", { harness: "claude", description: "d", ...b }).success).toBe(
      false,
    );
});

test("createProfileBodySchema: refuses the reserved name and both sources", () => {
  const ok = { name: "designer", description: "Reviews UI.", harness: "claude" };
  expect(createProfileBodySchema.safeParse(ok).success).toBe(true);
  expect(createProfileBodySchema.safeParse({ ...ok, name: "new" }).success).toBe(false);
  expect(
    createProfileBodySchema.safeParse({ ...ok, from: "dev", fromAgent: "abcd1234" }).success,
  ).toBe(false);
  expect(createProfileBodySchema.safeParse({ ...ok, from: "dev" }).success).toBe(true);
  expect(createProfileBodySchema.safeParse({ ...ok, fromAgent: "abcd1234" }).success).toBe(true);
  expect(createProfileBodySchema.safeParse({ ...ok, description: "" }).success).toBe(false);
});

test("createProfileBodySchema: a blank profile names its harness; a copy takes its source's", () => {
  const ok = { name: "designer", description: "Reviews UI." };
  expect(createProfileBodySchema.safeParse(ok).success).toBe(false);
  expect(createProfileBodySchema.safeParse({ ...ok, from: "dev" }).success).toBe(true);
});

test("spawnAgentToolSchema takes a profile that exists", () => {
  const s = spawnAgentToolSchema(["designer"]);
  expect(s.safeParse({ profile: "designer", description: "d", prompt: "p" }).success).toBe(true);
  expect(s.safeParse({ profile: "ghost", description: "d", prompt: "p" }).success).toBe(false);
});

test("model can't start with a dash, so it can't be read as a CLI flag", () => {
  const msg = "Can't start with a dash.";
  const yaml = (model: string) =>
    parseProfileYaml("x1", { harness: "claude", description: "d", model });
  const bad = yaml("--dangerously-skip-permissions");
  expect(bad.success).toBe(false);
  expect(bad.error?.issues[0]?.message).toBe(msg);
  expect(yaml("-x").success).toBe(false);
  expect(yaml("haiku").success).toBe(true);
  expect(yaml("claude-sonnet-4-5").success).toBe(true);
  const cfg = parseProfileYaml("x1", { harness: "claude", description: "d" }).data as ProfileConfig;
  expect(profileConfigSchema.safeParse({ ...cfg, model: "--x" }).success).toBe(false);
  expect(profileConfigSchema.safeParse({ ...cfg, model: "haiku" }).success).toBe(true);
});

test("image: only a Docker image reference", () => {
  const ok = [
    "brownie-base:dev",
    "ghcr.io/runbrownie/brownie/base:latest",
    "localhost:5000/team/img",
    "ubuntu",
    "my_org/my-img:1.2.3",
    `ghcr.io/org/img@sha256:${"a".repeat(64)}`,
    `ghcr.io/org/img:v1@sha256:${"0".repeat(64)}`,
  ];
  for (const image of ok) {
    expect(parseProfileYaml("tl", { harness: "claude", description: "d", image }).data?.image).toBe(
      image,
    );
    expect(imageRefSchema.safeParse(image).success).toBe(true);
  }
  const bad = [
    "../../containers/json",
    "img/../x",
    "a..b",
    "img:tag?all=1",
    "img#frag",
    "img tag",
    " img",
    "Upper/Case",
    "img:",
    "img@sha256:short",
    `img@sha256:${"0123456789abcdef".repeat(2)}`,
    `img@sha256:${"A".repeat(64)}`,
    `img@sha512:${"a".repeat(128)}`,
    "/img",
    "img/",
    `img:${"t".repeat(129)}`,
  ];
  for (const image of bad) {
    expect(imageRefSchema.safeParse(image).success, image).toBe(false);
    expect(parseProfileYaml("tl", { harness: "claude", description: "d", image }).success).toBe(
      false,
    );
  }
  const base = parseProfileYaml("tl", { harness: "claude", description: "d" })
    .data as ProfileConfig;
  expect(profileConfigSchema.safeParse({ ...base, image: "x/../y" }).success).toBe(false);
  expect(profileConfigSchema.safeParse({ ...base, image: "x/y:1" }).success).toBe(true);
});

test("warm_window_minutes has no default and is kept when set", () => {
  const base = { harness: "claude", description: "d" };
  expect("warmWindowMinutes" in (parseProfileYaml("x1", base).data ?? {})).toBe(false);
  expect(parseProfileYaml("x1", { ...base, warm_window_minutes: 30 }).data?.warmWindowMinutes).toBe(
    30,
  );
});

test("a profile may name a credential", () => {
  const r = parseProfileYaml("x1", { harness: "codex", description: "d", credential: "team-key" });
  expect(r.success && r.data.credential).toBe("team-key");
});
