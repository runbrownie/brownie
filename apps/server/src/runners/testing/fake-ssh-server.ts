import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import type { Duplex } from "node:stream";
import ssh2 from "ssh2";

const { Server, utils } = ssh2;

/** `ecdsa` is P-256; `ecdsa-p384` a type Brownie doesn't ask for. */
export type FakeHostKeyType = "ed25519" | "ecdsa" | "ecdsa-p384";

/** A fresh, clearly fake host key pair of that type (OpenSSH private key text), made at test time. */
export function makeHostKey(type: FakeHostKeyType): string {
  if (type === "ed25519") return utils.generateKeyPairSync("ed25519").private;
  return utils.generateKeyPairSync("ecdsa", { bits: type === "ecdsa" ? 256 : 384 }).private;
}

/**
 * The `/bin/sh` script an exec command line carries (SshConnection sends it base64-encoded, see `remoteCommand`); the
 * line itself when it carries none.
 */
export function scriptOf(command: string): string {
  const m = /printf %s ([A-Za-z0-9+/=]+) \| /.exec(command);
  return m?.[1] ? Buffer.from(m[1], "base64").toString("utf8") : command;
}

/** What `ssh-keygen -lf` prints for a key's public half, as `<type> SHA256:<base64>` (no padding). */
export function opensshFingerprint(privateKey: string): string {
  const parsed = utils.parseKey(privateKey);
  if (parsed instanceof Error) throw parsed;
  const blob = parsed.getPublicSSH();
  const sha = createHash("sha256").update(blob).digest("base64").replace(/=+$/, "");
  return `${parsed.type} SHA256:${sha}`;
}

/** Answers an exec request: its command line as received, its channel, and the script the line carries (`scriptOf`). */
export type FakeExec = (command: string, channel: ssh2.ServerChannel, script: string) => void;

