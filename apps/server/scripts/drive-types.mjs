// Regenerates (or, with --check, verifies) src/drive/api-types.ts from src/drive/openapi.json,
// the mindmount drive's OpenAPI document (pinned to the drive version in docker-compose.dev.yml).
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, "..");
const spec = join(pkgRoot, "src/drive/openapi.json");
const target = join(pkgRoot, "src/drive/api-types.ts");
const header = `/**
 * Generated from src/drive/openapi.json (mindmount 0.0.1-rc.1) by openapi-typescript.
 * Do not edit by hand. Regenerate with: pnpm --filter @brownie/server drive:types
 */

`;
const check = process.argv.includes("--check");

const tmp = mkdtempSync(join(tmpdir(), "drive-types-"));
try {
  const out = join(tmp, "api-types.ts");
  const gen = spawnSync(
    "pnpm",
    [
      "dlx",
      "--package",
      "openapi-typescript@7.13.0",
      "--package",
      "typescript@5.9.3",
      "openapi-typescript",
      spec,
      "-o",
      out,
    ],
    {
      cwd: pkgRoot,
      stdio: "inherit",
    },
  );
  if (gen.status !== 0) process.exit(gen.status ?? 1);
  writeFileSync(out, header + readFileSync(out, "utf8"));
  if (check) {
    const diff = spawnSync("diff", [out, target], { encoding: "utf8" });
    if (diff.status !== 0) {
      console.error(diff.stdout || diff.stderr);
      console.error("drive types drift: run `pnpm --filter @brownie/server drive:types`");
      process.exit(1);
    }
    console.log("drive types up to date");
  } else {
    copyFileSync(out, target);
    console.log(`wrote ${target}`);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
