import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { profileYamlSchema } from "@brownie/shared";
import { expect, test } from "vitest";
import { createFakeDrive } from "../drive/testing/fake-drive.ts";
import { FieldError } from "../errors.ts";
import { localLibrary, writeHostSkill } from "../test/library.ts";
import { KeyedMutex } from "./lock.ts";
import { agentStateDir, agentWorkdir, workspaceKeysDir } from "./paths.ts";
import { Workspace } from "./workspace.ts";

/** A create's workspace: the profile's files, a resolvable Library skill and a granted project. */
function setup() {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), "bwn-")));
  const claude = mkdtempSync(path.join(tmpdir(), "claude-"));
  writeHostSkill(claude, "grilling");
  const repo = realpathSync(mkdtempSync(path.join(tmpdir(), "repo-")));
  const tdir = path.join(home, "profiles/lead");
  mkdirSync(path.join(tdir, "files/docs"), { recursive: true });
  writeFileSync(path.join(tdir, "files/docs/readme.md"), "hi");
  const configDir = path.join(home, "agents/lead/config");
  mkdirSync(configDir, { recursive: true });
  const ws = new Workspace({
    brownieHome: home,
    drive: createFakeDrive(),
    library: localLibrary(claude),
    lock: new KeyedMutex(),
  });
  const seed = {
    handle: "lead",
    displayName: "Lead",
    description: "d",
    config: profileYamlSchema("lead").parse({
      harness: "claude",
      display_name: "Lead",
      description: "Leads.",
      runner: "this-machine-host",
      skills: ["grilling"],
    }),
    manager: { kind: "human" as const, ref: "k7x2m9qd", handle: "or", name: "Or" },
    grants: [{ name: "app", hostPath: repo }],
  };
  return { home, ws, tpl: { dir: tdir }, seed, configDir };
}

test("seedWorkspace: an existing workspace is folder_exists and left alone; the caller can discard its own", async () => {
  const { ws, tpl, seed, home, configDir } = setup();
  mkdirSync(path.join(home, "agents/taken/workspace"), { recursive: true });
  await expect(ws.seedWorkspace("taken", tpl, seed)).rejects.toBeInstanceOf(FieldError);
  expect(existsSync(path.join(home, "agents/taken/workspace"))).toBe(true);
  await ws.seedWorkspace("lead", tpl, seed);
  await ws.discard("lead");
  expect(existsSync(path.join(home, "agents/lead/workspace"))).toBe(false);
  // discard removes the workspace only: config/ is the config store's.
  expect(existsSync(configDir)).toBe(true);
});

test("seedWorkspace refuses a skill the Library can't resolve, with the start's message", async () => {
  const { ws, tpl, seed } = setup();
  const missing = { ...seed, config: { ...seed.config, skills: ["nope"] } };
  await expect(ws.seedWorkspace("lead", tpl, missing)).rejects.toMatchObject({
    name: "WorkspaceError",
    message: "Skill nope hasn't been added in Skills. Fix it in Configure.",
    fix: "config",
  });
});

/** A workspace with an agent's workdir and state folder. */
function deletionSetup() {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), "bwn-delete-")));
  const claude = mkdtempSync(path.join(tmpdir(), "claude-delete-"));
  const ws = new Workspace({
    brownieHome: home,
    drive: createFakeDrive(),
    library: localLibrary(claude),
    lock: new KeyedMutex(),
  });
  /** An agent's workdir and state folder, with a file in each. */
  const agent = (ref: string) => {
    const wd = agentWorkdir(home, ref);
    const state = agentStateDir(home, ref);
    mkdirSync(wd, { recursive: true });
    writeFileSync(path.join(wd, "a.txt"), "a");
    mkdirSync(path.join(state, "browser-profile"), { recursive: true });
    writeFileSync(path.join(state, "browser-profile", "b.txt"), "b");
    return { wd, state };
  };
  return { ws, agent, home };
}

test("deleting a workspace removes its Codex keys/ folder under state/workspaces too", async () => {
  const { ws, agent, home } = deletionSetup();
  agent("keyed");
  const keys = workspaceKeysDir(home, "keyed");
  mkdirSync(keys, { recursive: true });
  writeFileSync(path.join(keys, "keyed.json"), "");
  expect(
    await ws.deleteWorkspace(
      "keyed",
      async () => true,
      async () => {},
    ),
  ).toBe(true);
  expect(existsSync(path.dirname(keys))).toBe(false);
});
