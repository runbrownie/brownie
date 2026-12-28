import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Docker from "dockerode";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { makeAgentServiceHarness } from "../../agents/testing/agent-service-harness.ts";
import { insertAgent } from "../../agents/testing/rows.ts";
import { dockerSpec, RuntimeHarness } from "../../agents/testing/runtime-harness.ts";
import { AclSync, orgChangeJobs } from "../../drive/acl-sync.ts";
import { type DriveClient, httpDriveClient } from "../../drive/client.ts";
import { driveIssuer } from "../../drive/issuer.ts";
import { agentFolder, EVERYONE, projectFolder, SHARED } from "../../drive/layout.ts";
import { MOUNT_IMAGE } from "../../drive/mount-config.ts";
import { type DriveSocket, startDriveSocket } from "../../drive/socket-pipe.ts";
import { driveInFolder } from "../../drive/testing/drive-in-folder.ts";
import { DriveTokens, subjectOf } from "../../drive/tokens.ts";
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
import { ownerDriveGeneration } from "../../runners/isolation/host-shared.ts";
import { memoryWorkloadSubnets } from "../../runners/testing/memory-subnets.ts";
import { sid6 } from "../../settings/team-settings.ts";
import { seedTestUser, testRef } from "../../test/principals.ts";
import { WorkspaceHosts } from "../workspace-host.ts";
import { dockerodeClient } from "./client.ts";

/**
 * What an agent saves while its archive stops it reaches the drive: its lists wait for its process and its mount
 * (projects spec §2.3). And what a project's archive closes in mounts that run already. The real archive and lists over
 * real Docker workloads and a real mindmount, with the gates, images and cleanup of `docker.int.test.ts`; only the
 * harness process is a fake.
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
/** The lists are written as if this folder were the whole drive, so no other Brownie's Everyone is touched. */
const ROOT = `/int-${randomUUID().slice(0, 8)}`;

const serverId = randomUUID();
const dk = new Docker();
const docker = dockerodeClient(dk);
const hosts = new WorkspaceHosts();
const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

let h: RuntimeHarness;
let acl: AclSync;
let svc: Awaited<ReturnType<typeof makeAgentServiceHarness>>["svc"];
let socket: DriveSocket | undefined;
let socketDir = "";
let isolation: DockerIsolation;
let tokens: DriveTokens;
let admin: DriveClient;
let drive: DriveClient;
let ref = "";
/** The agents whose running mounts an archive closes, besides `h.agentId`. */
const mounted: { ownerId: string; ownerRef: string }[] = [];
/** A test failed: `afterAll` prints every container's logs before it removes them (CI keeps nothing else). */
let failed = false;

