import { expect, test } from "vitest";
import { parse } from "yaml";
import { applyConfigToYaml, copyIdentityToYaml } from "./yaml-write.ts";

/** The identity keys the form owns too: a doc without them removes them. */
const id = { display_name: "Dev", description: "Builds things." };

const SRC = `# The dev profile.
display_name: Dev   # shown in the UI
description: Builds things.
runner: this-machine-docker
model: opus # pinned
skills:
  - tdd
secrets: [GH_TOKEN]
custom_key: keep me
`;

test("comments, key order and the file's own keys survive a set of the owned keys", () => {
  const out = applyConfigToYaml(SRC, {
    ...id,
    model: "sonnet",
    skills: ["tdd", "release"],
    secrets: ["GH_TOKEN"],
    runner: "this-machine-docker",
  });
  expect(out).toContain("# The dev profile.");
  expect(out).toMatch(/display_name: Dev +# shown in the UI/);
  expect(out).toContain("model: sonnet # pinned");
  expect(out).toContain("custom_key: keep me");
  expect(out.indexOf("description")).toBeLessThan(out.indexOf("runner"));
  expect(out.indexOf("runner")).toBeLessThan(out.indexOf("model"));
  expect(out).toMatch(/skills:\n {2}- tdd\n {2}- release\n/);
  expect(out).toMatch(/secrets: \[ ?GH_TOKEN ?\]/);
});

test("runner, image and permission mode are written in place and appended, with comments kept", () => {
  const out = applyConfigToYaml(SRC, {
    ...id,
    model: "opus",
    skills: ["tdd"],
    secrets: ["GH_TOKEN"],
    runner: "this-machine-host",
    image: "my/img:1",
    permission_mode: "bypass",
  });
  expect(out).toContain("# The dev profile.");
  expect(out).toContain("model: opus # pinned");
  expect(out).toMatch(/runner: this-machine-host\n/);
  expect(parse(out)).toMatchObject({
    runner: "this-machine-host",
    image: "my/img:1",
    permission_mode: "bypass",
    custom_key: "keep me",
  });
});

test("clearing the image removes the key", () => {
  const src = `${SRC}image: my/img:1 # pinned\n`;
  const out = applyConfigToYaml(src, {
    ...id,
    model: "opus",
    skills: ["tdd"],
    secrets: ["GH_TOKEN"],
    runner: "this-machine-docker",
  });
  expect(parse(out)).not.toHaveProperty("image");
  expect(out).toContain("# The dev profile.");
});

test("an unchanged doc returns the text byte for byte", () => {
  expect(
    applyConfigToYaml(SRC, {
      ...id,
      model: "opus",
      skills: ["tdd"],
      secrets: ["GH_TOKEN"],
      runner: "this-machine-docker",
    }),
  ).toBe(SRC);
});

test("an owned key absent from the doc is removed, and only that key", () => {
  const out = applyConfigToYaml(SRC, {
    ...id,
    skills: ["tdd"],
    secrets: ["GH_TOKEN"],
    runner: "this-machine-docker",
  });
  expect(out).not.toContain("model");
  expect(out.replace(/ +# shown/, "   # shown").replace("[ GH_TOKEN ]", "[GH_TOKEN]")).toBe(
    SRC.replace("model: opus # pinned\n", ""),
  );
});

test("keys the form doesn't own are neither written nor removed, whatever the doc says", () => {
  const out = applyConfigToYaml(SRC, {
    ...id,
    model: "opus",
    skills: ["tdd"],
    secrets: ["GH_TOKEN"],
    runner: "this-machine-docker",
    name: "other",
    can_spawn: ["dev"],
    custom_key: "changed",
    sneaky: 1,
  });
  expect(out).toBe(SRC);
});

test("a new key is appended after the existing ones", () => {
  const out = applyConfigToYaml(SRC, {
    ...id,
    model: "opus",
    skills: ["tdd"],
    secrets: ["GH_TOKEN"],
    effort: "high",
    warm_window_minutes: 30,
  });
  expect(out.endsWith("custom_key: keep me\neffort: high\nwarm_window_minutes: 30\n")).toBe(true);
});

test("an empty file gets a map", () => {
  expect(applyConfigToYaml("", { model: "opus" })).toBe("model: opus\n");
});

test("a list of scalars is updated in place: kept items keep their comments, new ones are appended", () => {
  const src = "description: D.\nskills: # mine\n  - a # first\n  - b # second\n  - c\n";
  const out = applyConfigToYaml(src, { description: "D.", skills: ["a", "c", "d"] });
  expect(out).toBe("description: D.\nskills:\n  # mine\n  - a # first\n  - c\n  - d\n");
});

test("an anchored scalar is replaced, so an alias elsewhere keeps its value", () => {
  const out = applyConfigToYaml("model: &m opus\ncustom_key: *m\n", { model: "sonnet" });
  expect(parse(out)).toEqual({ model: "sonnet", custom_key: "opus" });
});

test("display_name and description are form-owned: set in place, with comments kept", () => {
  const out = applyConfigToYaml(SRC, {
    display_name: "Developer",
    description: "Builds and ships.",
    model: "opus",
    skills: ["tdd"],
    secrets: ["GH_TOKEN"],
    runner: "this-machine-docker",
  });
  expect(out).toMatch(/display_name: Developer +# shown in the UI/);
  expect(parse(out)).toMatchObject({ description: "Builds and ships." });
});

test("copyIdentityToYaml sets description, sets display_name when given and drops it when not", () => {
  const src = "# mine\ndisplay_name: Dev # label\ndescription: Old\neffort: high # note\n";
  const out = copyIdentityToYaml(src, "Copy", "New one");
  expect(out).toBe(
    "# mine\ndisplay_name: Copy # label\ndescription: New one\neffort: high # note\n",
  );
  expect(parse(copyIdentityToYaml(src, undefined, "New one"))).toEqual({
    description: "New one",
    effort: "high",
  });
});

const FORM = {
  ...id,
  model: "opus",
  skills: ["tdd"],
  secrets: ["GH_TOKEN"],
  runner: "this-machine-docker",
};

test("a profile Configuration save writes docker.enabled: true", () => {
  const out = applyConfigToYaml(SRC, { ...FORM, docker: { enabled: true } });
  expect(parse(out)).toMatchObject({ docker: { enabled: true }, custom_key: "keep me" });
});

test("a later save that doesn't change the docker section keeps docker.enabled", () => {
  const first = applyConfigToYaml(SRC, { ...FORM, docker: { enabled: true } });
  const second = applyConfigToYaml(first, { ...FORM, model: "sonnet", docker: { enabled: true } });
  expect(parse(second)).toMatchObject({ model: "sonnet", docker: { enabled: true } });
});

test("turning docker off in the form removes the docker key, as it does for the browser", () => {
  const on = applyConfigToYaml(SRC, { ...FORM, docker: { enabled: true } });
  const off = applyConfigToYaml(on, FORM);
  expect(parse(off)).not.toHaveProperty("docker");
  expect(parse(off)).toMatchObject({ custom_key: "keep me" });
});
