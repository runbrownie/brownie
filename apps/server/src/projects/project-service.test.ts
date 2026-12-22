import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { schema } from "@brownie/db";
import { MSG } from "@brownie/shared";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { ConfigReadModel } from "../agents/config-read-model.ts";
import { seedConfigAgent, testConfigStore } from "../agents/testing/config-agents.ts";
import { driveOfHome } from "../drive/testing/home-drive.ts";
import { FIELD_MSG } from "../field-messages.ts";
import type { KitIndex } from "../kits/kit-index.ts";
import { testKitIndex } from "../kits/testing/fake-kits.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { createTestDb } from "../test/helpers.ts";
import { A_HUMAN, seedTestUser } from "../test/principals.ts";
import { KeyedMutex } from "../workspace/lock.ts";
import { ProjectService } from "./project-service.ts";

let t: Awaited<ReturnType<typeof createTestDb>>;
let svc: ProjectService;
let readModel: ConfigReadModel;
let kits: KitIndex;
const restarts: string[] = [];
let root: string;
let home: string;

beforeAll(async () => {
  t = await createTestDb();
  await seedTestUser(t.db, "or");
  home = mkdtempSync(path.join(tmpdir(), "bwn-proj-home-"));
  const configs = testConfigStore(t.db, home, new KeyedMutex());
  readModel = new ConfigReadModel({ db: t.db, configs });
  kits = testKitIndex({ db: t.db, drive: driveOfHome(home), library: null as never, configs });
  const runtimes = { requestRestart: async (id: string) => void restarts.push(id) };
  svc = new ProjectService({ db: t.db, runtimes: runtimes as never, readModel, kits });
  root = mkdtempSync(path.join(tmpdir(), "bwn-proj-"));
});
afterAll(() => t.close());

const dir = (name: string) => {
  const d = path.join(root, name);
  mkdirSync(d, { recursive: true });
  return d;
};

/** An agent whose agent.yaml lists `project`. */
async function grant(handle: string, project: string, archived = false) {
  const a = await seedConfigAgent(t.db, home, {
    handle,
    yaml: `harness: claude\nrunner: this-machine-host\nprojects: [${project}]\n`,
    archived,
  });
  return a.id;
}

test("create stores the realpath of a symlinked folder", async () => {
  const real = dir("real-app");
  const link = path.join(root, "link-app");
  symlinkSync(real, link);
  const p = await svc.create({ name: "app", hostPath: link }, SYSTEM, A_HUMAN);
  // A profile carries no projects (spec §5.1), so the summary lists none.
  expect(p).toEqual({
    name: "app",
    hostPath: realpathSync(real),
    grantedTo: [],
    archivedGrantedTo: [],
  });
});

test("a missing path or a file path is a hostPath field error", async () => {
  await expect(svc.create({ name: "x", hostPath: "/x" }, SYSTEM, A_HUMAN)).rejects.toMatchObject({
    status: 400,
    code: "validation_error",
    message: FIELD_MSG.noFolder,
    extra: { fields: { hostPath: FIELD_MSG.noFolder } },
  });
  const file = path.join(root, "a-file");
  writeFileSync(file, "hi");
  await expect(svc.create({ name: "x", hostPath: file }, SYSTEM, A_HUMAN)).rejects.toMatchObject({
    message: FIELD_MSG.noFolder,
  });
  for (const bad of ["relative/dir", "~other/x"]) {
    await expect(svc.create({ name: "x", hostPath: bad }, SYSTEM, A_HUMAN)).rejects.toMatchObject({
      extra: { fields: { hostPath: MSG.hostPathStart } },
    });
  }
});

test("~/… is stored as the realpath under HOME; update with ~ to the same folder is a no-op", async () => {
  const home = dir("home");
  mkdirSync(path.join(home, "code", "tilde"), { recursive: true });
  vi.stubEnv("HOME", home);
  try {
    const p = await svc.create({ name: "tilde", hostPath: "~/code/tilde" }, SYSTEM, A_HUMAN);
    expect(p.hostPath).toBe(realpathSync(path.join(home, "code/tilde")));
    const again = await svc.update("tilde", "~/code/tilde", SYSTEM, A_HUMAN);
    expect(again.hostPath).toBe(p.hostPath);
  } finally {
    vi.unstubAllEnvs();
  }
});

