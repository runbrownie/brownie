import { createHash } from "node:crypto";
import {
  AGENT_HOME,
  DOWNLOADS_TARGET,
  LABEL_IMAGE_ID,
  LABEL_RUNNER,
  LABEL_SERVER,
  LABEL_SPEC_HASH,
  stableJson,
} from "../runners/isolation/docker/container-spec.ts";
import type { BrowserOwner } from "../runners/types.ts";
import type { ContainerCreateOptions } from "../runtime/docker/client.ts";
import { BROWSER_SECRETS_DIR } from "./forwarder-secrets.ts";
import { SECCOMP_PROFILE, seccompHash } from "./seccomp.ts";

export const LABEL_BROWSER_OF = "io.brownie.browser-of";
/** The forwarder's port inside the container. */
export const FORWARDER_PORT = 9410;
export const BROWSER_PORT = `${FORWARDER_PORT}/tcp` as const;

/** The server and runner labels every browser container and profile volume carries (runners spec §11). */
export const browserOwnerLabels = (o: BrowserOwner): Record<string, string> => ({
  [LABEL_SERVER]: o.serverId,
  [LABEL_RUNNER]: o.runnerId,
});

/**
 * A container's or volume's labels name an agent's browser (a non-empty `browser-of`) of this server and this runner:
 * the one test every browser remove and listing makes, so another server's, or a former runner's of the same name
 * on the same Docker, is never touched.
 */
export const isBrowserOf = (labels: Record<string, string>, o: BrowserOwner): boolean =>
  Boolean(labels[LABEL_BROWSER_OF]) &&
  labels[LABEL_SERVER] === o.serverId &&
  labels[LABEL_RUNNER] === o.runnerId;

/**
 * Where the browser's files live (spec §11). The profile is always a volume. A Docker agent's browser sees the home
 * volume read-only and the downloads volume read-write; a Host agent's sees the drive folder read-only at its own path,
 * with its `downloads` read-write.
 */
export type BrowserStorage = {
  /** The profile volume, `brownie-<sid6>-browser-<ref>`. */
  profile: string;
  files: { kind: "volumes"; home: string; downloads: string } | { kind: "folder"; path: string };
};

/** Where Chromium saves downloads, as the browser container sees the path. */
export const downloadsDirOf = (files: BrowserStorage["files"]): string =>
  files.kind === "volumes" ? DOWNLOADS_TARGET : `${files.path}/downloads`;

/**
 * The browser container (spec §4.4; runners spec §11), named for its profile volume (`brownie-<sid6>-browser-<ref>`):
 * on `network` (a Docker agent's own network), with 9410 published on 127.0.0.1 at a random host port only when
 * `publish` (macOS, where a container's address can't be reached from the host, and this machine's Host). Labels never
 * include the agent-id label, so agent reconcile ignores it, nor the workload-of label, so the workload's reconcile
 * never takes it for a sidecar; they carry the server and the runner (`isBrowserOf`). Its token, proxy config and TLS
 * key live in a tmpfs of its own user, filled after the start by `provisionForwarder`: nothing of them is bound from a
 * disk, of the server or the runner.
 */
export function browserCreateOptions(i: {
  agentId: string;
  /** The server and runner, its labels (identity: never in the spec hash). */
  owner: BrowserOwner;
  network: string;
  publish: boolean;
  imageId: string;
  storage: BrowserStorage;
  uid: number;
  gid: number;
  tz: string;
  lang: string;
  proxy?: { type: "http" | "socks5" };
}): { options: ContainerCreateOptions; specHash: string } {
  const user = `${i.uid}:${i.gid}`;
  const { files } = i.storage;
  const fileMounts =
    files.kind === "volumes"
      ? [
          { Type: "volume" as const, Source: files.home, Target: AGENT_HOME, ReadOnly: true },
          {
            Type: "volume" as const,
            Source: files.downloads,
            Target: DOWNLOADS_TARGET,
            ReadOnly: false,
          },
        ]
      : [
          { Type: "bind" as const, Source: files.path, Target: files.path, ReadOnly: true },
          {
            Type: "bind" as const,
            Source: downloadsDirOf(files),
            Target: downloadsDirOf(files),
            ReadOnly: false,
          },
        ];
  const mounts = [
    { Type: "volume" as const, Source: i.storage.profile, Target: "/profile", ReadOnly: false },
    ...fileMounts,
  ];
  const env = [`TZ=${i.tz}`, `LANG=${i.lang}`, "HOME=/tmp/home"];
  if (i.proxy) env.push("BROWSER_PROXY=1");
  const spec = {
    Image: i.imageId,
    User: user,
    Env: env,
    ExposedPorts: { [BROWSER_PORT]: {} },
    HostConfig: {
      NetworkMode: i.network,
      ...(i.publish
        ? { PortBindings: { [BROWSER_PORT]: [{ HostIp: "127.0.0.1", HostPort: "0" }] } }
        : {}),
      ShmSize: 1024 ** 3,
      Tmpfs: {
        [BROWSER_SECRETS_DIR]: `rw,nosuid,nodev,noexec,size=1m,mode=0700,uid=${i.uid},gid=${i.gid}`,
      },
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges", `seccomp=${SECCOMP_PROFILE}`],
      Mounts: mounts,
    },
  } satisfies ContainerCreateOptions;
  // Every option the container runs with (the name and labels are identity), the seccomp profile and the proxy type.
  // The token changes every start and the proxy password is in proxy.conf (both written at the start): neither is hashed.
  const specHash = createHash("sha256")
    .update(stableJson({ spec, seccomp: seccompHash, proxy: i.proxy ? i.proxy.type : null }))
    .digest("hex");
  return {
    specHash,
    options: {
      name: i.storage.profile,
      ...spec,
      Labels: {
        ...browserOwnerLabels(i.owner),
        [LABEL_BROWSER_OF]: i.agentId,
        [LABEL_SPEC_HASH]: specHash,
        [LABEL_IMAGE_ID]: i.imageId,
      },
    },
  };
}