export interface FakeSshServer {
  /** Where clients connect: a TCP front that can drop every connection and stop listening, as a network would. */
  readonly port: number;
  /** Every authentication method a client tried, in order ("none", "publickey"…). */
  readonly authAttempts: string[];
  /** TCP connections made to the front, in order: each reconnect attempt is one. */
  readonly connections: number;
  /** The exec command lines received, as they came (what the host's `ps` would show). */
  readonly commands: string[];
  /** The script each of `commands` carries, decoded (`scriptOf`). */
  readonly scripts: string[];
  /** Streamlocal and TCP forwards asked for, as "unix:<path>" or "tcp:<host>:<port>". */
  readonly forwards: string[];
  /** The reverse streamlocal forwards asked for (`streamlocal-forward@openssh.com`), by remote path, in order. */
  readonly reverseForwards: string[];
  /** The user's authorized key from now on (OpenSSH public text): a key Brownie generated after the server started. */
  authorize(publicKey: string): void;
  /** How each exec request is answered; the default runs the command with `/bin/sh -c` (see `realShell`). */
  exec: FakeExec;
  /** Cuts every client connection at the TCP level (no SSH disconnect), as a dropped network does. */
  drop(): void;
  /** Stops accepting connections (a host that's gone): connects are then refused. */
  stopListening(): Promise<void>;
  /** The host is back: accepts connections again on the same port. */
  listenAgain(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Runs the command as a real `/bin/sh -c` with HOME and the cwd at `home` (a scratch folder), wired to the channel.
 * Every child is killed when the server closes; a child left reading stdin also exits when the test process dies (its
 * stdin pipe closes).
 */
function realShell(home: string, children: Set<ChildProcess>): FakeExec {
  return (command, channel) => {
    const child = spawn("/bin/sh", ["-c", command], {
      cwd: home,
      env: { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.add(child);
    child.stdin.on("error", () => {});
    channel.pipe(child.stdin);
    child.stdout.pipe(channel, { end: false });
    child.stderr.pipe(channel.stderr, { end: false });
    child.on("close", (code, signal) => {
      children.delete(child);
      if (signal) channel.exit(signal.replace(/^SIG/, ""), false, "");
      else channel.exit(code ?? 1);
      channel.end();
    });
    channel.on("close", () => child.stdin.end());
  };
}

/**
 * An in-process SSH server for SshConnection tests: one host key, one user whose authorized key is `authorizedKey`
 * (OpenSSH public text), publickey auth only. `streamlocal` answers a direct-streamlocal (a Docker socket), `tcp` a
 * direct-tcpip; an unanswered one is refused.
 */
export async function startFakeSshServer(o: {
  hostKey: string;
  /** More host keys the host offers besides `hostKey` (a host with several key types). */
  moreHostKeys?: string[];
  user: string;
  authorizedKey: string;
  home: string;
  /** The TCP front's port: a host that came back with another host key listens where the old one did. */
  port?: number;
  streamlocal?: (path: string) => Duplex | undefined;
  tcp?: (host: string, port: number) => Duplex | undefined;
  /**
   * How a reverse streamlocal forward is answered: `allow` (the default, as sshd's `AllowStreamLocalForwarding yes`)
   * binds the path as the host's sshd does, and each connection to it comes back as a `forwarded-streamlocal` channel;
   * `refuse` says no, as a daemon with streamlocal forwarding off does.
   */
  streamLocalForwarding?: "allow" | "refuse";
  /**
   * The mode a bound reverse socket gets: sshd's `StreamLocalBindMask` 0177 makes it 0600, the default here; a test
   * passes a looser one. A path already there is refused, as sshd without `StreamLocalBindUnlink` does.
   */
  socketMode?: number;
}): Promise<FakeSshServer> {
  const parse = (k: string) => {
    const parsed = utils.parseKey(k);
    if (parsed instanceof Error) throw parsed;
    return parsed;
  };
  let authorized = parse(o.authorizedKey);
  const children = new Set<ChildProcess>();
  const authAttempts: string[] = [];
  const commands: string[] = [];
  const scripts: string[] = [];
  const forwards: string[] = [];
  const reverseForwards: string[] = [];
  const state = { exec: realShell(o.home, children) };

  const ssh = new Server({ hostKeys: [o.hostKey, ...(o.moreHostKeys ?? [])] }, (client) => {
    client.on("error", () => {});
    client.on("authentication", (ctx) => {
      authAttempts.push(ctx.method);
      if (
        ctx.method === "publickey" &&
        ctx.username === o.user &&
        ctx.key.algo === authorized.type &&
        ctx.key.data.equals(authorized.getPublicSSH())
      ) {
        if (!ctx.signature) return ctx.accept();
        if (ctx.blob && authorized.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true)
          return ctx.accept();
      }
      ctx.reject(["publickey"]);
    });
    client.on("ready", () => {
      client.on("session", (accept) => {
        const session = accept();
        session.on("exec", (acceptExec, _reject, info) => {
          commands.push(info.command);
          scripts.push(scriptOf(info.command));
          state.exec(info.command, acceptExec(), scriptOf(info.command));
        });
      });
      client.on("openssh.streamlocal", (accept, reject, info) => {
        forwards.push(`unix:${info.socketPath}`);
        const target = o.streamlocal?.(info.socketPath);
        if (!target) return reject();
        const ch = accept();
        ch.pipe(target).pipe(ch);
        target.on("error", () => ch.destroy());
        ch.on("close", () => target.destroy());
      });
      client.on("tcpip", (accept, reject, info) => {
        forwards.push(`tcp:${info.destIP}:${info.destPort}`);
        const target = o.tcp?.(info.destIP, info.destPort);
        if (!target) return reject();
        const ch = accept();
        ch.pipe(target).pipe(ch);
        target.on("error", () => ch.destroy());
        ch.on("close", () => target.destroy());
      });
      // The reverse forwards: each bound path is a listener on this machine (the host), gone with the connection.
      const bound = new Map<string, net.Server>();
      const accepted = new Set<net.Socket>();
      client.on("request", (accept, reject, requestName, info) => {
        // ssh2's types name the TCP requests alone; it passes the streamlocal ones too.
        const name: string = requestName;
        const socketPath = (info as { socketPath?: string }).socketPath;
        if (name === "cancel-streamlocal-forward@openssh.com" && socketPath) {
          bound.get(socketPath)?.close();
          bound.delete(socketPath);
          return accept?.();
        }
        if (name !== "streamlocal-forward@openssh.com" || !socketPath) return reject?.();
        reverseForwards.push(socketPath);
        if (o.streamLocalForwarding === "refuse") return reject?.();
        const listener = net.createServer((sock) => {
          accepted.add(sock);
          sock.on("error", () => {});
          sock.on("close", () => accepted.delete(sock));
          client.openssh_forwardOutStreamLocal(socketPath, (err, ch) => {
            if (err) return sock.destroy();
            sock.pipe(ch).pipe(sock);
            ch.on("error", () => sock.destroy());
            ch.on("close", () => sock.destroy());
            sock.on("close", () => ch.destroy());
          });
        });
        listener.once("error", () => reject?.());
        listener.listen(socketPath, () => {
          fs.chmodSync(socketPath, o.socketMode ?? 0o600);
          bound.set(socketPath, listener);
          accept?.();
        });
      });
      client.on("close", () => {
        for (const l of bound.values()) l.close();
        bound.clear();
        for (const sock of accepted) sock.destroy();
      });
    });
  });
  await new Promise<void>((r) => ssh.listen(0, "127.0.0.1", () => r()));
  const inner = (ssh.address() as net.AddressInfo).port;

  // The TCP front: what a network between the server and the host would be.
  const sockets = new Set<net.Socket>();
  let connections = 0;
  const front = net.createServer((sock) => {
    connections++;
    const up = net.connect(inner, "127.0.0.1");
    sockets.add(sock);
    sockets.add(up);
    const done = () => {
      sock.destroy();
      up.destroy();
      sockets.delete(sock);
      sockets.delete(up);
    };
    sock.on("error", done).on("close", done);
    up.on("error", done).on("close", done);
    sock.pipe(up).pipe(sock);
  });
  await new Promise<void>((r) => front.listen(o.port ?? 0, "127.0.0.1", () => r()));
  const port = (front.address() as net.AddressInfo).port;
  let listening = true;
  // New connections are refused at once; the ones open stay until `drop` (as when a host's sshd stops).
  const stopListening = async () => {
    if (!listening) return;
    listening = false;
    front.close();
  };

  return {
    port,
    authAttempts,
    get connections() {
      return connections;
    },
    commands,
    scripts,
    forwards,
    reverseForwards,
    authorize(publicKey) {
      authorized = parse(publicKey);
    },
    get exec() {
      return state.exec;
    },
    set exec(fn: FakeExec) {
      state.exec = fn;
    },
    drop() {
      for (const s of sockets) s.destroy();
    },
    stopListening,
    listenAgain: () =>
      new Promise<void>((r) => {
        listening = true;
        front.listen(port, "127.0.0.1", () => r());
      }),
    async close() {
      for (const s of sockets) s.destroy();
      for (const c of children) {
        // The pipe's end goes too, so a process the command started in its own session sees EOF and exits.
        c.stdin?.destroy();
        c.kill("SIGKILL");
      }
      await stopListening();
      await new Promise<void>((r) => ssh.close(() => r()));
    },
  };
}
