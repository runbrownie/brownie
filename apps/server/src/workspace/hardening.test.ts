// Spec §11.4: an escape an agent can plant in its writable workdir fails closed. A start writes nothing there any
// more (its files go through the drive, runners spec §7.6); what is left is the create's rollback.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { profileYamlSchema } from "@brownie/shared";
import { beforeEach, expect, test } from "vitest";
import { createFakeDrive } from "../drive/testing/fake-drive.ts";
import { localLibrary, writeHostSkill } from "../test/library.ts";
import { KeyedMutex } from "./lock.ts";
import { Workspace } from "./workspace.ts";

const tmp = (p: string) => realpathSync(mkdtempSync(path.join(tmpdir(), p)));

let hostDir: string;
let workdir: string;
let ws: Workspace;

beforeEach(async () => {
  const home = tmp("bwn-hard-");
  hostDir = tmp("host-");
  const claude = tmp("claude-");
  writeHostSkill(claude, "grilling");
  const tdir = path.join(home, "profiles/lead");
  mkdirSync(tdir, { recursive: true });
  ws = new Workspace({
    brownieHome: home,
    drive: createFakeDrive(),
    library: localLibrary(claude),
    lock: new KeyedMutex(),
  });
  await ws.seedWorkspace(
    "p3dh8vcn",
    { dir: tdir },
    {
      handle: "lead",
      displayName: "Lead",
      description: "d",
      manager: { kind: "human" as const, ref: "k7x2m9qd", handle: "or", name: "Or" },
      grants: [{ name: "app", hostPath: tmp("repo-") }],
      config: profileYamlSchema("lead").parse({
        harness: "claude",
        display_name: "Lead",
        description: "Leads.",
        runner: "this-machine-host",
        skills: ["grilling"],
      }),
    },
  );
  workdir = ws.workdir("p3dh8vcn");
});

test("create's rollback never follows a link inside the workdir", async () => {
  writeFileSync(path.join(hostDir, "keep"), "x");
  await symlink(hostDir, `${workdir}/escape`);
  await ws.discard("p3dh8vcn");
  expect(existsSync(workdir)).toBe(false);
  expect(readdirSync(hostDir)).toEqual(["keep"]);
});
