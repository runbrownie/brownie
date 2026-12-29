import { randomUUID } from "node:crypto";
import Docker from "dockerode";
import { MOUNT_IMAGE } from "../mount-config.ts";

/** A mount of the drive in a container of its own, on the host's network, as an agent's container has one. */
export async function startMount(o: { url: string; token: string }): Promise<{
  /** Runs a command there, with this folder of the drive as its working folder. */
  sh(folder: string, command: string): Promise<void>;
  /** Unmounts it and removes the container. */
  stop(): Promise<void>;
}> {
  const prefix = process.env.BROWNIE_CONTAINER_PREFIX ?? "bwn-int";
  const container = await new Docker().createContainer({
    name: `${prefix}-history-mount-${randomUUID().slice(0, 8)}`,
    Image: MOUNT_IMAGE,
    User: "0:0",
    Entrypoint: ["/usr/local/bin/mindmount"],
    Cmd: ["mount", "/mnt/drive", "--server", o.url],
    Env: [`MINDMOUNT_TOKEN=${o.token}`],
    HostConfig: {
      Devices: [
        { PathOnHost: "/dev/fuse", PathInContainer: "/dev/fuse", CgroupPermissions: "rwm" },
      ],
      CapAdd: ["SYS_ADMIN"],
      SecurityOpt: ["apparmor:unconfined"],
      NetworkMode: "host",
    },
  });
  const stop = async () => {
    // A stop unmounts it.
    await container.stop().catch(() => {});
    await container.remove({ force: true }).catch(() => {});
  };
  try {
    await container.start();
  } catch (e) {
    await stop();
    throw e;
  }
  return {
    async sh(folder, command) {
      const exec = await container.exec({
        Cmd: ["/bin/sh", "-ec", `cd "/mnt/drive${folder}"\n${command}`],
        AttachStdout: true,
        AttachStderr: true,
      });
      const output: Buffer[] = [];
      const stream = await exec.start({});
      stream.on("data", (chunk: Buffer) => output.push(chunk));
      await new Promise((resolve) => stream.on("end", resolve));
      const { ExitCode } = await exec.inspect();
      if (ExitCode !== 0) throw new Error(`${command}: ${Buffer.concat(output).toString()}`);
    },
    stop,
  };
}