test("duplicate name is 409 project_exists; duplicate path is a hostPath field error", async () => {
  await expect(
    svc.create({ name: "app", hostPath: dir("other") }, SYSTEM, A_HUMAN),
  ).rejects.toMatchObject({
    status: 409,
    code: "project_exists",
  });
  await expect(
    svc.create({ name: "second", hostPath: path.join(root, "link-app") }, SYSTEM, A_HUMAN),
  ).rejects.toMatchObject({
    code: "validation_error",
    message: FIELD_MSG.folderInUse,
    extra: { fields: { hostPath: FIELD_MSG.folderInUse } },
  });
});

test("update re-points the folder and restarts exactly the granted active agents", async () => {
  const a = await grant("alpha", "app");
  await grant("gone", "app", true);
  restarts.length = 0;
  const moved = dir("moved");
  const p = await svc.update("app", moved, SYSTEM, A_HUMAN);
  expect(p.hostPath).toBe(realpathSync(moved));
  expect(p.grantedTo).toEqual(["alpha"]);
  expect(p.archivedGrantedTo).toEqual(["gone"]);
  expect(restarts).toEqual([a]);
  await expect(svc.update("ghost", moved, SYSTEM, A_HUMAN)).rejects.toMatchObject({
    status: 404,
    code: "project_not_found",
    message: "No project named ghost.",
  });
  await svc.create({ name: "web", hostPath: dir("web") }, SYSTEM, A_HUMAN);
  await expect(svc.update("web", moved, SYSTEM, A_HUMAN)).rejects.toMatchObject({
    message: FIELD_MSG.folderInUse,
  });
});

test("remove while granted is 409 project_in_use; archived holders listed separately", async () => {
  await svc.create({ name: "held", hostPath: dir("held") }, SYSTEM, A_HUMAN);
  await grant("holder", "held", true);
  await expect(svc.remove("held", SYSTEM, A_HUMAN)).rejects.toMatchObject({
    status: 409,
    code: "project_in_use",
    message: "Archived agents @holder still hold a grant.",
    extra: { grantedTo: [], archivedGrantedTo: ["holder"] },
  });
  await grant("h1", "held");
  await grant("h2", "held");
  await expect(svc.remove("held", SYSTEM, A_HUMAN)).rejects.toMatchObject({
    message:
      "Granted to @h1, @h2. Remove the grant first. Archived agents @holder still hold a grant.",
    extra: { grantedTo: ["h1", "h2"], archivedGrantedTo: ["holder"] },
  });
});

test("a spawned agent follows its spawner's projects: never blocks by its own file, restarts with its spawner", async () => {
  await svc.create({ name: "kids", hostPath: dir("kids") }, SYSTEM, A_HUMAN);
  const boss = await grant("boss", "kids");
  const kid = await seedConfigAgent(t.db, home, { handle: "tl-ab12", reportsTo: boss });
  // A spawned agent's file naming a project grants nothing: its projects are its spawner's (spec §9).
  await seedConfigAgent(t.db, home, {
    handle: "tl-cd34",
    reportsTo: await grant("boss2", "web2"),
    yaml: "harness: claude\nrunner: this-machine-host\nprojects: [kids]\n",
  });
  await expect(svc.remove("kids", SYSTEM, A_HUMAN)).rejects.toMatchObject({
    status: 409,
    code: "project_in_use",
    message: "Granted to @boss. Remove the grant first.",
    extra: { grantedTo: ["boss"], archivedGrantedTo: [] },
  });
  restarts.length = 0;
  await svc.update("kids", dir("kids-moved"), SYSTEM, A_HUMAN);
  expect(restarts.sort()).toEqual([boss, kid.id].sort());
});

test("a hand-edited agent.yaml naming a project blocks its delete; a terminated agent never does", async () => {
  await svc.create({ name: "hand", hostPath: dir("hand") }, SYSTEM, A_HUMAN);
  await seedConfigAgent(t.db, home, {
    handle: "hand-dead",
    terminated: true,
    reportsTo: await grant("hand-lead", "elsewhere"),
    yaml: "harness: claude\nrunner: this-machine-host\nprojects: [hand]\n",
  });
  await svc.remove("hand", SYSTEM, A_HUMAN);
  await svc.create({ name: "hand", hostPath: dir("hand") }, SYSTEM, A_HUMAN);
  await grant("hand-holder", "hand");
  await expect(svc.remove("hand", SYSTEM, A_HUMAN)).rejects.toMatchObject({
    code: "project_in_use",
    extra: { grantedTo: ["hand-holder"] },
  });
});

