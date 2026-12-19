import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { ensurePrivateDir } from "../runtime-dir.ts";

export interface DriveSocket {
  readonly path: string;
  close(): Promise<void>;
}

/**
 * Listens on a unix socket (mode 0600, so only the server's own uid, which the Docker relay runs as, can open it) and
 * pipes each connection byte for byte to the drive's host and port (spec §7.1). Nothing parses the stream, so the
 * drive API's large bodies pass through as they are.
 */
export async function startDriveSocket(o: {
  socketPath: string;
  driveUrl: string;
  log?: (message: string, err?: unknown) => void;
}): Promise<DriveSocket> {
  const url = new URL(o.driveUrl);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const port = Number(url.port) || (url.protocol === "https:" ? 443 : 80);
  // The socket's folder is ours and private: in a shared temp folder another user could otherwise own it and swap the
  // socket for one of theirs.
  await ensurePrivateDir(path.dirname(o.socketPath));
  // A socket file left by a crashed server would make the listen fail with EADDRINUSE.
  try {
    if (fs.lstatSync(o.socketPath).isSocket()) fs.rmSync(o.socketPath);
  } catch {
    // none there
  }

  const open = new Set<net.Socket>();
  const server = net.createServer((client) => {
    const upstream = net.connect({ host, port });
    for (const s of [client, upstream]) {
      open.add(s);
      s.once("close", () => {
        open.delete(s);
        (s === client ? upstream : client).destroy();
      });
      s.on("error", (err) => {
        if (s === upstream) o.log?.("drive socket: the drive connection failed", err);
        s.destroy();
      });
    }
    client.pipe(upstream);
    upstream.pipe(client);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(o.socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  fs.chmodSync(o.socketPath, 0o600);

  return {
    path: o.socketPath,
    async close() {
      for (const s of open) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(o.socketPath, { force: true });
    },
  };
}
