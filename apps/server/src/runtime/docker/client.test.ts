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
  await dockerodeClient(docker).ensureNetwork("brownie-browser", { iccOff: true });
  expect(created).toEqual([
    {
      Name: "brownie-browser",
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
