import { PassThrough } from "node:stream";
import type Docker from "dockerode";
import { expect, test } from "vitest";
import { dockerodeClient } from "./client.ts";

/** A dockerode stand-in with only the network calls `ensureNetwork` makes. */
function networkStub(o: { exists: boolean; createStatus?: number }) {
  const created: unknown[] = [];
  const stub = {
    getNetwork: () => ({
      inspect: async () => {
        if (!o.exists) throw Object.assign(new Error("no such network"), { statusCode: 404 });
        return {};
      },
    }),
    createNetwork: async (opts: unknown) => {
      created.push(opts);
      if (o.createStatus)
        throw Object.assign(new Error("create failed"), { statusCode: o.createStatus });
      return {};
    },
  };
  return { created, docker: stub as unknown as Docker };
}

test("ensureNetwork creates a missing network with CheckDuplicate and ICC off", async () => {
  const { created, docker } = networkStub({ exists: false });
  await dockerodeClient(docker).ensureNetwork("brownie-abc123-host-browsers", { iccOff: true });
  expect(created).toEqual([
    {
      Name: "brownie-abc123-host-browsers",
      Driver: "bridge",
      CheckDuplicate: true,
      Options: { "com.docker.network.bridge.enable_icc": "false" },
    },
  ]);
});

test("ensureNetwork leaves an existing network alone and treats a concurrent create (409) as done", async () => {
  const existing = networkStub({ exists: true });
  await dockerodeClient(existing.docker).ensureNetwork("n", { iccOff: true });
  expect(existing.created).toEqual([]);

  const raced = networkStub({ exists: false, createStatus: 409 });
  await expect(dockerodeClient(raced.docker).ensureNetwork("n", { iccOff: true })).resolves.toBe(
    undefined,
  );
});

/** A dockerode stand-in whose forced disconnect is refused with `refusal`, for a container on `networks` (or gone). */
function disconnectStub(o: {
  refusal: { statusCode?: number; message: string };
  networks: string[] | "gone" | "unreadable";
}) {
  const stub = {
    getNetwork: () => ({
      disconnect: async () => {
        throw Object.assign(new Error(o.refusal.message), { statusCode: o.refusal.statusCode });
      },
    }),
    getContainer: () => ({
      inspect: async () => {
        if (o.networks === "gone")
          throw Object.assign(new Error("No such container: c1"), { statusCode: 404 });
        if (o.networks === "unreadable") throw new Error("inspect failed");
        return {
          NetworkSettings: {
            Networks: Object.fromEntries(o.networks.map((n) => [n, { IPAddress: "" }])),
          },
        };
      },
    }),
  };
  return stub as unknown as Docker;
}

// The refusals of a real daemon (29.x) to a forced disconnect.
test.each([
  {
    of: "a running container that never joined the network",
    refusal: { statusCode: 500, message: "container c1 is not connected to network n" },
    networks: ["bridge"],
  },
  {
    of: "a stopped container that isn't on the network, or any container when the network is gone",
    refusal: { statusCode: 500, message: "container c1 is not connected to the network n" },
    networks: [],
  },
  {
    of: "a missing network",
    refusal: { statusCode: 404, message: "network n not found" },
    networks: ["bridge"],
  },
  {
    of: "a missing container",
    refusal: { statusCode: 404, message: "endpoint c1 not found" },
    networks: "gone" as const,
  },
  {
    of: "a container removed meanwhile",
    refusal: { statusCode: 500, message: "container c1 is not connected to network n" },
    networks: "gone" as const,
  },
])("networkDisconnect of $of is done", async ({ refusal, networks }) => {
  const docker = dockerodeClient(disconnectStub({ refusal, networks }));
  await expect(docker.networkDisconnect("c1", "n")).resolves.toBeUndefined();
});

test.each([
  {
    when: "the container is still on the network",
    refusal: { statusCode: 500, message: "failed to delete endpoint" },
    networks: ["bridge", "n"],
  },
  {
    when: "the container can't be read after it",
    refusal: { message: "connect ENOENT /var/run/docker.sock" },
    networks: "unreadable" as const,
  },
])("networkDisconnect throws Docker's error when $when", async ({ refusal, networks }) => {
  const docker = dockerodeClient(disconnectStub({ refusal, networks }));
  await expect(docker.networkDisconnect("c1", "n")).rejects.toThrow(refusal.message);
});

/**
 * A dockerode stand-in for `runToExit`: a container that exits with `code` and prints `out` on its attach stream, whose
 * logs are off (reading them fails, as with the `none` log driver) and whose removal fails with `removeStatus`. What
 * the caller wrote to stdin is in `stdin`.
 */
function helperStub(o: { code: number; out: string; removeStatus: number }) {
  const frame = (s: string) => {
    const body = Buffer.from(s);
    const head = Buffer.alloc(8);
    head[0] = 1;
    head.writeUInt32BE(body.length, 4);
    return Buffer.concat([head, body]);
  };
  const stdin: string[] = [];
  // The hijacked stream: what is written is the process's stdin, what is read its multiplexed stdout.
  const stream = new PassThrough();
  stream.end = ((chunk?: string) => {
    if (chunk) stdin.push(chunk);
    return stream;
  }) as typeof stream.end;
  const container = {
    attach: async () => stream,
    start: async () => {
      stream.push(frame(o.out));
      stream.push(null);
    },
    wait: async () => ({ StatusCode: o.code }),
    logs: async () => {
      throw Object.assign(new Error("configured logging driver does not support reading"), {
        statusCode: 501,
      });
    },
    remove: async () => {
      throw Object.assign(new Error("remove failed"), { statusCode: o.removeStatus });
    },
  };
  return { docker: { createContainer: async () => container } as unknown as Docker, stdin };
}

