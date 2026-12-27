import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { DriveError } from "../../../drive/client.ts";
import { agyAccountFolder, agyAccountTokenFile } from "../../../drive/layout.ts";
import { createFakeDrive } from "../../../drive/testing/fake-drive.ts";
import { AGY_LOGIN_ENV } from "./pty.ts";
import {
  AGY_STATUS_SCRIPT,
  type AgyStatusRun,
  agyStatusCheck,
  hostAgyStatusRun,
  readStatusOutput,
} from "./status.ts";

// Spec §8, §16 S3. The fake agy only (`fake-agy-login.mjs`): never a real `agy login --status`. Synthetic token bytes.
const FAKE = fileURLToPath(
  new URL("../../../../../../packages/harness/testing/fake-agy-login.mjs", import.meta.url),
);
const parent = mkdtempSync(path.join(tmpdir(), "bwn-agy-status-test-"));
const scripts = mkdtempSync(path.join(tmpdir(), "bwn-agy-status-bin-"));
afterAll(async () => {
  await rm(parent, { recursive: true, force: true });
  await rm(scripts, { recursive: true, force: true });
});

const KEY = "0123456789abcdef";
const FILE = agyAccountTokenFile(KEY);
const GOOD = Buffer.from('{"fake":"agy-token"}\n');
const REVOKED = Buffer.from('{"fake":"agy-token-revoked"}\n');
const ROTATE = Buffer.from('{"fake":"agy-token-rotate"}\n');
const ROTATED = Buffer.from('{"fake":"agy-token-rotated"}\n');

function capture() {
  const lines: { o: object; msg: string }[] = [];
  const push = (o: object, msg: string) => void lines.push({ o, msg });
  return { lines, log: { info: push, warn: push }, text: () => JSON.stringify(lines) };
}

async function setup(bytes: Buffer | undefined) {
  const drive = createFakeDrive();
  if (bytes) await drive.write(FILE, bytes);
  const write = vi.spyOn(drive, "write");
  const cap = capture();
  return { drive, write, cap };
}

const host = () => hostAgyStatusRun({ bin: FAKE, parent });

describe("agyStatusCheck with the host's fake agy", () => {
  it("exit 0 → ok, exit 1 → lost", async () => {
    const a = await setup(GOOD);
    expect((await agyStatusCheck({ drive: a.drive, run: host, log: a.cap.log })(KEY)).status).toBe(
      "ok",
    );
    const b = await setup(REVOKED);
    expect((await agyStatusCheck({ drive: b.drive, run: host, log: b.cap.log })(KEY)).status).toBe(
      "lost",
    );
  });

  it("the copied token is removed after the check", async () => {
    const a = await setup(GOOD);
    await agyStatusCheck({ drive: a.drive, run: host, log: a.cap.log })(KEY);
    const b = await setup(REVOKED);
    await agyStatusCheck({ drive: b.drive, run: host, log: b.cap.log })(KEY);
    expect(readdirSync(parent)).toEqual([]);
  });

  it("unchanged bytes → no write", async () => {
    const a = await setup(GOOD);
    expect((await agyStatusCheck({ drive: a.drive, run: host, log: a.cap.log })(KEY)).status).toBe(
      "ok",
    );
    expect(a.write).not.toHaveBeenCalled();
    expect((await a.drive.read(FILE))?.body.equals(GOOD)).toBe(true);
  });

  it("changed bytes → one write-back under the etag the check read", async () => {
    const a = await setup(ROTATE);
    const etag = (await a.drive.stat(FILE))?.etag;
    expect((await agyStatusCheck({ drive: a.drive, run: host, log: a.cap.log })(KEY)).status).toBe(
      "ok",
    );
    expect(a.write).toHaveBeenCalledTimes(1);
    expect(a.write.mock.calls[0]?.[0]).toBe(FILE);
    expect(a.write.mock.calls[0]?.[2]).toEqual({ ifMatch: etag });
    expect((await a.drive.read(FILE))?.body.equals(ROTATED)).toBe(true);
    expect(a.cap.lines.map((l) => l.msg)).toEqual(["google.written_back"]);
    // The etag of the file the verdict is about: the one written back.
    const again = await setup(ROTATE);
    const r = await agyStatusCheck({ drive: again.drive, run: host, log: again.cap.log })(KEY);
    expect(r).toEqual({ status: "ok", etag: (await again.drive.stat(FILE))?.etag });
    expect(a.cap.text()).not.toContain("agy-token");
  });

  it("no answer in time → failed, and the HOME is still removed", async () => {
    const a = await setup(GOOD);
    const bin = path.join(scripts, "hang");
    writeFileSync(bin, "#!/bin/sh\nexec /bin/sleep 30\n", { mode: 0o755 });
    const slow = () => hostAgyStatusRun({ bin, parent, timeoutMs: 300 });
    expect((await agyStatusCheck({ drive: a.drive, run: slow, log: a.cap.log })(KEY)).status).toBe(
      "failed",
    );
    expect(a.cap.lines).toEqual([
      { o: { account: KEY, reason: "timeout" }, msg: "google.status_failed" },
    ]);
    expect(readdirSync(parent)).toEqual([]);
  });
});

