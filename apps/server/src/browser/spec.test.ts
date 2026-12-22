import { afterEach, describe, expect, test, vi } from "vitest";
import { browserCreateOptions } from "./spec.ts";

const base = {
  owner: { serverId: "server-1", runnerId: "runner-1" },
  agentId: "agent-1",
  network: "brownie-abc123-net-ref1",
  publish: false,
  imageId: "sha256:aaa",
  storage: {
    profile: "brownie-abc123-browser-ref1",
    files: { kind: "folder" as const, path: "/home/u/brownie/ref1" },
  },
  uid: 1000,
  gid: 1001,
  tz: "Europe/Berlin",
  lang: "en_US.UTF-8",
};

afterEach(() => {
  vi.doUnmock("./seccomp.ts");
  vi.resetModules();
});

describe("browserCreateOptions", () => {
  const mountsOf = (o: ReturnType<typeof browserCreateOptions>["options"]) =>
    (o.HostConfig?.Mounts ?? []).map((m) => ({
      type: m.Type,
      s: m.Source,
      t: m.Target,
      ro: m.ReadOnly ?? false,
    }));

  test("a Host agent's browser binds its drive folder read-only at its own path, with the downloads folder read-write, and keeps the profile in its volume", () => {
    const { options } = browserCreateOptions(base);
    expect(mountsOf(options)).toEqual([
      { type: "volume", s: "brownie-abc123-browser-ref1", t: "/profile", ro: false },
      { type: "bind", s: "/home/u/brownie/ref1", t: "/home/u/brownie/ref1", ro: true },
      {
        type: "bind",
        s: "/home/u/brownie/ref1/downloads",
        t: "/home/u/brownie/ref1/downloads",
        ro: false,
      },
    ]);
    expect(options.HostConfig?.Binds ?? []).toEqual([]);
  });

  test("its token, proxy.conf and TLS key live in a tmpfs of its own user, never a bind", () => {
    const { options } = browserCreateOptions(base);
    expect(options.HostConfig?.Tmpfs).toEqual({
      "/run/browser": "rw,nosuid,nodev,noexec,size=1m,mode=0700,uid=1000,gid=1001",
    });
    expect(options.HostConfig?.Mounts?.some((m) => m.Target.startsWith("/run/browser"))).toBe(
      false,
    );
  });

  test("a Docker agent's browser sees its home read-only and its downloads read-write", () => {
    const { options } = browserCreateOptions({
      ...base,
      storage: {
        profile: "brownie-abc123-browser-ref1",
        files: {
          kind: "volumes",
          home: "brownie-abc123-home-ref1",
          downloads: "brownie-abc123-downloads-ref1",
        },
      },
    });
    expect(mountsOf(options)).toEqual([
      { type: "volume", s: "brownie-abc123-browser-ref1", t: "/profile", ro: false },
      { type: "volume", s: "brownie-abc123-home-ref1", t: "/home/agent", ro: true },
      { type: "volume", s: "brownie-abc123-downloads-ref1", t: "/home/agent/downloads", ro: false },
    ]);
  });

  test("it runs as uid:gid with CapDrop ALL, no-new-privileges and the chromium seccomp JSON", () => {
    const { options } = browserCreateOptions(base);
    const h = options.HostConfig;
    expect(options.User).toBe("1000:1001");
    expect(options.Image).toBe("sha256:aaa");
    expect(h?.CapDrop).toEqual(["ALL"]);
    expect(h?.ShmSize).toBe(1024 ** 3);
    expect(h?.SecurityOpt).toContain("no-new-privileges");
    const sec = h?.SecurityOpt?.find((s: string) => s.startsWith("seccomp="));
    const profile = JSON.parse((sec as string).slice("seccomp=".length));
    const names = profile.syscalls.flatMap((s: { names: string[] }) => s.names);
    expect(names).toEqual(expect.arrayContaining(["unshare", "setns", "clone3"]));
    expect(options.Env).toEqual(
      expect.arrayContaining(["TZ=Europe/Berlin", "LANG=en_US.UTF-8", "HOME=/tmp/home"]),
    );
  });

  test("an agent's browser sits on the agent's own network with no published port, named for its profile", () => {
    const { options } = browserCreateOptions(base);
    expect(options.name).toBe("brownie-abc123-browser-ref1");
    expect(options.HostConfig?.NetworkMode).toBe("brownie-abc123-net-ref1");
    expect(options.HostConfig?.PortBindings).toBeUndefined();
  });

  test("where it must be published, 9410 is published on 127.0.0.1 only, at a random host port", () => {
    const { options } = browserCreateOptions({ ...base, publish: true });
    expect(options.HostConfig?.PortBindings).toEqual({
      "9410/tcp": [{ HostIp: "127.0.0.1", HostPort: "0" }],
    });
  });

  test("the spec hash changes with the image id, the proxy type, the time zone, the language and the seccomp profile, and not with the token or the proxy password", () => {
    const h = (o: Partial<typeof base> & { proxy?: { type: "http" | "socks5" } }) =>
      browserCreateOptions({ ...base, ...o }).specHash;
    const ref = h({});
    expect(h({})).toBe(ref);
    expect(h({ imageId: "sha256:bbb" })).not.toBe(ref);
    expect(h({ proxy: { type: "http" } })).not.toBe(ref);
    expect(h({ proxy: { type: "socks5" } })).not.toBe(h({ proxy: { type: "http" } }));
    // the whole spec is hashed: a time zone or language change reaches an existing container too
    expect(h({ tz: "Asia/Tokyo" })).not.toBe(ref);
    expect(h({ lang: "de_DE.UTF-8" })).not.toBe(ref);
    // a token or password is not an input at all: extra fields don't move the hash
    const withSecrets = { ...base, token: "t1", proxy: { type: "http", password: "p1" } };
    const withOther = { ...base, token: "t2", proxy: { type: "http", password: "p2" } };
    expect(browserCreateOptions(withSecrets as never).specHash).toBe(
      browserCreateOptions(withOther as never).specHash,
    );
    const a = browserCreateOptions(base);
    expect(a.options.Labels?.["io.brownie.spec-hash"]).toBe(a.specHash);
  });

  test("the seccomp profile feeds the spec hash", async () => {
    const hashWith = async (seccompHash: string) => {
      vi.resetModules();
      vi.doMock("./seccomp.ts", () => ({ SECCOMP_PROFILE: "{}", seccompHash }));
      const mod = await import("./spec.ts");
      return mod.browserCreateOptions(base).specHash;
    };
    const one = await hashWith("a".repeat(64));
    expect(await hashWith("a".repeat(64))).toBe(one);
    expect(await hashWith("b".repeat(64))).not.toBe(one);
  });

  test("BROWSER_PROXY=1 only with a proxy", () => {
    const without = browserCreateOptions(base).options.Env ?? [];
    const withP = browserCreateOptions({ ...base, proxy: { type: "http" } }).options.Env ?? [];
    expect(without.some((e) => e.startsWith("BROWSER_PROXY"))).toBe(false);
    expect(withP).toContain("BROWSER_PROXY=1");
  });

  test("no label is io.brownie.agent-id or io.brownie.workload-of; the server and the runner are", () => {
    const labels = browserCreateOptions(base).options.Labels ?? {};
    expect(labels).not.toHaveProperty("io.brownie.agent-id");
    expect(labels).not.toHaveProperty("io.brownie.workload-of");
    expect(labels["io.brownie.browser-of"]).toBe("agent-1");
    expect(labels["io.brownie.image-id"]).toBe("sha256:aaa");
    expect(labels["io.brownie.server"]).toBe("server-1");
    expect(labels["io.brownie.runner"]).toBe("runner-1");
  });

  test("the server and runner labels never move the spec hash", () => {
    const other = { serverId: "server-2", runnerId: "runner-2" };
    expect(browserCreateOptions({ ...base, owner: other }).specHash).toBe(
      browserCreateOptions(base).specHash,
    );
  });
});