test("runToExit reads stdout from the attach stream, so a container without logs still answers", async () => {
  const h = helperStub({ code: 0, out: "answer\n", removeStatus: 404 });
  const r = await dockerodeClient(h.docker).runToExit({ Image: "i" }, 1000, { stdin: "secret\n" });
  expect(r).toEqual({ code: 0, stdout: "answer\n" });
  expect(h.stdin).toEqual(["secret\n"]);
});

test("runToExit keeps the helper's result when removing it fails, and reports the failure", async () => {
  const errors: unknown[] = [];
  const r = await dockerodeClient(
    helperStub({ code: 0, out: "42\t/d\n", removeStatus: 500 }).docker,
  ).runToExit({ Image: "i" }, 1000, { onRemoveError: (err) => errors.push(err) });
  expect(r).toEqual({ code: 0, stdout: "42\t/d\n" });
  expect(errors).toHaveLength(1);
});

test("runToExit treats a helper already gone (404) as removed", async () => {
  const errors: unknown[] = [];
  const r = await dockerodeClient(
    helperStub({ code: 0, out: "", removeStatus: 404 }).docker,
  ).runToExit({ Image: "i" }, 1000, { onRemoveError: (err) => errors.push(err) });
  expect(r).toEqual({ code: 0, stdout: "" });
  expect(errors).toEqual([]);
});

/** A dockerode stand-in for `runAttached`: the hijacked stream, and the container's calls recorded. */
function attachStub(o: { startError?: Error } = {}) {
  const frame = (type: 1 | 2, s: string) => {
    const body = Buffer.from(s);
    const head = Buffer.alloc(8);
    head[0] = type;
    head.writeUInt32BE(body.length, 4);
    return Buffer.concat([head, body]);
  };
  const calls: string[] = [];
  const stdin: string[] = [];
  const stream = new PassThrough();
  let exited!: (code: number) => void;
  const waited = new Promise<{ StatusCode: number }>((resolve) => {
    exited = (code) => resolve({ StatusCode: code });
  });
  stream.write = ((chunk: string | Buffer) => {
    stdin.push(chunk.toString());
    return true;
  }) as typeof stream.write;
  stream.end = (() => {
    calls.push("stdin-end");
    return stream;
  }) as typeof stream.end;
  const container = {
    id: "ctr-1",
    attach: async () => {
      calls.push("attach");
      return stream;
    },
    start: async () => {
      calls.push("start");
      if (o.startError) throw o.startError;
    },
    wait: () => waited,
    kill: async () => {
      calls.push("kill");
      stream.push(null);
      exited(137);
    },
    remove: async (r: unknown) => {
      calls.push(`remove ${JSON.stringify(r)}`);
    },
  };
  let created: unknown;
  const docker = {
    createContainer: async (opts: unknown) => {
      created = opts;
      calls.push("create");
      return container;
    },
  } as unknown as Docker;
  /** The process writes (split mid-frame, to check the demux) and exits. */
  const emit = (type: 1 | 2, s: string) => {
    const f = frame(type, s);
    stream.push(f.subarray(0, 5));
    stream.push(f.subarray(5));
  };
  const end = (code: number) => {
    stream.push(null);
    exited(code);
  };
  return { docker, calls, stdin, emit, end, created: () => created };
}

const text = async (r: AsyncIterable<Buffer | string>) => {
  let s = "";
  for await (const c of r) s += c.toString();
  return s;
};

test("runAttached attaches before the start and streams stdin, stdout and stderr apart", async () => {
  const h = attachStub();
  const run = await dockerodeClient(h.docker).runAttached({ Image: "i", Cmd: ["/bin/cat"] });
  expect(h.calls.slice(0, 3)).toEqual(["create", "attach", "start"]);
  expect(h.created()).toMatchObject({
    OpenStdin: true,
    StdinOnce: true,
    AttachStdin: true,
    Tty: false,
  });
  expect(run.id).toBe("ctr-1");
  run.stdin.write("line\n");
  run.closeStdin();
  expect(h.stdin).toEqual(["line\n"]);
  expect(h.calls).toContain("stdin-end");
  const out = text(run.stdout);
  const err = text(run.stderr);
  h.emit(1, "out-1\n");
  h.emit(2, "err-1\n");
  h.emit(1, "out-2\n");
  h.end(3);
  expect(await run.exit).toBe(3);
  expect(await out).toBe("out-1\nout-2\n");
  expect(await err).toBe("err-1\n");
  // The container is the caller's to remove (it reads files from it first).
  expect(h.calls.some((c) => c.startsWith("remove"))).toBe(false);
});

test("runAttached kills the container when its signal aborts, and exit resolves", async () => {
  const h = attachStub();
  const ac = new AbortController();
  const run = await dockerodeClient(h.docker).runAttached({ Image: "i" }, { signal: ac.signal });
  ac.abort();
  expect(await run.exit).toBe(137);
  expect(h.calls).toContain("kill");
});

test("runAttached with an aborted signal creates nothing", async () => {
  const h = attachStub();
  const ac = new AbortController();
  ac.abort(new Error("gone"));
  await expect(
    dockerodeClient(h.docker).runAttached({ Image: "i" }, { signal: ac.signal }),
  ).rejects.toThrow("gone");
  expect(h.calls).toEqual([]);
});

test("runAttached removes a container whose start fails", async () => {
  const h = attachStub({ startError: new Error("no such image") });
  await expect(dockerodeClient(h.docker).runAttached({ Image: "i" })).rejects.toThrow(
    "no such image",
  );
  expect(h.calls).toContain('remove {"force":true}');
});
