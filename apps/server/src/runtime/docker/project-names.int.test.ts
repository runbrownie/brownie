import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { schema } from "@brownie/db";
import { type Actor, projectFolderOf as folderOf } from "@brownie/shared";
import Docker from "dockerode";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { FakeDriver } from "../../agents/testing/fake-driver.ts";
import { insertAgent } from "../../agents/testing/rows.ts";
import { AclSync } from "../../drive/acl-sync.ts";
import { httpDriveClient } from "../../drive/client.ts";
import { onRunner } from "../../drive/folders.ts";
import { driveIssuer } from "../../drive/issuer.ts";
import { agentFolder, claudeConfigFolder, projectFolder, SHARED } from "../../drive/layout.ts";
import { MOUNT_IMAGE } from "../../drive/mount-config.ts";
import { DrivePrepare } from "../../drive/prepare.ts";
import { type DriveSocket, startDriveSocket } from "../../drive/socket-pipe.ts";
import { input } from "../../drive/testing/prepare-input.ts";
import { DriveTokens } from "../../drive/tokens.ts";
import { createClaudeAdapter } from "../../harnesses/claude/index.ts";
import { createHarnessRegistry } from "../../harnesses/registry.ts";
import { ProjectNotes } from "../../projects/project-notes.ts";
import { ProjectService } from "../../projects/project-service.ts";
import { ProjectWrites } from "../../projects/project-writes.ts";
import { ThisMachineConnection } from "../../runners/connection/this-machine.ts";
import { ContainerManager } from "../../runners/isolation/docker/agent-container.ts";
import {
  AGENT_USER,
  LABEL_SERVER,
  ROOT_EXEC_ENV,
} from "../../runners/isolation/docker/container-spec.ts";
import { DockerIsolation } from "../../runners/isolation/docker.ts";
import { memoryWorkloadSubnets } from "../../runners/testing/memory-subnets.ts";
import type { Workload, WorkloadSpec } from "../../runners/types.ts";
import { sid6 } from "../../settings/team-settings.ts";
import { createTestDb } from "../../test/helpers.ts";
import { seedTestUser, testRef } from "../../test/principals.ts";
import { WorkspaceHosts } from "../workspace-host.ts";
import { dockerodeClient } from "./client.ts";

/**
 * Project folders in any script (projects spec §3.1, §5): `ProjectService` makes the projects, and a Docker agent
 * opens each folder by the path its instructions and its note give it. Against a real daemon and a real
 * mindmount, with the gates, images and cleanup of `docker.int.test.ts`.
 */

const url = process.env.BROWNIE_DRIVE_URL;
const secret = process.env.BROWNIE_SECRET_KEY;
const enabled =
  process.env.BROWNIE_DOCKER_TESTS === "1" &&
  process.env.BROWNIE_DRIVE_TESTS === "1" &&
  !!url &&
  !!secret;

const BASE_IMAGE = process.env.BROWNIE_TEST_BASE_IMAGE ?? "brownie-base:test";
const RELAY_IMAGE = process.env.BROWNIE_TEST_RELAY_IMAGE ?? "brownie-relay:test";
const PREFIX = process.env.BROWNIE_CONTAINER_PREFIX ?? "bwn-int";
const SHARE_ROOT = "/var/lib/docker/brownie-share";

const serverId = randomUUID();
const ownerId = randomUUID();
/** An agent that is assigned to no project. */
const otherId = randomUUID();
const ref = testRef(ownerId);
const otherRef = testRef(otherId);
const dk = new Docker();
const docker = dockerodeClient(dk);
const hosts = new WorkspaceHosts();
const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

let socket: DriveSocket | undefined;
let socketDir = "";
let isolation: DockerIsolation;
let tokens: DriveTokens;
let drive: ReturnType<typeof httpDriveClient>;
let t: Awaited<ReturnType<typeof createTestDb>>;
let acl: AclSync;
/** A test failed: `afterAll` prints every container's logs before it removes them (CI keeps nothing else). */
let failed = false;

