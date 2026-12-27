import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { parseAdminMountArgs, runAdminMount } from "./admin-mount.ts";
import { driveIssuer } from "./issuer.ts";
import { DriveTokens } from "./tokens.ts";

/**
 * A fake `mindmount`: records its arguments, then the token file's text and mode, and serves until SIGTERM (or exits
 * with `exit` at once).
 */
function fakeMount(o: { exit?: number } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "bwn-adm-"));
  const bin = path.join(dir, "mindmount");
  writeFileSync(
    bin,
    `#!/bin/sh
printf '%s\\n' "$@" > "${dir}/args"
while [ $# -gt 0 ]; do [ "$1" = --token-file ] && f="$2"; shift; done
ls -l "$f" | cut -c1-10 > "${dir}/mode"
# Renamed into place: the test reads "token" at any moment, and a redirect empties its target before cat writes.
copy() { cat "$f" > "${dir}/token.tmp" && mv "${dir}/token.tmp" "${dir}/token"; }
copy
ps -o pgid= -p $$ > "${dir}/pgid"
touch "${dir}/ready"
${o.exit === undefined ? `trap 'exit 0' TERM\nwhile kill -0 $PPID 2>/dev/null; do copy; sleep 0.05; done` : `exit ${o.exit}`}
`,
    { mode: 0o755 },
  );
  const read = (name: string) => readFileSync(path.join(dir, name), "utf8").trim();
  const args = () => read("args").split("\n");
  return {
    dir,
    bin,
    read,
    args,
    tokenFile: () => args()[args().indexOf("--token-file") + 1] as string,
    ready: () =>
      expect.poll(() => existsSync(path.join(dir, "ready")), { timeout: 15_000 }).toBe(true),
  };
}

const tokens = new DriveTokens(driveIssuer("a".repeat(44)));

function start(
  mm: ReturnType<typeof fakeMount>,
  o: Partial<Parameters<typeof runAdminMount>[0]> = {},
) {
  const stop = new AbortController();
  const done = runAdminMount({
    mountPoint: path.join(mm.dir, "mnt"),
    write: false,
    url: "http://drive:7070",
    mindmountBin: mm.bin,
    tokens,
    home: mm.dir,
    env: {},
    signal: stop.signal,
    ...o,
  });
  return { done, stop };
}

describe("runAdminMount", () => {
  test("mounts the whole drive read-only with an admin token in an owner-only file", async () => {
    const mm = fakeMount();
    const { done, stop } = start(mm);
    await mm.ready();
    expect(mm.args().slice(0, 4)).toEqual([
      "mount",
      path.join(mm.dir, "mnt"),
      "--server",
      "http://drive:7070",
    ]);
    expect(mm.args()).toContain("--read-only");
    expect(mm.read("mode")).toBe("-rw-------");
    const claims = JSON.parse(
      Buffer.from(mm.read("token").split(".")[1] as string, "base64url").toString(),
    );
    expect(claims.scope).toBe("fs:admin");
    stop.abort();
    await done;
  });

  test("a writable mount is not passed --read-only", async () => {
    const mm = fakeMount();
    const { done, stop } = start(mm, { write: true });
    await mm.ready();
    expect(mm.args()).not.toContain("--read-only");
    stop.abort();
    await done;
  });

  test("stopping ends the mount and removes the token file", async () => {
    const mm = fakeMount();
    const { done, stop } = start(mm);
    await mm.ready();
    stop.abort();
    expect(await done).toBe(0);
    expect(existsSync(mm.tokenFile())).toBe(false);
  });

  // Ctrl-C signals the terminal's whole group, and mindmount force-quits on a second signal.
  test("the mount runs outside this process's group, so only the stop reaches it", async () => {
    const mm = fakeMount();
    const { done, stop } = start(mm);
    await mm.ready();
    const own = execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)]).toString();
    expect(Number(mm.read("pgid"))).not.toBe(Number(own));
    stop.abort();
    await done;
  });

  test("a renewed token reaches the running mount", async () => {
    const mm = fakeMount();
    let minted = 0;
    const { done, stop } = start(mm, {
      tokens: { admin: async () => `token-${++minted}` },
      refreshMs: 20,
    });
    await mm.ready();
    await expect
      .poll(() => Number(mm.read("token").split("-")[1]), { timeout: 15_000 })
      .toBeGreaterThan(1);
    stop.abort();
    await done;
  });

  test("a mount that fails returns its exit code and leaves no token", async () => {
    const mm = fakeMount({ exit: 3 });
    expect(await start(mm).done).toBe(3);
    expect(existsSync(mm.tokenFile())).toBe(false);
  });

  test("a missing mindmount is refused by name", async () => {
    const mm = fakeMount();
    await expect(start(mm, { mindmountBin: path.join(mm.dir, "absent") }).done).rejects.toThrow(
      /Couldn't run .*absent.*BROWNIE_MINDMOUNT_BIN/,
    );
  });
});

describe("parseAdminMountArgs", () => {
  test.each([
    [[], { mountPoint: "/home/u/brownie-admin", write: false }],
    [["/tmp/d"], { mountPoint: "/tmp/d", write: false }],
    [["--write", "/tmp/d"], { mountPoint: "/tmp/d", write: true }],
  ])("%j", (args, expected) => {
    expect(parseAdminMountArgs(args, "/home/u")).toEqual(expected);
  });

  test.each([[["--writ"]], [["/a", "/b"]]])("%j is refused with the usage", (args) => {
    expect(() => parseAdminMountArgs(args, "/home/u")).toThrow(/Usage: pnpm drive-mount/);
  });
});
