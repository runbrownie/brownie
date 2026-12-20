import http from "node:http";
import type net from "node:net";
import type { AddressInfo } from "node:net";
import tls from "node:tls";
import { afterEach, expect, test } from "vitest";
import { fetchJsonVersion } from "./cdp-client.ts";
import { pinOf } from "./forwarder-secrets.ts";
import { pinnedForwarder, pinnedTls } from "./forwarder-tls.ts";
import { loopback } from "./testing/fake-cdp.ts";
import { makeTestCert, testForwarderCert } from "./testing/forwarder-cert.ts";

const servers: net.Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
});

/**
 * A forwarder serving TLS with `cert`, answering every request with "ok"; returns its port, what it received and how
 * many bytes it read in all (`bytes`: the TLS records it decrypted).
 */
async function tlsForwarder(cert: { key: string; cert: string }) {
  const got: string[] = [];
  const read = { bytes: 0 };
  const s = tls.createServer({ key: cert.key, cert: cert.cert }, (socket) => {
    socket.on("data", (d: Buffer) => {
      read.bytes += d.length;
      got.push(String(d));
      socket.end("ok");
    });
    socket.on("error", () => {});
  });
  s.on("tlsClientError", () => {});
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return { port: (s.address() as AddressInfo).port, got, read };
}

const readAll = (s: NodeJS.ReadableStream) =>
  new Promise<string>((resolve) => {
    let out = "";
    s.on("data", (d) => {
      out += String(d);
    });
    s.on("end", () => resolve(out));
  });

test("the pinned certificate is accepted and the stream carries the bytes", async () => {
  const cert = testForwarderCert();
  const f = await tlsForwarder(cert);

  const s = await pinnedTls(await loopback(f.port), pinOf(cert.cert));
  s.write("GET / with the token");

  expect(await readAll(s)).toBe("ok");
  expect(f.got).toEqual(["GET / with the token"]);
});

test("the server refuses a forwarder whose certificate isn't the pinned one", async () => {
  const served = makeTestCert();
  const f = await tlsForwarder(served);
  const raw = await loopback(f.port);

  await expect(pinnedTls(raw, pinOf(testForwarderCert().cert))).rejects.toThrow(
    "the forwarder's certificate isn't the pinned one",
  );
  expect(raw.destroyed).toBe(true);
});

test("the token never reaches a forwarder whose certificate isn't the pinned one", async () => {
  const f = await tlsForwarder(makeTestCert());
  const pinned = pinnedForwarder(
    { host: "127.0.0.1", port: f.port, connect: () => loopback(f.port) },
    pinOf(testForwarderCert().cert),
  );

  // The real path a start takes: `/json/version` with the token, over a pinned stream.
  await expect(
    fetchJsonVersion({ ...pinned, token: "the-forwarder-token" }, 5_000),
  ).rejects.toThrow("the forwarder's certificate isn't the pinned one");
  // Give a request written anyway the time to arrive.
  await new Promise((r) => setTimeout(r, 200));
  expect(f.read.bytes).toBe(0);
});

test("a forwarder that doesn't speak TLS is refused", async () => {
  // The old forwarder: plain HTTP on the port.
  const plain = http.createServer((_req, res) => res.end("plain"));
  servers.push(plain);
  await new Promise<void>((r) => plain.listen(0, "127.0.0.1", r));
  const raw = await loopback((plain.address() as AddressInfo).port);

  await expect(pinnedTls(raw, pinOf(testForwarderCert().cert))).rejects.toThrow();
  expect(raw.destroyed).toBe(true);
});

test("a pin is made only from exactly one certificate", () => {
  const { cert, key } = testForwarderCert();
  expect(pinOf(`${cert}\n`).fingerprint256).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  expect(() => pinOf("")).toThrow();
  expect(() => pinOf(key)).toThrow();
  expect(() => pinOf(`${cert}${makeTestCert().cert}`)).toThrow();
});
