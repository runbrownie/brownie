import type { Duplex } from "node:stream";
import tls from "node:tls";
import type { ForwarderAddress } from "../runners/types.ts";
import type { ForwarderPin } from "./forwarder-secrets.ts";

/** The name the server asks the forwarder for (SNI); the certificate is checked by its pin, never by a name. */
export const FORWARDER_SERVERNAME = "brownie-browser";
/** A forwarder that never finishes the handshake fails the connect after this. */
export const TLS_HANDSHAKE_MS = 10_000;

/**
 * TLS over a stream to the forwarder (runners spec §11), accepting only the certificate whose SHA-256 fingerprint is
 * `pin`: the one the browser made at its start. Chain and dates aren't checked (the certificate is self-signed, and a
 * runner's clock may be ahead of the server's): the pin is the whole check, made before anything (the token) is sent.
 * A peer that doesn't speak TLS, or serves another certificate, fails the connect and its stream is destroyed.
 */
export async function pinnedTls(raw: Duplex, pin: ForwarderPin): Promise<Duplex> {
  return new Promise<Duplex>((resolve, reject) => {
    const socket = tls.connect({
      socket: raw,
      servername: FORWARDER_SERVERNAME,
      // The pin replaces the chain check: a self-signed certificate never verifies against a CA.
      rejectUnauthorized: false,
      minVersion: "TLSv1.3",
    });
    const fail = (err: Error) => {
      clearTimeout(timer);
      socket.destroy();
      raw.destroy();
      reject(err);
    };
    const timer = setTimeout(
      () => fail(new Error("the forwarder didn't finish the TLS handshake")),
      TLS_HANDSHAKE_MS,
    );
    timer.unref?.();
    socket.once("error", fail);
    const closed = () => fail(new Error("the forwarder closed the connection"));
    socket.once("close", closed);
    socket.once("secureConnect", () => {
      const peer = socket.getPeerCertificate();
      if (!peer?.fingerprint256 || peer.fingerprint256 !== pin.fingerprint256) {
        fail(new Error("the forwarder's certificate isn't the pinned one"));
        return;
      }
      clearTimeout(timer);
      socket.off("error", fail);
      socket.off("close", closed);
      resolve(socket);
    });
  });
}

/** The forwarder's address, each new stream to it TLS that accepts only the certificate pinned at the start. */
export const pinnedForwarder = (f: ForwarderAddress, pin: ForwarderPin): ForwarderAddress => ({
  host: f.host,
  port: f.port,
  connect: async (): Promise<Duplex> => pinnedTls(await f.connect(), pin),
});
