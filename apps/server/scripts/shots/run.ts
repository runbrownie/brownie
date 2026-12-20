/// <reference lib="dom" />
// `pnpm shots <capture-file>`: starts the real app (server + web build) on its own port, a throwaway folder and
// database, with the fake claude/codex from the tests, seeds it through the API, then screenshots every capture entry
// in light/dark x 1280/375. See docs/shots.md. Never touches :5432 or :3000/:3001.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createFakeClaude, createFakeCodex } from "@brownie/harness/testing";
import { chromium } from "playwright-core";
import { FAKE_PASSWORD, makeSeed, type Seed } from "./seed.ts";

type Step =
  | { click: string }
  | { fill: [string, string] }
  | { press: string }
  | { waitFor: string }
  | { wait: number }
  /** Moves the browser clock forward (the server's is already `timeScale` times faster). */
  | { clock: number }
  | ((page: import("playwright-core").Page, s: Seed) => Promise<void>);
interface Shot {
  name: string;
  /** A path, or a function of the seed (agents are named by `s.refs[handle]` in URLs). */
  route: string | ((s: Seed) => string);
  setup?: Step[];
  waitFor?: string;
  /** Viewport height; default 900 (1280) / 800 (375), the same for every shot. */
  height?: number;
  /** Widths to capture this shot at; default both (1280 and 375). */
  widths?: number[];
  /** HTTP statuses this shot expects (a signed-out 401, a missing item's 404); any other 4xx/5xx still fails it. */
  allowHttp?: number[];
}
interface Capture {
  /** The seed: runs once after sign-up, before any shot. */
  seed?: (s: Seed) => Promise<void>;
  shots: Shot[];
  /** Widths of the whole capture; default 1280 and 375. A shot's own `widths` narrows these. */
  widths?: number[];
  /** Server clock speed-up (default 1 = off): timers of 30 s or more run this many times faster. 1 turns it off. */
  timeScale?: number;
  /** Virtual start of the server clock; default is the real time at launch (Postgres now() keeps the real clock). */
  epoch?: string;
  /** Scenarios for the fakes (names in packages/harness/testing/{scenarios,codex-scenarios}); default reply / codex-login-ok. */
  fakes?: { claude?: string; codex?: string };
}

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const SHIM = fileURLToPath(new URL("./time-shim.mjs", import.meta.url));
const defaultHeight = (w: number) => (w < 500 ? 800 : 900);
const THEMES = ["light", "dark"] as const;
const DEFAULT_WIDTHS = [1280, 375];

const args = process.argv.slice(2);
const flag = (n: string) => args.includes(n);
const opt = (n: string) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
const captureArg = args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--out");
if (!captureArg) {
  console.error("usage: pnpm shots <capture-file> [--out <dir>] [--skip-build]");
  process.exit(2);
}
const driveUrl: string = driveUrlEnv;
const captureFile = path.resolve(process.cwd(), captureArg);
const adminUrl = process.env.SHOTS_DATABASE_URL;
if (!adminUrl) {
  console.error(
    "Set SHOTS_DATABASE_URL to an admin URL of a throwaway Postgres (e.g. postgres://postgres:postgres@localhost:5453/postgres). The runner creates and drops its own database there.",
  );
  process.exit(2);
}
if (new URL(adminUrl).port === "5432" || new URL(adminUrl).port === "") {
  console.error(
    "SHOTS_DATABASE_URL points at port 5432 (the live Brownie's); use a throwaway Postgres.",
  );
  process.exit(2);
}
const outDir = path.resolve(
  opt("--out") ?? path.join(REPO, ".shots", path.basename(captureFile).replace(/\..*$/, "")),
);

// The app won't boot without a drive (and its default URL could be a live one), so the drive is the caller's.
const driveUrlEnv = process.env.BROWNIE_DRIVE_URL;
if (!driveUrlEnv) {
  console.error(
    "Set BROWNIE_DRIVE_URL to a throwaway mindmount drive that trusts this BROWNIE_SECRET_KEY's issuer key (`pnpm drive-issuer-key`); the app can't boot without one.",
  );
  process.exit(2);
}

