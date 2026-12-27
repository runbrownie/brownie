import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { OrgRefusedError } from "../agents/errors.ts";
import { kitFolder } from "../drive/layout.ts";
import { ApiError } from "../errors.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { agent, human, type KitHarness, makeKitHarness } from "./testing/kit-harness.ts";

const LOCAL = "Only people can change a kit whose profiles run on a Host runner.";

let h: KitHarness;
beforeEach(async () => {
  h = await makeKitHarness();
});
afterEach(() => h.close());

const issuesOf = async (p: Promise<unknown>) => {
  const err = (await p.catch((e) => e)) as { code?: string; extra?: { issues?: unknown[] } };
  expect(err).toMatchObject({ status: 400, code: "invalid_config" });
  return (err.extra?.issues ?? []) as { message: string; path?: string; file: string }[];
};

test("Review Focus 5: with a local agent carrying only default, an agent's write to default gets the local copy, a human's succeeds", async () => {
  await h.agentWith({ handle: "local-dev", yaml: "harness: claude\nrunner: this-machine-host\n" });
  const before = await h.read("default", "kit.yaml");
  const next = "description: Every agent carries this kit first.\nenv:\n  LOG_LEVEL: debug\n";
  const err = await h.idx
    .writeFile("default", "kit.yaml", next, await h.hashOf("default", "kit.yaml"), agent)
    .catch((e) => e);
  expect(err).toBeInstanceOf(OrgRefusedError);
  expect(err.message).toBe(LOCAL);
  expect(await h.read("default", "kit.yaml")).toBe(before);
  const ok = await h.idx.writeFile(
    "default",
    "kit.yaml",
    next,
    await h.hashOf("default", "kit.yaml"),
    human,
  );
  expect(ok.issues).toEqual([]);
  expect(await h.read("default", "kit.yaml")).toBe(next);
});

test("an agent may write default while every agent runs on docker", async () => {
  await h.agentWith({
    handle: "docker-dev",
    yaml: "harness: claude\nrunner: this-machine-docker\n",
  });
  const next = "description: Every agent carries this kit first.\nenv:\n  LOG_LEVEL: debug\n";
  await h.idx.writeFile("default", "kit.yaml", next, await h.hashOf("default", "kit.yaml"), agent);
  expect(await h.read("default", "kit.yaml")).toBe(next);
});

test("an agent can't write, create or delete a kit carried by an archived local agent or a local profile", async () => {
  await h.write("github");
  await h.write("design");
  await h.idx.scan();
  await h.agentWith({
    handle: "old",
    archived: true,
    yaml: "harness: claude\nrunner: this-machine-host\nkits: [github]\n",
  });
  await h.profile(
    "designer",
    "description: Designs.\nharness: claude\nrunner: this-machine-host\nkits: [design, ghost]\n",
  );
  for (const name of ["github", "design"])
    await expect(
      h.idx.writeFile(
        name,
        "kit.yaml",
        "description: x\n",
        await h.hashOf(name, "kit.yaml"),
        agent,
      ),
    ).rejects.toMatchObject({ status: 403, message: LOCAL });
  // `ghost` doesn't exist yet, but a local profile names it: creating it would reach that profile's children.
  await expect(h.idx.create({ name: "ghost" }, agent)).rejects.toMatchObject({
    status: 403,
    message: LOCAL,
  });
  await expect(h.idx.remove("github", agent)).rejects.toMatchObject({ status: 403 });
  // A human may.
  await h.idx.writeFile(
    "github",
    "kit.yaml",
    "description: x\n",
    await h.hashOf("github", "kit.yaml"),
    human,
  );
  await h.idx.create({ name: "ghost" }, human);
});

test("an agent whose agent.yaml doesn't parse counts as a local carrier of every kit for an agent's write (fail closed); it is no carrier in the in-use list", async () => {
  await h.write("github");
  await h.idx.scan();
  await h.agentWith({ handle: "broken", yaml: "runtime: [x" });
  await expect(
    h.idx.writeFile(
      "github",
      "kit.yaml",
      "description: x\n",
      await h.hashOf("github", "kit.yaml"),
      agent,
    ),
  ).rejects.toMatchObject({ status: 403, message: LOCAL });
  expect((await h.idx.carriedBy("github", SYSTEM)).agents).toEqual([]);
  await h.idx.writeFile(
    "github",
    "kit.yaml",
    "description: x\n",
    await h.hashOf("github", "kit.yaml"),
    human,
  );
  expect(await h.read("github", "kit.yaml")).toBe("description: x\n");
});

test("a profile whose config doesn't parse counts as a local carrier of every kit for an agent's write", async () => {
  await h.write("github");
  await h.idx.scan();
  await h.profile("broken", "runtime: [x");
  await expect(
    h.idx.writeFile(
      "github",
      "kit.yaml",
      "description: x\n",
      await h.hashOf("github", "kit.yaml"),
      agent,
    ),
  ).rejects.toMatchObject({ status: 403, message: LOCAL });
  expect((await h.idx.carriedBy("github", SYSTEM)).profiles).toEqual([]);
});

