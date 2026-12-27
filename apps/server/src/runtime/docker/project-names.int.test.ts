import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { projectFolderOf as folderOf } from "@brownie/shared";
import Docker from "dockerode";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { type AclEntry, httpDriveClient } from "../../drive/client.ts";
import { driveIssuer } from "../../drive/issuer.ts";
import { MOUNT_IMAGE } from "../../drive/mount-config.ts";
import { type DriveSocket, startDriveSocket } from "../../drive/socket-pipe.ts";
import { DriveTokens, subjectOf } from "../../drive/tokens.ts";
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
import { WorkspaceHosts } from "../workspace-host.ts";
import { dockerodeClient } from "./client.ts";

/**
 * Project folders in any script (projects spec §3.1): the server names them, a Docker agent lists, reads and writes
 * them. Against a real daemon and a real mindmount, with the gates, images and cleanup of `docker.int.test.ts`.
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
const ref = `it${randomBytes(4).toString("hex")}`;
const dk = new Docker();
const docker = dockerodeClient(dk);
const hosts = new WorkspaceHosts();
const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

let socket: DriveSocket | undefined;
let socketDir = "";
let isolation: DockerIsolation;
let tokens: DriveTokens;
let drive: ReturnType<typeof httpDriveClient>;
let workload: Workload;
/** A test failed: `afterAll` prints every container's logs before it removes them (CI keeps nothing else). */
let failed = false;

const owner = { ownerId, ownerRef: ref };
const spec: WorkloadSpec = {
  ...owner,
  agentId: ownerId,
  image: BASE_IMAGE,
  dockerInside: "off",
  env: {},
  driveToken: "",
};

/** A command in the agent container as the agent, collected. */
const asAgent = (cmd: string) =>
  docker.execRun(workload.containerId as string, {
    cmd: ["/bin/sh", "-c", cmd],
    user: AGENT_USER,
    env: ROOT_EXEC_ENV,
  });

const placeholder = (file: string) => {
  writeFileSync(file, "");
  return file;
};

describe.skipIf(!enabled)(
  "project folders in any script, from the server to a Docker agent",
  () => {
    beforeAll(async () => {
      tokens = new DriveTokens(driveIssuer(secret as string));
      drive = httpDriveClient({ url: url as string, token: () => tokens.admin() });
      // The agent's own folder, readable and writable by its workload token (generation 0).
      await drive.setAcl(`/agents/${ref}`, [
        { principal: `user:${subjectOf(ownerId, 0)}`, write: true },
      ]);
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
        refOf: async (id) => (id === ownerId ? ref : undefined),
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
      await isolation?.remove(owner).catch(() => {});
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
      await drive?.removeFolder(`/agents/${ref}`).catch(() => {});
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
    test("folder names in any script work from the server to the agent", async () => {
      hosts.acquire(ownerId, ownerId);
      const me: AclEntry[] = [{ principal: `user:${subjectOf(ownerId, 0)}`, write: true }];
      const base = `/shared/t-${ref}`;
      await drive.setAcl(base, []);
      for (const n of NAMES) {
        await drive.setAcl(`${base}/${folderOf(n)}`, me);
        await drive.write(`${base}/${folderOf(n)}/README.md`, Buffer.from(`# ${n}\n`));
      }
      await drive.setAcl(`${base}/скрытый`, []);
      workload = await isolation.ensure(spec, new AbortController().signal);
      const found = (
        await asAgent(`find / -maxdepth 6 -type d -name 't-${ref}' 2>/dev/null | head -1`)
      ).stdout.trim();
      expect(found).not.toBe("");
      // The instructions file, written through the drive and read by the agent, which then opens each path it reads.
      await drive.write(
        `/agents/${ref}/paths.txt`,
        Buffer.from(`${NAMES.map((n) => `${found}/${folderOf(n)}`).join("\n")}\n`),
      );
      const agents = found.replace(`/shared/t-${ref}`, `/agents/${ref}`);
      const listed = (await asAgent(`ls -1 --show-control-chars ${found}`)).stdout
        .trim()
        .split("\n")
        .sort();
      expect(listed).toEqual(NAMES.map((n) => folderOf(n)).sort());
      const opened = await asAgent(
        `while IFS= read -r p; do cat "$p/README.md" && echo hi > "$p/проба.txt" && cat "$p/проба.txt"; done < ${agents}/paths.txt`,
      );
      expect(opened.stdout).toBe(NAMES.map((n) => `# ${n}\nhi\n`).join(""));
      for (const n of NAMES)
        await expect
          .poll(
            async () => (await drive.read(`${base}/${folderOf(n)}/проба.txt`))?.body.toString(),
            { timeout: 5000 },
          )
          .toBe("hi\n");
      // The other encoding is another name to the drive: not found, and it can't be made beside it.
      const nfd = `${found}/${folderOf("Café Zoë").normalize("NFD")}`;
      const other = await asAgent(`cat "${nfd}/README.md" 2>&1; mkdir "${nfd}" 2>&1; true`);
      expect(other.stdout).toContain("No such file or directory");
      expect((await drive.list(base)).map((e) => e.name)).not.toContain(
        folderOf("Café Zoë").normalize("NFD"),
      );
      await asAgent(`echo x > "${nfd}/f"; sleep 3`);
      expect(
        await drive.stat(`${base}/${folderOf("Café Zoë").normalize("NFD")}/f`),
      ).toBeUndefined();
      const long = await asAgent(`cat "${found}/${"я".repeat(128)}" 2>&1; true`);
      expect(long.stdout).toContain("File name too long");
      // Taking one off its list closes it, for a non-Latin folder too.
      await drive.setAcl(`${base}/${folderOf(NAMES[0] as string)}`, []);
      await expect
        .poll(
          async () =>
            (await asAgent(`cat "${found}/${folderOf(NAMES[0] as string)}/README.md" 2>&1; true`))
              .stdout,
          { timeout: 5000 },
        )
        .toContain("No such file or directory");
      await drive.removeFolder(base);
    }, 240_000);
  },
);