const t0 = Date.now();
const log = (m: string) => console.log(`[shots +${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

// ---- lifecycle: only our own PIDs, always cleaned up ----
const home = mkdtempSync(path.join(tmpdir(), "shots-home-"));
const dbName = `shots_${randomBytes(4).toString("hex")}`;
const dbUrl = (() => {
  const u = new URL(adminUrl);
  u.pathname = `/${dbName}`;
  return u.toString();
})();
let server: ChildProcess | undefined;
let admin: { sql: { unsafe(q: string): Promise<unknown> }; close(): Promise<void> } | undefined;
let seed: ReturnType<typeof makeSeed> | undefined;
let browser: import("playwright-core").Browser | undefined;
let cleaned = false;

async function cleanup() {
  if (cleaned) return;
  cleaned = true;
  await browser?.close().catch(() => {});
  await seed?.close().catch(() => {});
  if (server?.pid && server.exitCode === null) {
    const exited = new Promise<void>((r) => server?.once("exit", () => r()));
    server.kill("SIGTERM");
    const killer = setTimeout(() => server?.kill("SIGKILL"), 25_000); // the server's own shutdown budget is 20 s;
    await exited;
    clearTimeout(killer);
  }
  if (admin) {
    await admin.sql.unsafe(`drop database if exists ${dbName} with (force)`).catch(() => {});
    await admin.close().catch(() => {});
  }
  rmSync(home, { recursive: true, force: true });
}
for (const [sig, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
] as const) {
  process.on(sig, () => void cleanup().finally(() => process.exit(code)));
}
for (const ev of ["unhandledRejection", "uncaughtException"] as const) {
  process.on(ev, (e) => {
    console.error(`shots crashed: ${(e as Error)?.message ?? e}`);
    void cleanup().finally(() => process.exit(1));
  });
}

async function main() {
  const capture: Capture = (await import(captureFile)).default;
  if (!capture?.shots?.length)
    throw new Error(`${captureFile} must default-export { shots: [...] }`);
  mkdirSync(outDir, { recursive: true });

  // The web build and the server bundle; --skip-build reuses apps/server/dist.
  if (!flag("--skip-build")) {
    log("building (pnpm build)");
    execFileSync("pnpm", ["build"], { cwd: REPO, stdio: ["ignore", "ignore", "inherit"] });
  }

  const { createDb } = await import("@brownie/db");
  admin = createDb(adminUrl as string);
  await admin.sql.unsafe(`create database ${dbName}`);
  log(`database ${dbName} created`);

  const claude = createFakeClaude({
    scenario: capture.fakes?.claude ?? "reply",
    dir: path.join(home, "fake-claude"),
  });
  const codex = createFakeCodex({
    scenario: capture.fakes?.codex ?? "codex-login-ok",
    dir: path.join(home, "fake-codex"),
  });
  // SHOTS_PORT pins the app's port (and the agent port after it), else both are free ports; never the live 3000/3001.
  const pinned = process.env.SHOTS_PORT ? Number(process.env.SHOTS_PORT) : undefined;
  if (
    pinned !== undefined &&
    (!Number.isInteger(pinned) || pinned === 3000 || pinned === 3001 || pinned === 2999)
  )
    throw new Error(
      "SHOTS_PORT must be a free port other than 3000/3001 (and the agent port after it)",
    );
  const port = pinned ?? (await freePort());
  const agentPort = pinned !== undefined ? pinned + 1 : await freePort();
  const base = `http://127.0.0.1:${port}`;
  const epoch = capture.epoch ? Date.parse(capture.epoch) : Date.now();
  const scale = capture.timeScale ?? 1;
  const clockFile = path.join(home, "clock.json");

  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    // The real HOME stays: shims like pyenv (the sign-in needs python3) resolve through it. State is isolated by the dirs below.
    HOME: process.env.HOME ?? home,
    TZ: "UTC",
    NODE_ENV: "production",
    DATABASE_URL: dbUrl,
    // The drive trusts the key derived from the secret, so a drive started for it needs the secret passed in.
    BROWNIE_SECRET_KEY: process.env.BROWNIE_SECRET_KEY || randomBytes(32).toString("base64"),
    BROWNIE_DRIVE_URL: driveUrl,
    // The runtime folder (sockets, run files) lives in this run's home, never in the live server's /tmp/brownie-<uid>.
    TMPDIR: home,
    PORT: String(port),
    BROWNIE_AGENT_PORT: String(agentPort),
    PUBLIC_URL: base,
    BROWNIE_ALLOW_HOST_RUNNERS: "true",
    // An image that is never pulled: Docker "can't say", so the host fakes alone decide a harness is installed.
    BROWNIE_DEFAULT_IMAGE: "shots-no-such-image:none",
    BROWNIE_CLAUDE_BIN: claude.bin,
    BROWNIE_CODEX_BIN: codex.bin,
    BROWNIE_HOST_CLAUDE_DIR: path.join(home, "claude-host"),
    LOG_LEVEL: process.env.SHOTS_LOG_LEVEL ?? "warn",
    SHOTS_TIME_SCALE: String(scale),
    SHOTS_TIME_EPOCH: String(epoch),
    SHOTS_CLOCK_FILE: clockFile,
  };
  const serverLog = path.join(outDir, "server.log");
  writeFileSync(serverLog, "");
  const logFd = openSync(serverLog, "a");
  server = spawn(
    process.execPath,
    ["--import", SHIM, path.join(REPO, "apps/server/dist/index.js")],
    {
      cwd: REPO,
      env,
      stdio: ["ignore", logFd, logFd],
    },
  );
  closeSync(logFd); // the child has its own copy
  writeFileSync(path.join(home, "server.pid"), String(server.pid));
  log(`server pid ${server.pid} on ${base}, db ${dbName}, time x${scale}`);

  // Ready when the server answers HTTP at all (/api/me is 401 without a session).
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (server.exitCode !== null)
      throw new Error(`server exited early (code ${server.exitCode}); see ${serverLog}`);
    try {
      const r = await fetch(`${base}/api/me`, { signal: AbortSignal.timeout(1500) });
      if (r.status < 500) break;
    } catch {}
    if (Date.now() > deadline) throw new Error(`server not ready after 60 s; see ${serverLog}`);
    await new Promise((r) => setTimeout(r, 250));
  }
  log("server ready");

  // Sign up the first user (needs no invite), then seed through the API.
  seed = makeSeed(base, dbUrl);
  const up = await fetch(`${base}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({
      name: "Dana Shots",
      handle: "dana",
      email: "dana@example.com",
      password: FAKE_PASSWORD,
    }),
  });
  if (!up.ok) throw new Error(`sign-up failed: ${up.status}`);
  const cookies = up.headers.getSetCookie().map((c) => c.split(";")[0] as string);
  seed.setCookie(cookies.join("; "));
  await capture.seed?.(seed as unknown as Seed);
  log("seeded");

  const virtualNow = () => {
    const c = JSON.parse(readFileSync(clockFile, "utf8")) as {
      realStart: number;
      epoch: number;
      scale: number;
    };
    return c.epoch + (Date.now() - c.realStart) * c.scale;
  };

  // Our own handlers (below) own SIGINT/SIGTERM/SIGHUP, so cleanup always runs.
  browser = await chromium.launch({
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
  });
  const WIDTHS = capture.widths ?? DEFAULT_WIDTHS;
  const failures: string[] = [];
  const written: { name: string; variant: string; file: string; size: string }[] = [];
  const cookieObjs = cookies.map((c) => {
    const i = c.indexOf("=");
    return { name: c.slice(0, i), value: c.slice(i + 1), url: base };
  });

  for (const theme of THEMES) {
    for (const width of WIDTHS) {
      const variant = `${theme}-${width}`;
      const ctx = await browser.newContext({
        viewport: { width, height: defaultHeight(width) },
        timezoneId: "UTC",
        locale: "en-US",
        colorScheme: theme,
        reducedMotion: "reduce",
        deviceScaleFactor: 1,
        hasTouch: width < 500,
        isMobile: width < 500,
      });
      await ctx.addCookies(cookieObjs);
      await ctx.addInitScript((t) => {
        try {
          localStorage.setItem("bwn-theme", t);
        } catch {}
        const css = document.createElement("style");
        css.textContent =
          "*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}";
        document.addEventListener("DOMContentLoaded", () => document.head.appendChild(css));
      }, theme);
      await ctx.clock.install({ time: virtualNow() });
      for (const shot of capture.shots) {
        if (shot.widths && !shot.widths.includes(width)) continue;
        const tag = `${shot.name} [${variant}]`;
        let clockOffset = 0; // browser clock moved by this shot's { clock } steps
        const page = await ctx.newPage();
        const problems: string[] = [];
        page.on("console", (m) => {
          // A failed load is reported with its URL by the response listener below.
          if (m.type() === "error" && !m.text().startsWith("Failed to load resource"))
            problems.push(`console error: ${m.text().slice(0, 200)}`);
        });
        page.on("response", (r) => {
          if (r.status() >= 400 && !shot.allowHttp?.includes(r.status()))
            problems.push(`HTTP ${r.status()} ${new URL(r.url()).pathname}`);
        });
        page.on("pageerror", (e) => problems.push(`page error: ${e.message.slice(0, 200)}`));
        try {
          const height = shot.height ?? defaultHeight(width);
          if (shot.height) await page.setViewportSize({ width, height });
          await ctx.clock.setFixedTime(virtualNow());
          const route =
            typeof shot.route === "function" ? shot.route(seed as unknown as Seed) : shot.route;
          await page.goto(base + route, { waitUntil: "load" });
          if (shot.waitFor) await page.locator(shot.waitFor).first().waitFor({ timeout: 15_000 });
          for (const step of shot.setup ?? []) {
            if (typeof step === "function") await step(page, seed as unknown as Seed);
            else if ("click" in step)
              await page.locator(step.click).first().click({ timeout: 10_000 });
            else if ("fill" in step) await page.locator(step.fill[0]).first().fill(step.fill[1]);
            else if ("press" in step) await page.keyboard.press(step.press);
            else if ("waitFor" in step)
              await page.locator(step.waitFor).first().waitFor({ timeout: 15_000 });
            else if ("wait" in step) await page.waitForTimeout(step.wait);
            else if ("clock" in step) {
              await ctx.clock.fastForward(step.clock);
              clockOffset += step.clock;
              await ctx.clock.setFixedTime(virtualNow() + clockOffset); // fastForward alone leaves a pinned Date where it was
              await page.waitForTimeout(100);
            }
          }
          await page.waitForLoadState("networkidle", { timeout: 2000 }).catch(() => {});
          await ctx.clock.setFixedTime(virtualNow() + clockOffset);
          await page.mouse.move(0, 0); // no hover state in a shot
          const overflow = await page.evaluate(() => {
            const d = document.documentElement;
            return d.scrollWidth - d.clientWidth;
          });
          if (overflow > 0) problems.push(`horizontal overflow: ${overflow}px`);
          const file = `${shot.name}.${variant}.png`;
          await page.screenshot({ path: path.join(outDir, file) });
          written.push({ name: shot.name, variant, file, size: `${width}×${height}` });
        } catch (e) {
          problems.push(`failed: ${(e as Error).message.split("\n")[0]}`);
        }
        for (const p of problems) failures.push(`${tag}: ${p}`);
        await page.close();
      }
      await ctx.close();
    }
  }

  writeFileSync(
    path.join(outDir, "index.html"),
    contactSheet(
      capture.shots.map((s) => s.name),
      written,
      failures,
      WIDTHS,
    ),
  );
  log(`${written.length} screenshots -> ${outDir}/index.html`);
  if (failures.length) {
    console.error(`\n${failures.length} problem(s):`);
    for (const f of failures) console.error(`  ${f}`);
    process.exitCode = 1;
  }
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
function contactSheet(
  names: string[],
  shots: { name: string; variant: string; file: string; size: string }[],
  failures: string[],
  widths: number[],
) {
  const variants = THEMES.flatMap((t) => widths.map((w) => `${t}-${w}`));
  const rows = names
    .map((n) => {
      const cells = variants
        .map((v) => {
          const s = shots.find((x) => x.name === n && x.variant === v);
          return `<td>${s ? `<a href="${esc(s.file)}"><img src="${esc(s.file)}" alt="${esc(n)} ${v}" loading="lazy"></a>` : "<em>missing</em>"}<small>${v}${s ? ` · ${s.size}` : ""}</small></td>`;
        })
        .join("");
      return `<tr><th>${esc(n)}</th>${cells}</tr>`;
    })
    .join("\n");
  const fails = failures.length
    ? `<h2>Problems</h2><ul>${failures.map((f) => `<li>${esc(f)}</li>`).join("")}</ul>`
    : "<p>No overflow or console errors.</p>";
  return `<!doctype html><meta charset="utf-8"><title>shots</title>
<style>body{font:14px system-ui;margin:16px}table{border-collapse:collapse}td,th{border:1px solid #8884;padding:6px;vertical-align:top}th{text-align:left;max-width:12em}img{display:block;max-width:360px;height:auto}small{color:#666}</style>
<h1>shots</h1>${fails}<table>${rows}</table>`;
}

try {
  await main();
} catch (e) {
  console.error(`shots failed: ${(e as Error).message}`);
  process.exitCode = 1;
} finally {
  await cleanup();
}