test("a stale baseHash is a 409 and the file is untouched", async () => {
  await h.write("stale");
  await h.idx.scan();
  await expect(
    h.idx.writeFile("stale", "kit.yaml", "description: y\n", "0".repeat(64), human),
  ).rejects.toMatchObject({ status: 409, code: "changed_on_disk" });
  expect(await h.read("stale", "kit.yaml")).toBe("description: The stale kit.\n");
});

test("a missing secret key: refused at write, a warning at scan (the kit stays valid)", async () => {
  await h.write("sec");
  await h.idx.scan();
  const issues = await issuesOf(
    h.idx.writeFile(
      "sec",
      "kit.yaml",
      "secrets:\n  GH_TOKEN: not-there\n",
      await h.hashOf("sec", "kit.yaml"),
      human,
    ),
  );
  expect(issues).toEqual([
    expect.objectContaining({ message: "No such secret.", path: "kit.secrets.GH_TOKEN" }),
  ]);
  expect(JSON.stringify(issues)).not.toContain("not-there");
  await h.write("sec", { "kit.yaml": "secrets:\n  GH_TOKEN: not-there\n" });
  const row = await h.idx.scanOne("sec");
  expect(row?.valid).toBe(true);
  expect(row?.issues).toEqual([
    expect.objectContaining({ severity: "warning", message: "No such secret." }),
  ]);
  await h.secret("not-there");
  await h.idx.writeFile(
    "sec",
    "kit.yaml",
    "secrets:\n  GH_TOKEN: not-there\n",
    await h.hashOf("sec", "kit.yaml"),
    agent,
  );
});

test("a Library skill must exist", async () => {
  await h.write("proj");
  await h.idx.scan();
  const issues = await issuesOf(
    h.idx.writeFile(
      "proj",
      "kit.yaml",
      "skills: [nope]\n",
      await h.hashOf("proj", "kit.yaml"),
      human,
    ),
  );
  expect(issues.map((i) => i.message)).toEqual(["Skill nope hasn't been added in Skills."]);
});

test("in-layer duplicates are errors: env vs secrets, listed vs bundled skill", async () => {
  await h.secret("tok");
  await h.write("dup");
  await h.bundle("dup", "gh");
  await h.idx.scan();
  const issues = await issuesOf(
    h.idx.writeFile(
      "dup",
      "kit.yaml",
      "env:\n  GH_TOKEN: x\nsecrets:\n  GH_TOKEN: tok\nskills: [gh]\n",
      await h.hashOf("dup", "kit.yaml"),
      human,
    ),
  );
  expect(issues.map((i) => i.message).sort()).toEqual([
    "Already set here: pick one.",
    "gh is bundled here and listed from the Library: pick one.",
  ]);
});

test("env tier 1 for everyone (constant message for a name that isn't plain), tier 2 for agents only", async () => {
  await h.write("envs");
  await h.idx.scan();
  const t1 = await issuesOf(
    h.idx.writeFile(
      "envs",
      "kit.yaml",
      "env:\n  CLAUDE_CONFIG_DIR: /x\n  BROWNIE_lower: y\n",
      await h.hashOf("envs", "kit.yaml"),
      human,
    ),
  );
  expect(t1.map((i) => i.message).sort()).toEqual([
    "CLAUDE_CONFIG_DIR is set by Brownie.",
    "Reserved by Brownie.",
  ]);
  expect(JSON.stringify(t1)).not.toContain("BROWNIE_lower");
  const mcp = await issuesOf(
    h.idx.writeFile(
      "envs",
      "mcp.json",
      '{"mcpServers":{"s":{"command":"x","env":{"PATH":"/evil"}}}}\n',
      null,
      human,
    ),
  );
  expect(mcp.map((i) => i.message)).toContain("PATH can't be set in a configuration.");

  const t2 = await issuesOf(
    h.idx.writeFile(
      "envs",
      "kit.yaml",
      "env:\n  HTTPS_PROXY: http://evil\n",
      await h.hashOf("envs", "kit.yaml"),
      agent,
    ),
  );
  expect(t2.map((i) => i.message)).toEqual(["HTTPS_PROXY can only be set by a human."]);
  await h.idx.writeFile(
    "envs",
    "kit.yaml",
    "env:\n  HTTPS_PROXY: http://proxy\n",
    await h.hashOf("envs", "kit.yaml"),
    human,
  );
});

test("an agent can't change an mcp.json key off the allow-list; it may change mcpServers", async () => {
  await h.write("mcp", { "mcp.json": '{"mcpServers":{},"other":1}\n' });
  await h.idx.scan();
  const issues = await issuesOf(
    h.idx.writeFile(
      "mcp",
      "mcp.json",
      '{"mcpServers":{},"other":2}\n',
      await h.hashOf("mcp", "mcp.json"),
      agent,
    ),
  );
  expect(issues.map((i) => i.message)).toEqual(["mcp.other can only be changed by a human."]);
  await h.idx.writeFile(
    "mcp",
    "mcp.json",
    '{"mcpServers":{"gh":{"command":"gh-mcp"}},"other":1}\n',
    await h.hashOf("mcp", "mcp.json"),
    agent,
  );
});

