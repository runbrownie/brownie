import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { startDriveSocket } from "./socket-pipe.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const listen = (server: net.Server) =>
  new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port));
  });

/** A TCP server that upper-cases what it receives, standing in for the drive. */
async function fakeDrive() {
  const server = net.createServer((s) => {
    s.on("data", (d) => s.write(d.toString().toUpperCase()));
    s.on("error", () => {});
  });
  const port = await listen(server);
  cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
  return port;
}

const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "drive-sock-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const request = (socketPath: string, payload: string) =>
  new Promise<string>((resolve, reject) => {
    const c = net.connect(socketPath);
    c.setEncoding("utf8");
    c.once("data", (d) => {
      c.destroy();
      resolve(String(d));
    });
    c.once("error", reject);
    c.once("close", () => resolve(""));
    c.write(payload);
  });

describe("the drive socket", () => {
  test("the drive socket pipes bytes both ways and is 0600", async () => {
    const port = await fakeDrive();
    const socketPath = path.join(tmp(), "run", "drive.sock");
    const pipe = await startDriveSocket({ socketPath, driveUrl: `http://127.0.0.1:${port}` });
    cleanups.push(() => pipe.close());

    expect(fs.statSync(socketPath).mode & 0o777).toBe(0o600);
    expect(await request(socketPath, "put /drive\n")).toBe("PUT /DRIVE\n");
  });

  test("a socket left by a crashed server is replaced, and close removes it", async () => {
    const port = await fakeDrive();
    const socketPath = path.join(tmp(), "drive.sock");
    // A crashed server leaves its socket file behind: a bound socket that nothing serves any more.
    const old = net.createServer();
    await new Promise<void>((r) => old.listen(socketPath, r));
    old.unref();

    const pipe = await startDriveSocket({ socketPath, driveUrl: `http://127.0.0.1:${port}` });
    expect(await request(socketPath, "a")).toBe("A");
    await pipe.close();
    expect(fs.existsSync(socketPath)).toBe(false);
  });

  test("a connection closes when the drive is unreachable", async () => {
    const closed = net.createServer();
    const port = await listen(closed);
    await new Promise<void>((r) => closed.close(() => r()));
    const socketPath = path.join(tmp(), "drive.sock");
    const pipe = await startDriveSocket({ socketPath, driveUrl: `http://127.0.0.1:${port}` });
    cleanups.push(() => pipe.close());

    expect(await request(socketPath, "x")).toBe("");
  });
});