const owners = [
  { ownerId, ownerRef: ref },
  { ownerId: otherId, ownerRef: otherRef },
];
const spec = (id: string): WorkloadSpec => ({
  ownerId: id,
  ownerRef: testRef(id),
  agentId: id,
  image: BASE_IMAGE,
  dockerInside: "off",
  env: {},
  driveToken: "",
});

/** A command in an agent's container as the agent, collected. */
const asAgent = (workload: Workload, cmd: string) =>
  docker.execRun(workload.containerId as string, {
    cmd: ["/bin/sh", "-c", cmd],
    user: AGENT_USER,
    env: ROOT_EXEC_ENV,
  });
const lines = (out: string) => out.split("\n").filter(Boolean).sort();

/** The start's part that writes the agent's instructions, with the projects the start would name. */
async function writeInstructions(service: ProjectService, id: string, driveRoot: string) {
  const projects = await service.ofAgent(id);
  await new DrivePrepare({
    drive,
    aclDrive: drive,
    library: { resolveSkill: async () => ({ ok: false, reason: "not_added" }) },
    harnesses: createHarnessRegistry([
      createClaudeAdapter({
        bins: { host: "claude", docker: "claude" },
        driver: new FakeDriver(),
        verifyDriver: new FakeDriver(),
      }),
    ]),
    generatedAcl: (of) => acl.generatedAcl(of),
    rewriteAcl: (agentId) => void acl.attempt([{ kind: "agent", agentId }]),
    onUnansweredAcl: (agentId) => void acl.rewriteUnanswered(agentId),
    hasSharedFolder: (at) => acl.hasSharedFolder(at),
    listReachedShared: (agentId, at) => acl.listReachedShared(agentId, at),
  }).prepare({
    ...input(testRef(id), { ownerId: id, driveRoot }),
    shared: {
      everyone: onRunner(driveRoot, `${SHARED}/everyone`),
      projects: projects.map((p) => ({
        name: p.name,
        path: onRunner(driveRoot, projectFolder(p.folder)),
        description: p.description,
      })),
      all: false,
    },
  });
  return onRunner(driveRoot, `${claudeConfigFolder(testRef(id))}/CLAUDE.md`);
}

const placeholder = (file: string) => {
  writeFileSync(file, "");
  return file;
};

