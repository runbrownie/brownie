import os from "node:os";
import { fileURLToPath } from "node:url";
import { createDb, MIGRATIONS_DIR, migrate } from "@brownie/db";
import { buildApp } from "./app.ts";
import { type Config, ConfigError, loadConfig } from "./config.ts";
import { parseAdminMountArgs, runAdminMount } from "./drive/admin-mount.ts";
import { driveIssuer } from "./drive/issuer.ts";
import { startDriveSocket } from "./drive/socket-pipe.ts";
import { DriveTokens } from "./drive/tokens.ts";
import { refreshMainImages } from "./runtime/docker/refresh-main.ts";
import { createShutdown, listenOrClose } from "./shutdown.ts";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
// esbuild defines __BUNDLED__ in build.mjs; it is undefined under tsx (pnpm dev).
declare const __BUNDLED__: boolean | undefined;
const bundled = typeof __BUNDLED__ !== "undefined" && __BUNDLED__;
// In the bundle, migrations and public/ sit next to index.js. From source, use the db package's folder.
const migrationsDir = bundled ? here("./migrations") : MIGRATIONS_DIR;
const webRoot = bundled ? here("./public") : undefined;

async function main() {
  let config: Config;
  try {
    config = loadConfig(process.env);
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error(e.message);
      process.exit(1);
    }
    throw e;
  }
  // `pnpm drive-issuer-key`: the public key mindmount trusts for this server's tokens. Only the PEM goes to stdout, so
  // it can be redirected straight into the issuer's `public_key_file`; nothing touches the database.
  if (process.argv[2] === "drive-issuer-key") {
    process.stdout.write(driveIssuer(config.secretKey).publicPem);
    process.exit(0);
  }
  // `pnpm drive-mount`: the whole drive on this machine, with the server's admin token; no database either.
  if (process.argv[2] === "drive-mount") {
    const stop = new AbortController();
    for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(s, () => stop.abort());
    const code = await runAdminMount({
      ...parseAdminMountArgs(process.argv.slice(3), os.homedir()),
      url: config.driveUrl,
      mindmountBin: config.mindmountBin,
      tokens: new DriveTokens(driveIssuer(config.secretKey)),
      home: os.homedir(),
      env: process.env,
      signal: stop.signal,
    });
    process.exit(code);
  }
  await migrate(config.databaseUrl, migrationsDir);
  const { db, sql, close } = createDb(config.databaseUrl);
  // The drive socket the Docker relay forwards to (spec §7.1), up before boot can start any Docker runner.
  const driveSocket = await startDriveSocket({
    socketPath: config.driveSocket,
    driveUrl: config.driveUrl,
    log: (message, err) => console.error(message, err instanceof Error ? err.message : ""),
  });
  const app = await buildApp(config, { db, sql, webRoot });
  const shutdown = createShutdown([() => app.close(), () => driveSocket.close(), () => close()], {
    exit: (code) => process.exit(code),
    log: (message) => console.error(message),
  });
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  // A failed listen closes the app and the DB first (boot may have woken agents), then main() exits 1.
  await listenOrClose(
    () => app.listen({ host: config.host, port: config.port }),
    async () => {
      try {
        await app.close();
      } finally {
        await driveSocket.close();
        await close();
      }
    },
    (message) => console.error(message),
  );
  // A server on the `main` tag (a build off a release tag, or BROWNIE_IMAGE_TAG=main) tracks the moving `:main` images;
  // refresh them in the background, never blocking.
  if (config.imageTag === "main")
    void refreshMainImages(app.containers, [config.defaultImage, config.browserImage], app.log);
}

main().catch((err) => {
  console.error("Failed to start:", err instanceof Error ? err.message : err);
  process.exit(1);
});