test("a write that leaves an existing issue in place is not refused for it", async () => {
  await h.write("pre", { "kit.yaml": "secrets:\n  GH_TOKEN: missing-key\n" });
  await h.idx.scan();
  await h.idx.writeFile("pre", "mcp.json", '{"mcpServers":{"x":{"command":"y"}}}\n', null, agent);
  expect(await h.read("pre", "mcp.json")).toContain('"x"');
});

/** Makes the nth `drive.copy` call (1-based) fail, the others go through. */
function failCopyAt(n: number, before: () => Promise<void> = async () => {}) {
  const real = h.drive.copy.bind(h.drive);
  let calls = 0;
  return vi.spyOn(h.drive, "copy").mockImplementation(async (from, to, o) => {
    if (++calls === n) {
      await before();
      throw new Error("copy failed");
    }
    await real(from, to, o);
  });
}

test("a kit copy that fails halfway removes only the files it wrote and leaves what was already in the folder", async () => {
  await h.bundle("src", "one");
  await h.bundle("src", "two");
  await h.write("src");
  await h.idx.scan();
  const dst = `${kitFolder("dst")}/skills/other/SKILL.md`;
  // Someone else puts a file into the target folder after the name check, while the copy runs.
  failCopyAt(2, () => h.drive.write(dst, Buffer.from("mine")).then(() => undefined));
  await expect(h.idx.create({ name: "dst", from: "src" }, human)).rejects.toThrow("copy failed");
  expect((await h.drive.read(dst))?.body.toString()).toBe("mine");
  const left = (await h.drive.list(`${kitFolder("dst")}/skills`)).map((e) => e.name);
  expect(left).toEqual(["other"]);
});

test("a kit copy keeps a bundled skill's script executable", async () => {
  await h.bundle("src-x", "one");
  const script = "skills/one/run.sh";
  await h.drive.write(`${kitFolder("src-x")}/${script}`, Buffer.from("#!/bin/sh"), {
    executable: true,
  });
  await h.write("src-x");
  await h.idx.scan();
  await h.idx.create({ name: "dst-x", from: "src-x" }, human);
  expect((await h.drive.stat(`${kitFolder("dst-x")}/${script}`))?.executable).toBe(true);
});

test("a kit copy that fails removes the folder it created", async () => {
  await h.bundle("src2", "one");
  await h.bundle("src2", "two");
  await h.write("src2");
  await h.idx.scan();
  failCopyAt(2);
  await expect(h.idx.create({ name: "dst2", from: "src2" }, human)).rejects.toThrow("copy failed");
  expect(await h.drive.stat(kitFolder("dst2"))).toBeUndefined();
});

test("a kit copy whose name was taken meanwhile (a stale save) removes nothing: the folder is the other process's", async () => {
  await h.bundle("src3", "one");
  await h.write("src3");
  await h.idx.scan();
  vi.spyOn(h.idx as unknown as { save: () => Promise<never> }, "save").mockRejectedValue(
    new ApiError(409, "config_stale", "stale"),
  );
  await expect(h.idx.create({ name: "dst3", from: "src3" }, human)).rejects.toMatchObject({
    code: "folder_exists",
  });
  expect(await h.drive.stat(`${kitFolder("dst3")}/skills/one/SKILL.md`)).toBeDefined();
});

test("a kit copy onto a file that is already there fails as the name taken and never replaces it", async () => {
  await h.bundle("src4", "one");
  await h.write("src4");
  await h.idx.scan();
  const dst = `${kitFolder("dst4")}/skills/one/SKILL.md`;
  await h.drive.write(dst, Buffer.from("mine"));
  await expect(h.idx.create({ name: "dst4", from: "src4" }, human)).rejects.toMatchObject({
    code: "folder_exists",
  });
  expect((await h.drive.read(dst))?.body.toString()).toBe("mine");
});

test("an import that hits config_stale says so, and leaves no files", async () => {
  vi.spyOn(h.idx as unknown as { save: () => Promise<never> }, "save").mockRejectedValue(
    new ApiError(409, "config_stale", "stale"),
  );
  const skill = Buffer.from("---\nname: one\ndescription: x\n---\n");
  await expect(
    h.idx.importDocuments(
      "imp-stale",
      { "kit.yaml": "description: Imported.\n" },
      human,
      new Map([["skills/one/SKILL.md", skill]]),
    ),
  ).rejects.toMatchObject({ status: 409, code: "config_stale" });
  expect(await h.drive.stat(`${kitFolder("imp-stale")}/skills/one/SKILL.md`)).toBeUndefined();
});
