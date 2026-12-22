import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { MSG } from "@brownie/shared";
import { beforeEach, describe, expect, test } from "vitest";
import { FieldError } from "../errors.ts";
import { checkSkillFolder, forbiddenSet } from "./forbidden.ts";

const tmp = (p: string) => realpathSync(mkdtempSync(path.join(os.tmpdir(), p)));

let home: string;
let sock: string;
let ctx: { home: string; dockerSockets: string[] };

beforeEach(() => {
  home = tmp("bwn-forbidden-home-");
  mkdirSync(path.join(home, "code/skills"), { recursive: true });
  sock = path.join(tmp("bwn-sock-"), "docker.sock");
  writeFileSync(sock, "");
  ctx = { home, dockerSockets: [sock] };
});

const refusal = async (real: string, c = ctx) => {
  const err = await checkSkillFolder(real, c).then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(FieldError);
  return (err as FieldError).message;
};

describe("forbiddenSet", () => {
  test("names the home and each Docker socket", async () => {
    const set = await forbiddenSet(ctx);
    const named = (name: string) => set.filter((f) => f.name === name).map((f) => f.path);
    expect(named("the host home directory")).toContain(home);
    expect(named("a Docker socket")).toContain(sock);
  });

  test("a linked spelling of a path is forbidden under its real path too", async () => {
    const alias = path.join(tmp("bwn-alias-"), "sock-dir");
    symlinkSync(path.dirname(sock), alias);
    const linked = path.join(alias, "docker.sock");
    const set = await forbiddenSet({ ...ctx, dockerSockets: [linked] });
    const paths = set.filter((f) => f.name === "a Docker socket").map((f) => f.path);
    expect(paths).toEqual(expect.arrayContaining([linked, sock]));
  });
});

describe("checkSkillFolder", () => {
  test("allows a folder under the home", async () => {
    await expect(checkSkillFolder(path.join(home, "code/skills"), ctx)).resolves.toBeUndefined();
  });

  test("refuses the home and its ancestors with the home message", async () => {
    expect(await refusal(home)).toBe(MSG.folderHome);
    expect(await refusal(path.dirname(home))).toBe(MSG.folderHome);
  });

  test("refuses the root, a Docker socket and its ancestors with the generic message", async () => {
    expect(await refusal("/")).toBe(MSG.folderShare);
    expect(await refusal(sock)).toBe(MSG.folderShare);
    expect(await refusal(path.dirname(sock))).toBe(MSG.folderShare);
  });
});