test("remove when unused works; unknown is 404", async () => {
  await svc.create({ name: "spare", hostPath: dir("spare") }, SYSTEM, A_HUMAN);
  await svc.remove("spare", SYSTEM, A_HUMAN);
  expect((await svc.list(SYSTEM)).map((p) => p.name)).not.toContain("spare");
  await expect(svc.remove("spare", SYSTEM, A_HUMAN)).rejects.toMatchObject({ status: 404 });
});

test("a project granted to an agent is refused with project_in_use", async () => {
  await svc.create({ name: "tpl-held", hostPath: dir("tpl-held") }, SYSTEM, A_HUMAN);
  await grant("tpl-holder", "tpl-held");
  const e = await svc.remove("tpl-held", SYSTEM, A_HUMAN).catch((x: unknown) => x);
  expect(e).toMatchObject({ code: "project_in_use" });
  expect((e as { extra: object }).extra).toEqual({
    grantedTo: ["tpl-holder"],
    archivedGrantedTo: [],
    kits: [],
  });
});

test("update with an unchanged path restarts nobody; one failed restart does not abort the rest", async () => {
  await svc.create({ name: "same", hostPath: dir("same") }, SYSTEM, A_HUMAN);
  const a = await grant("same-a", "same");
  const b = await grant("same-b", "same");
  restarts.length = 0;
  await svc.update("same", dir("same"), SYSTEM, A_HUMAN);
  expect(restarts).toEqual([]);
  const failing = new ProjectService({
    db: t.db,
    runtimes: {
      requestRestart: async (id: string) => {
        if (id === a) throw new Error("boom");
        restarts.push(id);
      },
    } as never,
    readModel,
    kits,
  });
  const p = await failing.update("same", dir("same-moved"), SYSTEM, A_HUMAN);
  expect(p.hostPath).toBe(realpathSync(dir("same-moved")));
  expect(restarts).toEqual([b]);
});

/** An indexed kit row naming projects (the table is what the in-use read sees). */
const kit = (name: string, projects: string[], valid = true) =>
  t.db.insert(schema.kits).values({
    name,
    config: { projects } as never,
    valid,
    updatedAt: new Date(),
  });

test("deleting a project named in a kit.yaml is 409 listing the kit; the kit's carriers count as granted", async () => {
  await svc.create({ name: "acme-api", hostPath: dir("acme-api") }, SYSTEM, A_HUMAN);
  await kit("acme", ["acme-api"]);
  await kit("other-kit", ["elsewhere"]);
  await expect(svc.remove("acme-api", SYSTEM, A_HUMAN)).rejects.toMatchObject({
    status: 409,
    code: "project_in_use",
    message: "Named in kit acme. Remove it from the kit first.",
    extra: { grantedTo: [], archivedGrantedTo: [], kits: ["acme"] },
  });
  const dev = await seedConfigAgent(t.db, home, {
    handle: "acme-dev",
    yaml: "harness: claude\nrunner: this-machine-host\nkits: [acme]\n",
  });
  const kid = await seedConfigAgent(t.db, home, { handle: "tl-ac01", reportsTo: dev.id });
  await seedConfigAgent(t.db, home, {
    handle: "acme-old",
    yaml: "harness: claude\nrunner: this-machine-host\nkits: [acme]\n",
    archived: true,
  });
  await seedConfigAgent(t.db, home, {
    handle: "acme-no",
    yaml: "harness: claude\nrunner: this-machine-host\nkits: [other-kit]\n",
  });
  expect((await svc.list(SYSTEM)).find((p) => p.name === "acme-api")).toMatchObject({
    grantedTo: ["acme-dev"],
    archivedGrantedTo: ["acme-old"],
  });
  await expect(svc.remove("acme-api", SYSTEM, A_HUMAN)).rejects.toMatchObject({
    message:
      "Granted to @acme-dev. Remove the grant first. Archived agents @acme-old still hold a grant. Named in kit acme. Remove it from the kit first.",
    extra: { grantedTo: ["acme-dev"], archivedGrantedTo: ["acme-old"], kits: ["acme"] },
  });
  restarts.length = 0;
  await svc.update("acme-api", dir("acme-api-moved"), SYSTEM, A_HUMAN);
  expect(restarts.sort()).toEqual([dev.id, kid.id].sort());
  await t.db.delete(schema.kits);
});