describe.skipIf(!enabled)("Docker agents' mounts of the drive when something is archived", () => {
  beforeAll(async () => {
    tokens = new DriveTokens(driveIssuer(secret as string));
    admin = httpDriveClient({ url: url as string, token: (o) => tokens.admin(o) });
    drive = driveInFolder(admin, ROOT);
    socketDir = mkdtempSync(path.join(tmpdir(), "bwn-int-drive-"));
    socket = await startDriveSocket({
      socketPath: path.join(socketDir, "drive.sock"),
      driveUrl: url as string,
    });
    // No agent listener in this test: the relay binds a placeholder, which nothing answers on.
    const agentSocket = path.join(socketDir, "agent.sock");
    writeFileSync(agentSocket, "");
    const driveSocket = socket.path;
    h = new RuntimeHarness();
    await h.setup();
    const connection = new ThisMachineConnection({ docker, agentPort: () => 0 });
    isolation = new DockerIsolation({
      runnerId: async () => "test-docker-runner",
      connection,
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
      refOf: async (id) =>
        id === h.agentId ? ref : mounted.find((o) => o.ownerId === id)?.ownerRef,
      subnets: memoryWorkloadSubnets(),
      transport: { commOf: () => "claude", binOf: () => "claude" },
      log,
      drive: {
        tokens,
        generationOf: (id) => ownerDriveGeneration(h.store, id),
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
    await h.makeRuntime({
      runner: { id: "test-docker-runner", name: "this-machine-docker", connection, isolation },
      nextImage: BASE_IMAGE,
      spec: (a) => {
        hosts.acquire(a.id, a.id); // as `prepareStart` does
        return dockerSpec(a, BASE_IMAGE);
      },
    });
    ref = testRef(h.agentId);
    acl = new AclSync({ db: h.t.db, drive, log });
    ({ svc } = await makeAgentServiceHarness({ t: h.t, acl, runtime: () => h.rt }));
  }, 120_000);

  beforeEach(({ onTestFailed }) => {
    onTestFailed(() => {
      failed = true;
    });
  });

  afterAll(async () => {
    acl?.stop();
    await h?.close().catch(() => {});
    const owner = { ownerId: h?.agentId, ownerRef: ref };
    const byServer = { label: [`${LABEL_SERVER}=${serverId}`] };
    if (failed)
      for (const c of await dk.listContainers({ all: true, filters: byServer })) {
        const logs = await docker.logsTail(c.Id, 200).catch((e) => `(no logs: ${e})`);
        console.error(`--- ${c.Names.join(",")} (${c.State}: ${c.Status})\n${logs}`);
      }
    // First, while its containers and volumes still name it: this unmounts and deletes the share folder.
    await isolation?.remove(owner).catch(() => {});
    for (const o of mounted) await isolation?.remove(o).catch(() => {});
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
    for (const r of [ref, ...mounted.map((o) => o.ownerRef)])
      await admin?.removeFolder(`/agents/${r}`).catch(() => {});
    await admin?.removeFolder(ROOT).catch(() => {});
    await socket?.close();
    if (socketDir) rmSync(socketDir, { recursive: true, force: true });
  }, 180_000);

  test("what it saves while it stops arrives in its own folder, a project's and Everyone's, and then it is on no list", async () => {
    const id = h.agentId;
    const [project] = await h.t.sql`insert into projects (name, name_key, folder)
      values ('P', 'p', 'p') returning id`;
    await h.t.sql`insert into project_agents (project_id, agent_id) values (${project?.id}, ${id})`;
    // Its start needs its own folder at the drive's root too.
    await admin.setAcl(`/agents/${ref}`, [{ principal: `user:${subjectOf(id, 0)}`, write: true }]);
    await drive.setAcl(SHARED, []);
    await acl.attempt(orgChangeJobs(id, { reports: true, shared: true }));
    const folders = [agentFolder(ref), projectFolder("p"), EVERYONE];

    await h.send("hi");
    await vi.waitFor(() => expect(h.driver.starts).toHaveLength(1), { timeout: 120_000 });
    await h.answeredTurn();
    const [container] = await dk.listContainers({
      filters: { name: [`${PREFIX}-${sid6(serverId)}-${ref}`] },
    });
    const asAgent = (cmd: string) =>
      docker.execRun(container?.Id as string, {
        cmd: ["/bin/sh", "-c", cmd],
        user: AGENT_USER,
        env: ROOT_EXEC_ENV,
      });
    const inEach = (name: string, cmd: (at: string) => string) =>
      asAgent(folders.map((f) => cmd(`/home/agent/brownie${ROOT}${f}/${name}`)).join(" && "));
    /** A small and a large file in each folder. */
    const save = (name: string) =>
      inEach(name, (at) => `echo ${name} > ${at}.md && head -c 8000000 /dev/zero > ${at}.bin`);
    const saved = (name: string) =>
      Promise.all(
        folders.map(async (f) => [
          (await drive.read(`${f}/${name}.md`))?.body.toString(),
          (await drive.stat(`${f}/${name}.bin`))?.size,
        ]),
      );
    const ALL = (name: string) => folders.map(() => [`${name}\n`, 8_000_000]);
    expect((await save("before")).code).toBe(0);
    await expect.poll(() => saved("before"), { timeout: 15_000 }).toEqual(ALL("before"));

    const token = tokens.workload(id, 0);
    const mine = httpDriveClient({ url: url as string, token: async () => token });
    const status = (f: string) =>
      mine.write(`${ROOT}${f}/api.md`, Buffer.from("api")).then(
        () => 200,
        (e) => e.status as number,
      );
    expect(await Promise.all(folders.map(status))).toEqual([200, 200, 200]);

    const proc = h.driver.last;
    proc.holdStop = true;
    const archived = svc.archive(ref, { kind: "human", ref: testRef("u1"), handle: "or" });
    await vi.waitFor(() => expect(proc.stopped).toBe(true), { timeout: 10_000 });
    // A list written at the commit would apply within about a second.
    await new Promise((r) => setTimeout(r, 2000));
    const last = await save("last");
    // And a file that is still open when the container stops: the mount sends it only then.
    const open = await inEach(
      "open.md",
      (at) => `{ { echo open; sleep 100; } | dd of=${at} bs=5 > /dev/null 2>&1 & }`,
    );
    // Each is open and written before the stop goes on, as the mount itself has it.
    await expect
      .poll(async () => (await inEach("open.md", (at) => `cat ${at}`)).stdout, { timeout: 10_000 })
      .toBe("open\n".repeat(folders.length));
    const opened = () =>
      Promise.all(folders.map(async (f) => (await drive.read(`${f}/open.md`))?.body.toString()));
    const early = await opened();
    proc.releaseStop();
    await archived;
    expect([last.code, open.code]).toEqual([0, 0]);
    await expect.poll(() => saved("last"), { timeout: 15_000 }).toEqual(ALL("last"));
    expect(early).not.toContain("open\n");
    await expect.poll(opened, { timeout: 15_000 }).toEqual(folders.map(() => "open\n"));

    // Then its token, still valid for its hour, opens nothing any more.
    await expect
      .poll(() => Promise.all(folders.map(status)), { timeout: 20_000 })
      .toEqual([404, 404, 404]);
  }, 240_000);

  test("an archived project is closed in the running mounts of its agent, what that spawned and a Chief of Staff, and open in them again once restored", async () => {
    const [assigned, spawned, chief] = [randomUUID(), randomUUID(), randomUUID()];
    const chiefOwner = (await seedTestUser(h.t.db, "chief-owner")).id;
    const handle = (id: string) => `m-${id.slice(0, 8)}`;
    await insertAgent(h.t.sql, { id: assigned, handle: handle(assigned) });
    await insertAgent(h.t.sql, {
      id: spawned,
      handle: handle(spawned),
      kind: "ephemeral",
      reportsTo: assigned,
    });
    await insertAgent(h.t.sql, { id: chief, handle: handle(chief), reportsTo: chiefOwner });
    await h.t.sql`update agents set chief_of_staff = true where id = ${chief}`;
    const who = { assigned, spawned, chief };
    for (const id of Object.values(who)) {
      mounted.push({ ownerId: id, ownerRef: testRef(id) });
      // Its start needs its own folder at the drive's root too.
      await admin.setAcl(`/agents/${testRef(id)}`, [
        { principal: `user:${subjectOf(id, 0)}`, write: true },
      ]);
    }
    await drive.setAcl(SHARED, []);
    await acl.syncAll();
    const nothing = async () => {};
    const projects = new ProjectService({
      db: h.t.db,
      acl,
      drive,
      notes: {
        added: nothing,
        removed: nothing,
        changed: nothing,
        archived: nothing,
        restored: nothing,
      },
      deleting: () => undefined,
      writes: new ProjectWrites({}),
      log,
    });
    const creator = await seedTestUser(h.t.db, "or");
    const by = { kind: "human", ref: creator.ref, handle: "or" } as const;
    const { project } = await projects.create(by, { name: "Mounted", agentIds: [assigned] });
    const folder = projectFolder(project.folder);
    await drive.write(`${folder}/sub/plan.md`, Buffer.from("plan"));
    for (const id of Object.values(who))
      await drive.write(`${agentFolder(testRef(id))}/own.md`, Buffer.from("own"));

    const at = `/home/agent/brownie${ROOT}${folder}/sub`;
    /**
     * The names of what worked: a listing, a read, and a write of a new file, all in this folder. Every answered probe
     * ends with `end`.
     */
    const probe = (dir: string, file: string) =>
      `ls ${dir} >/dev/null 2>&1 && echo list; cat ${dir}/plan.md >/dev/null 2>&1 && echo read; ` +
      `{ echo x > ${dir}/${file}; } 2>/dev/null && echo write; echo end`;
    const ALL = ["list", "read", "write", "end"];
    const CLOSED = ["end"];
    /** An agent's own folder, which an archive of the project leaves as it was. */
    const OWN = ["list", "read", "end"];
    let n = 0;
    const agents = [];
    for (const [name, id] of Object.entries(who)) {
      hosts.acquire(id, id);
      const workload = await isolation.ensure(
        {
          ownerId: id,
          ownerRef: testRef(id),
          agentId: id,
          image: BASE_IMAGE,
          dockerInside: "off",
          env: {},
          driveToken: "",
        },
        new AbortController().signal,
      );
      const run = async (cmd: string) => {
        const { code, stdout } = await docker.execRun(workload.containerId as string, {
          cmd: ["/bin/sh", "-c", cmd],
          user: AGENT_USER,
          env: ROOT_EXEC_ENV,
        });
        const lines = stdout.split("\n").filter(Boolean);
        return code === 0 ? lines : [...lines, `exit ${code}`];
      };
      const own = `/home/agent/brownie${ROOT}${agentFolder(testRef(id))}`;
      const ownFolder = () =>
        run(
          `ls ${own} >/dev/null 2>&1 && echo list; cat ${own}/own.md >/dev/null 2>&1 && echo read; echo end`,
        );
      /** By the folder's exact path. */
      const byPath = (file = `${name}-${++n}`) => run(probe(at, file));
      /** By a shell that went into the folder before anything changed, and stays there. */
      const inside = () =>
        run(
          "rm -f /tmp/out; touch /tmp/ask; " +
            "for i in $(seq 100); do [ -e /tmp/out ] && break; sleep 0.1; done; cat /tmp/out",
        );
      await expect.poll(() => byPath(`before-${name}`), { timeout: 15_000 }).toEqual(ALL);
      await run(`cat > /tmp/held.sh <<'END'
cd ${at} || exit 1
i=0
while :; do
  if [ -e /tmp/ask ]; then
    rm /tmp/ask
    i=$((i+1))
    { ${probe(".", `held-${name}-$i`)}; } > /tmp/out.tmp
    mv /tmp/out.tmp /tmp/out
  fi
  sleep 0.1
done
END
sh /tmp/held.sh </dev/null >/dev/null 2>&1 &`);
      expect(await inside(), name).toEqual(ALL);
      await expect.poll(ownFolder, { timeout: 15_000, message: name }).toEqual(OWN);
      agents.push({ name, byPath, inside, ownFolder });
    }
    const files = async () => (await drive.list(`${folder}/sub`)).map((e) => e.name);
    for (const { name } of agents)
      await expect.poll(files, { timeout: 15_000 }).toContain(`before-${name}`);
    const sidecars = async () =>
      Promise.all(
        mounted.map(async (o) => {
          const [c] = await dk.listContainers({
            filters: { name: [`${PREFIX}-${sid6(serverId)}-mount-${o.ownerRef}`] },
          });
          return (await dk.getContainer(c?.Id as string).inspect()).State.StartedAt;
        }),
      );
    const mounts = await sidecars();

    await projects.archive(by, project.id);
    for (const { name, byPath, inside } of agents)
      await expect
        .poll(async () => [await inside(), await byPath()], { timeout: 20_000, message: name })
        .toEqual([CLOSED, CLOSED]);
    const everything = async () => (await drive.glob(folder, "**")).paths.sort();
    const atClose = await everything();
    expect(atClose).toContain(`${folder}/sub/plan.md`);
    // And it stays so, in a mount that still answers: nothing that is written now arrives.
    for (const { name, byPath, inside, ownFolder } of agents)
      expect([await inside(), await byPath(`archived-${name}`), await ownFolder()], name).toEqual([
        CLOSED,
        CLOSED,
        OWN,
      ]);
    await new Promise((r) => setTimeout(r, 5000));
    expect(await everything()).toEqual(atClose);

    await projects.restore(by, project.id);
    for (const { name, byPath, inside } of agents) {
      await expect
        .poll(() => byPath(`restored-${name}`), { timeout: 20_000, message: name })
        .toEqual(ALL);
      await expect.poll(inside, { timeout: 20_000, message: name }).toEqual(ALL);
      await expect.poll(files, { timeout: 15_000 }).toContain(`restored-${name}`);
    }
    expect(await sidecars()).toEqual(mounts);
  }, 300_000);
});
