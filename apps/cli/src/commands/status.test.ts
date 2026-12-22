import { expect, test } from "vitest";
import { run } from "../commands.ts";

function io(fetchImpl: typeof fetch) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      out: (s: string) => out.push(s),
      err: (s: string) => err.push(s),
      ask: async () => "",
      askHidden: async () => "",
      env: { BROWNIE_URL: "http://brownie:7000", XDG_CONFIG_HOME: "/nonexistent-bwn-test" },
      fetch: fetchImpl,
    },
  };
}

const answers = (serverId: string) =>
  (async () => Response.json({ version: "1.0.0", serverId })) as unknown as typeof fetch;

test("bwn status --server-id exits 0 naming the server when the server's id matches", async () => {
  const h = io(answers("srv-1"));
  expect(await run(["status", "--server-id", "srv-1"], h.io)).toBe(0);
  expect(h.out).toEqual(["ok srv-1"]);
  expect(h.err).toEqual([]);
});

test("bwn status ignores a flag it doesn't know and prints the status", async () => {
  const h = io((async () =>
    Response.json({ version: "1.0.0", db: "ok" })) as unknown as typeof fetch);
  expect(await run(["status", "--verbose"], h.io)).toBe(0);
  expect(h.out).toContain("Server version: 1.0.0");
});

test("bwn status --server-id exits 2 on a mismatch", async () => {
  const h = io(answers("srv-2"));
  expect(await run(["status", "--server-id", "srv-1"], h.io)).toBe(2);
  expect(h.err.join("")).toBe("This runner reaches a different Brownie server");
  expect(h.out).toEqual([]);
});

test("bwn status --server-id exits 1 when the server can't be reached", async () => {
  const h = io((async () => {
    throw new Error("connect refused");
  }) as unknown as typeof fetch);
  expect(await run(["status", "--server-id", "srv-1"], h.io)).toBe(1);
  expect(h.err.join("")).toBe("This runner can't reach Brownie");
});

test("bwn status --server-id exits 1 when the answer has no server id", async () => {
  const h = io((async () => Response.json({ version: "1.0.0" })) as unknown as typeof fetch);
  expect(await run(["status", "--server-id", "srv-1"], h.io)).toBe(1);
  expect(h.err.join("")).toBe("This runner can't reach Brownie");
});
