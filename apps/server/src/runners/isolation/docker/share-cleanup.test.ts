import { expect, test } from "vitest";
import { FakeDockerClient, TEST_SERVER_ID } from "../../../runtime/docker/testing/fake-docker.ts";
import { workloadNames } from "./container-spec.ts";
import { cleanupShare, cleanupSpec, SHARE_CLEANUP } from "./share-cleanup.ts";

const names = workloadNames({ sid6: "abc123", ref: "p3dh8vcn" });

test("the cleanup script never crosses into another file system", async () => {
  const docker = new FakeDockerClient();
  await cleanupShare(docker, {
    imageId: "sha256:mm",
    names,
    ref: "p3dh8vcn",
    serverId: TEST_SERVER_ID,
  });
  const run = docker.calls.find((c) => c.op === "runToExit")?.args[0];
  expect(run).toEqual(
    cleanupSpec({ imageId: "sha256:mm", names, ref: "p3dh8vcn", serverId: TEST_SERVER_ID }),
  );
  // The exact argv: the script by absolute paths, the ref as its one argument.
  expect(run).toMatchObject({
    Entrypoint: [
      "/bin/sh",
      "-c",
      [
        "set -eu",
        'case "$1" in ""|*/*|.|..) exit 2 ;; esac',
        'd="/share/$1"',
        `/usr/bin/awk -v d="$d" '$5 == d || index($5, d "/") == 1 { print $5 }' /proc/self/mountinfo | /usr/bin/sort -r | while read -r m; do /usr/bin/umount -l -c "$m"; done`,
        '/bin/rm -rf --one-file-system -- "$d"',
      ].join("\n"),
      "sh",
    ],
    Cmd: ["p3dh8vcn"],
  });
  // The unmounts come first; the delete is the last line, and it stays on the share folder's own file system.
  expect(SHARE_CLEANUP.split("\n").at(-1)).toBe('/bin/rm -rf --one-file-system -- "$d"');
});

test("the cleanup helper is root with only the unmount and file-access capabilities, offline, binding the share parent", () => {
  const spec = cleanupSpec({
    imageId: "sha256:mm",
    names,
    ref: "p3dh8vcn",
    serverId: TEST_SERVER_ID,
  });
  expect(spec).toMatchObject({
    Image: "sha256:mm",
    User: "0:0",
    Env: ["PATH=/usr/sbin:/usr/bin:/sbin:/bin"],
    Labels: { "io.brownie.server": TEST_SERVER_ID },
    HostConfig: {
      CapDrop: ["ALL"],
      CapAdd: ["SYS_ADMIN", "DAC_OVERRIDE"],
      SecurityOpt: ["apparmor:unconfined"],
      NetworkMode: "none",
      Binds: ["/var/lib/docker/brownie-share/abc123:/share:rshared"],
    },
  });
  expect(spec.HostConfig?.Privileged).toBeUndefined();
});

test("a ref that could leave the share folder never reaches Docker, and a failed helper throws", async () => {
  const docker = new FakeDockerClient();
  for (const ref of ["", "..", "a/b", "../x"])
    await expect(
      cleanupShare(docker, { imageId: "sha256:mm", names, ref, serverId: TEST_SERVER_ID }),
    ).rejects.toThrow(/can't name a share folder/);
  expect(docker.ops()).not.toContain("runToExit");

  docker.helperRun = () => ({ code: 1 });
  await expect(
    cleanupShare(docker, {
      imageId: "sha256:mm",
      names,
      ref: "p3dh8vcn",
      serverId: TEST_SERVER_ID,
    }),
  ).rejects.toThrow(/failed \(exit 1\)/);
});