describe.skipIf(!enabled)(
  "project folders in any script, from the server to a Docker agent",
  () => {
    beforeAll(async () => {
      tokens = new DriveTokens(driveIssuer(secret as string));
      drive = httpDriveClient({ url: url as string, token: (o) => tokens.admin(o) });
      t = await createTestDb();
      await insertAgent(t.sql, { id: ownerId, handle: "assigned" });
      await insertAgent(t.sql, { id: otherId, handle: "unassigned" });
      acl = new AclSync({ db: t.db, drive, log });
      await drive.setAcl(SHARED, []);
      // Each agent's own folder, as at its creation, and Everyone.
      await acl.syncAgent(ownerId);
      await acl.syncAgent(otherId);
      await acl.attempt([{ kind: "shared" }]);
      socketDir = mkdtempSync(path.join(tmpdir(), "bwn-int-drive-"));
      socket = await startDriveSocket({
        socketPath: path.join(socketDir, "drive.sock"),
        driveUrl: url as string,
      });
      // No agent listener in this test: the relay binds a placeholder, which nothing answers on.
      const agentSocket = placeholder(path.join(socketDir, "agent.sock"));
      const driveSocket = socket.path;
      isolation = new DockerIsolation({
        runnerId: async () => "test-docker-runner",
        connection: new ThisMachineConnection({ docker, agentPort: () => 0 }),
        containers: new ContainerManager({
          docker,
          log,
          imageLabels: () => ({
            claude: "io.brownie.claude.version",
            codex: "io.brownie.codex.version",
            antigravity: "io.brownie.agy.version",
          }),
          serverId: async () => serverId,
          prefix: PREFIX,
          shareRoot: SHARE_ROOT,
        }),
        hosts,
        refOf: async (id) => owners.find((o) => o.ownerId === id)?.ownerRef,
        subnets: memoryWorkloadSubnets(),
        transport: { commOf: () => "claude", binOf: () => "claude" },
        log,
        drive: {
          tokens,
          generationOf: async () => 0,
          mountImage: MOUNT_IMAGE,
        },
        relay: {
          image: RELAY_IMAGE,
          drivePort: Number(new URL(url as string).port) || 80,
          agentPort: () => 0,
          ends: () => ({
            driveSocket,
            agentSocket,
            serverUid: process.getuid?.() ?? 0,
            serverGid: process.getgid?.() ?? 0,
          }),
        },
      });
    }, 120_000);

    beforeEach(({ onTestFailed }) => {
      onTestFailed(() => {
        failed = true;
      });
    });

    afterAll(async () => {
      const byServer = { label: [`${LABEL_SERVER}=${serverId}`] };
      if (failed)
        for (const c of await dk.listContainers({ all: true, filters: byServer })) {
          const logs = await docker.logsTail(c.Id, 200).catch((e) => `(no logs: ${e})`);
          console.error(`--- ${c.Names.join(",")} (${c.State}: ${c.Status})\n${logs}`);
        }
      // First, while its containers and volumes still name it: this unmounts and deletes the share folder.
      for (const owner of owners) await isolation?.remove(owner).catch(() => {});
      for (const c of await dk.listContainers({ all: true, filters: byServer }))
        await dk
          .getContainer(c.Id)
          .remove({ force: true })
          .catch(() => {});
      for (const v of (await dk.listVolumes({ filters: byServer })).Volumes ?? [])
        await dk
          .getVolume(v.Name)
          .remove()
          .catch(() => {});
      for (const n of await dk.listNetworks({ filters: byServer }))
        await dk
          .getNetwork(n.Id)
          .remove()
          .catch(() => {});
      // The server's own share parent, empty by now: rmdir only, as root in the mount image, nothing else bound.
      await docker
        .runToExit(
          {
            Image: MOUNT_IMAGE,
            User: "0:0",
            Entrypoint: ["/bin/rmdir", "--ignore-fail-on-non-empty", `/s/${sid6(serverId)}`],
            Env: [...ROOT_EXEC_ENV],
            Labels: { [LABEL_SERVER]: serverId },
            HostConfig: { Binds: [`${SHARE_ROOT}:/s`], NetworkMode: "none", CapDrop: ["ALL"] },
          },
          30_000,
        )
        .catch(() => {});
      acl?.stop();
      for (const owner of owners)
        await drive?.removeFolder(agentFolder(owner.ownerRef)).catch(() => {});
      await t?.close();
      await socket?.close();
      if (socketDir) rmSync(socketDir, { recursive: true, force: true });
    }, 180_000);

    const NAMES = [
      "Проект Ёлка",
      "日本語 資料",
      "تقرير السنة",
      "हिन्दी परियोजना",
      "Café Zoë",
      "İstanbul",
      "한국어 프로젝트",
      "𠮷野家".repeat(10),
      "ﷺ".repeat(40),
      "می\u200cخواهم",
    ];
    test("an agent opens each project by the paths its instructions and notes give, until it is removed", async () => {
      const notes: string[] = [];
      const projectNotes = new ProjectNotes({
        db: t.db,
        acl,
        store: {
          createNotice: async (m) => {
            notes.push(m.body as string);
            return { id: randomUUID() } as never;
          },
        },
        adopt: async () => {},
        place: async () => ({ driveRoot: isolation.paths(ref).driveRoot, host: false }),
        log,
      });
      const service = new ProjectService({
        db: t.db,
        acl,
        drive,
        notes: projectNotes,
        deleting: () => undefined,
        writes: new ProjectWrites({}),
        log,
      });
      const creator = await seedTestUser(t.db, "or");
      const by: Actor = { kind: "human", ref: creator.ref, handle: "or" };
      const made: { id: string; folder: string }[] = [];
      try {
        for (const name of NAMES) {
          const { project, notAdded } = await service.create(by, { name, agentIds: [ownerId] });
          expect(notAdded).toEqual([]);
          made.push(project);
        }
        await projectNotes.idle();
        expect(made.map((p) => p.folder)).toEqual(NAMES.map((n) => folderOf(n)));
        const { driveRoot } = isolation.paths(ref);
        const instructions = await writeInstructions(service, ownerId, driveRoot);
        const others = await writeInstructions(service, otherId, driveRoot);
        await drive.write(`${agentFolder(ref)}/notes.txt`, Buffer.from(`${notes.join("\n")}\n`));
        const noted = onRunner(driveRoot, `${agentFolder(ref)}/notes.txt`);

        for (const o of owners) hosts.acquire(o.ownerId, o.ownerId);
        const mine = await isolation.ensure(spec(ownerId), new AbortController().signal);
        const shared = onRunner(driveRoot, SHARED);
        const paths = made.map((p) => onRunner(driveRoot, projectFolder(p.folder))).sort();
        const sources = {
          instructions: `sed -n 's|^- \\(.*\\)/: the project .*|\\1|p' ${instructions}`,
          note: `grep -o 'Its folder is [^ ]*/\\.' ${noted} | sed 's|^Its folder is ||; s|/\\.$||'`,
        };
        for (const [source, read] of Object.entries(sources)) {
          expect(lines((await asAgent(mine, read)).stdout), source).toEqual(paths);
          const opened = await asAgent(
            mine,
            `${read} | while IFS= read -r p; do head -n 1 "$p/README.md" && echo ${source} > "$p/проба.txt" && cat "$p/проба.txt"; done`,
          );
          expect(lines(opened.stdout), source).toEqual(
            lines(NAMES.map((n) => `# ${n}\n${source}`).join("\n")),
          );
          for (const p of made)
            await expect
              .poll(
                async () =>
                  (await drive.read(`${projectFolder(p.folder)}/проба.txt`))?.body.toString(),
                { timeout: 5000 },
              )
              .toBe(`${source}\n`);
        }
        // The other encoding is another name to the drive: it doesn't open this folder.
        const nfd = `${shared}/${folderOf("Café Zoë").normalize("NFD")}`;
        const other = await asAgent(mine, `cat "${nfd}/README.md" 2>&1; true`);
        expect(other.stdout).toContain("No such file or directory");
        const long = await asAgent(mine, `cat "${shared}/${"я".repeat(128)}" 2>&1; true`);
        expect(long.stdout).toContain("File name too long");

        const tryEach = async (agent: Workload, file: string) =>
          (
            await asAgent(
              agent,
              `for p in ${paths.map((p) => `'${p}'`).join(" ")}; do cat "$p/README.md"; echo x > "$p/${file}" && echo wrote; done 2>/dev/null; true`,
            )
          ).stdout;
        const theirs = await isolation.ensure(spec(otherId), new AbortController().signal);
        // Control: it reads its own instructions, and they name Everyone and no project.
        const read = (await asAgent(theirs, `cat ${others}`)).stdout;
        expect(read).toContain(`- ${shared}/everyone/: for what the whole team needs.`);
        expect(read).not.toContain("the project ");
        expect(lines((await asAgent(theirs, `ls -A ${shared}`)).stdout)).toEqual(["everyone"]);
        expect(await tryEach(theirs, "theirs.txt")).toBe("");

        for (const p of made) await service.removeAgent(by, p.id, ownerId);
        await expect.poll(() => tryEach(mine, "after.txt"), { timeout: 5000 }).toBe("");
        expect(lines((await asAgent(mine, `ls -A ${shared}`)).stdout)).toEqual(["everyone"]);
      } finally {
        await projectNotes.idle();
        const saved = await t.db.select({ folder: schema.projects.folder }).from(schema.projects);
        for (const p of saved) await drive.removeFolder(projectFolder(p.folder));
      }
    }, 240_000);
  },
);