describe("hostAgyStatusRun's binary", () => {
  it("is spawned by its absolute path, found at run time (#362); not found → failed, no spawn", async () => {
    const dir = mkdtempSync(path.join(scripts, "path-"));
    writeFileSync(path.join(dir, "fake-agy-ok"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const spawned: string[] = [];
    const spawnFn = ((cmd: string, ...rest: never[]) => {
      spawned.push(cmd);
      return (spawn as (...a: unknown[]) => unknown)(cmd, ...rest);
    }) as never;
    const run = (bin: string) => () =>
      hostAgyStatusRun({ bin, parent, serverEnv: { PATH: dir }, spawnFn });
    const a = await setup(GOOD);
    expect(
      (await agyStatusCheck({ drive: a.drive, run: run("fake-agy-ok"), log: a.cap.log })(KEY))
        .status,
    ).toBe("ok");
    expect(spawned).toEqual([path.join(dir, "fake-agy-ok")]);
    const b = await setup(GOOD);
    expect(
      (await agyStatusCheck({ drive: b.drive, run: run("fake-agy-missing"), log: b.cap.log })(KEY))
        .status,
    ).toBe("failed");
    expect(spawned).toHaveLength(1);
    expect(readdirSync(parent)).toEqual([]);
  });
});

describe("agyStatusCheck's etag", () => {
  it("is the etag of the file it checked, so a lost verdict marks only that file", async () => {
    const a = await setup(REVOKED);
    const etag = (await a.drive.stat(FILE))?.etag;
    expect(await agyStatusCheck({ drive: a.drive, run: host, log: a.cap.log })(KEY)).toEqual({
      status: "lost",
      etag,
    });
    const b = await setup(undefined);
    expect(await agyStatusCheck({ drive: b.drive, run: host, log: b.cap.log })(KEY)).toEqual({
      status: "lost",
    });
  });

  it("a sign-in again during the check keeps the checked etag (the verdict is about the old file)", async () => {
    const a = await setup(REVOKED);
    const etag = (await a.drive.stat(FILE))?.etag;
    const run: AgyStatusRun = async () => {
      await a.drive.write(FILE, GOOD);
      return { code: 1, copy: ROTATED };
    };
    const r = await agyStatusCheck({ drive: a.drive, run: () => run, log: a.cap.log })(KEY);
    expect(r).toEqual({ status: "lost", etag });
    expect(r.etag).not.toBe((await a.drive.stat(FILE))?.etag);
  });
});

describe("agyStatusCheck's write-back guard", () => {
  it("an etag conflict → no overwrite, logged", async () => {
    const a = await setup(GOOD);
    const signedInAgain = Buffer.from('{"fake":"agy-token-new-sign-in"}\n');
    // A sign-in again lands while the check runs; the check's copy then comes back changed.
    const run: AgyStatusRun = async () => {
      await a.drive.write(FILE, signedInAgain);
      return { code: 0, copy: ROTATED };
    };
    a.write.mockClear();
    expect(
      (await agyStatusCheck({ drive: a.drive, run: () => run, log: a.cap.log })(KEY)).status,
    ).toBe("ok");
    expect((await a.drive.read(FILE))?.body.equals(signedInAgain)).toBe(true);
    expect(a.cap.lines).toEqual([{ o: { account: KEY }, msg: "google.status_raced" }]);
  });

  it("a missing account file is lost, with no run", async () => {
    const a = await setup(undefined);
    const run = vi.fn();
    expect((await agyStatusCheck({ drive: a.drive, run, log: a.cap.log })(KEY)).status).toBe(
      "lost",
    );
    expect(run).not.toHaveBeenCalled();
  });

  it("a run that throws is failed, and logs nothing of the error", async () => {
    const a = await setup(GOOD);
    const run: AgyStatusRun = async () => {
      throw new Error(`/tmp/x/${GOOD.toString()}`);
    };
    expect(
      (await agyStatusCheck({ drive: a.drive, run: () => run, log: a.cap.log })(KEY)).status,
    ).toBe("failed");
    expect(a.cap.text()).not.toContain("agy-token");
    expect(a.write).not.toHaveBeenCalled();
  });

  it("a key that isn't an account key is lost without reading the drive", async () => {
    const a = await setup(GOOD);
    const read = vi.spyOn(a.drive, "read");
    const run = vi.fn();
    expect((await agyStatusCheck({ drive: a.drive, run, log: a.cap.log })("../x")).status).toBe(
      "lost",
    );
    expect(read).not.toHaveBeenCalled();
  });
});

describe("agyStatusCheck's token", () => {
  /** From now on the account's folder leads elsewhere. */
  const leadElsewhere = async (drive: ReturnType<typeof createFakeDrive>) => {
    await drive.write("/elsewhere/x/f", Buffer.from("x"));
    await drive.link(agyAccountFolder(KEY), "/elsewhere/x");
  };
  const REFUSED = [
    { o: { err: expect.any(DriveError), account: KEY }, msg: "google.account_refused" },
  ];

  it("is for the account's folder", async () => {
    const a = await setup(ROTATE);
    const within = vi.spyOn(a.drive, "within");
    await agyStatusCheck({ drive: a.drive, run: host, log: a.cap.log })(KEY);
    expect((await a.drive.read(FILE))?.body.equals(ROTATED)).toBe(true);
    expect(within.mock.calls).toEqual([[[agyAccountFolder(KEY)]]]);
  });

  it("a refused read is refused, never lost, with no run", async () => {
    for (const bytes of [GOOD, undefined]) {
      const a = await setup(bytes);
      await leadElsewhere(a.drive);
      const run = vi.fn();
      expect(await agyStatusCheck({ drive: a.drive, run, log: a.cap.log })(KEY)).toEqual({
        status: "refused",
      });
      expect(run).not.toHaveBeenCalled();
      expect(a.cap.lines).toEqual(REFUSED);
      expect((await a.drive.read(FILE))?.body).toEqual(bytes);
    }
  });

  it.each([0, 1])("a refused write-back is refused, never lost (exit %s)", async (code) => {
    const a = await setup(GOOD);
    const run: AgyStatusRun = async () => {
      await leadElsewhere(a.drive);
      return { code, copy: ROTATED };
    };
    const r = await agyStatusCheck({ drive: a.drive, run: () => run, log: a.cap.log })(KEY);
    expect(r.status).toBe("refused");
    expect(a.cap.lines).toEqual(REFUSED);
    expect((await a.drive.read(FILE))?.body.equals(GOOD)).toBe(true);
  });
});

describe("the throwaway's script", () => {
  it("names every program by absolute path and drops agy's output", () => {
    expect(AGY_STATUS_SCRIPT).toContain('"$1" login --status </dev/null >/dev/null 2>&1');
    for (const cmd of AGY_STATUS_SCRIPT.split("\n").map((l) => l.split(" ")[0] ?? ""))
      expect(
        cmd.startsWith("/") ||
          ["set", "umask", "c=0", "printf", '"$1"'].includes(cmd) ||
          /^[df]=/.test(cmd),
      ).toBe(true);
  });

  it("runs agy on the base64 copy and hands back the copy as agy left it (the fake, locally)", () => {
    const home = mkdtempSync(path.join(scripts, "home-"));
    const run = (token: Buffer) =>
      spawnSync("/bin/sh", ["-c", AGY_STATUS_SCRIPT, "sh", FAKE], {
        input: `${token.toString("base64")}\n`,
        env: { PATH: process.env.PATH ?? "", HOME: home, ...AGY_LOGIN_ENV },
        encoding: "utf8",
      });
    const rotated = readStatusOutput(run(ROTATE).stdout);
    expect(rotated.code).toBe(0);
    expect(rotated.copy?.equals(ROTATED)).toBe(true);
    const revoked = run(REVOKED);
    expect(revoked.stdout).not.toContain("Person@Example.com");
    expect(readStatusOutput(revoked.stdout)).toMatchObject({ code: 1 });
  });

  it("reads the exit marker and the base64 copy", () => {
    const out = `noise\nBWN-STATUS-EXIT 0\nBWN-COPY ${ROTATED.toString("base64")}\n`;
    const r = readStatusOutput(out);
    expect(r.code).toBe(0);
    expect(r.copy?.equals(ROTATED)).toBe(true);
    expect(readStatusOutput("BWN-STATUS-EXIT 1\nBWN-COPY \n")).toEqual({ code: 1 });
    expect(readStatusOutput("")).toEqual({ code: null });
  });
});
