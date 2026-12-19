import { createHash } from "node:crypto";
import {
  AGENT_HOME,
  DOWNLOADS_TARGET,
  LABEL_IMAGE_ID,
  LABEL_SPEC_HASH,
  stableJson,
} from "../runners/isolation/docker/container-spec.ts";
import type { ContainerCreateOptions } from "../runtime/docker/client.ts";
import { SECCOMP_PROFILE, seccompHash } from "./seccomp.ts";

export const BROWSER_NETWORK = "brownie-browser";
export const browserContainerName = (ref: string) => `brownie-browser-${ref}`;
export const LABEL_BROWSER_OF = "io.brownie.browser-of";
/** The forwarder's port inside the container. */
export const BROWSER_PORT = "9410/tcp";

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

/** The browser container (spec §4.4). Labels never include the agent-id label, so agent reconcile ignores it. */
export function browserCreateOptions(i: {
  ref: string;
  agentId: string;
  imageId: string;
  storage: BrowserStorage;
  runDir: string;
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
    { Type: "bind" as const, Source: i.runDir, Target: "/run/browser", ReadOnly: true },
  ];
  const portBindings = { [BROWSER_PORT]: [{ HostIp: "127.0.0.1", HostPort: "0" }] };
  const env = [`TZ=${i.tz}`, `LANG=${i.lang}`, "HOME=/tmp/home"];
  if (i.proxy) env.push("BROWSER_PROXY=1");
  const spec = {
    Image: i.imageId,
    User: user,
    Env: env,
    ExposedPorts: { [BROWSER_PORT]: {} },
    HostConfig: {
      NetworkMode: BROWSER_NETWORK,
      PortBindings: portBindings,
      ShmSize: 1024 ** 3,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges", `seccomp=${SECCOMP_PROFILE}`],
      Mounts: mounts,
    },
  } satisfies ContainerCreateOptions;
  // Every option the container runs with (the name and labels are identity), the seccomp profile and the proxy type.
  // The token changes every start and the proxy password is in proxy.conf: neither is hashed.
  const specHash = createHash("sha256")
    .update(stableJson({ spec, seccomp: seccompHash, proxy: i.proxy ? i.proxy.type : null }))
    .digest("hex");
  return {
    specHash,
    options: {
      name: browserContainerName(i.ref),
      ...spec,
      Labels: {
        [LABEL_BROWSER_OF]: i.agentId,
        [LABEL_SPEC_HASH]: specHash,
        [LABEL_IMAGE_ID]: i.imageId,
      },
    },
  };
}
