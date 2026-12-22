/// <reference lib="dom" />
// A browser e2e of the shell against its PRODUCTION build (plan Tasks 9 and 11 step 5; Review Focus 1, 2 and 5): the
// `vite build` output, served with the built dist/_headers, so the real CSP, `require-trusted-types-for 'script'` and
// `frame-ancestors 'none'` apply. Not part of CI: there is no browser there.
//
// The production shell takes only public https servers (no http, no localhost, no IP), so every origin of the run is
// an https name under e2e.example that the browser maps to 127.0.0.1, behind fronts this script starts itself
// (e2e/serve.ts): the shell's dist on --shell, and a TLS proxy for each Brownie server. One self-signed certificate
// for all the names is made with openssl in --certs at run time (never committed); Chromium trusts exactly its key
// (--ignore-certificate-errors-spki-list), Firefox and WebKit through the context's ignoreHTTPSErrors.
//
// 1. Build: `pnpm --filter @brownie/shell build` (vite build plus check-build). The servers are production builds
//    too: the server bundle with apps/web's build as its public/ folder and the migrations beside it (what
//    `pnpm build` makes in apps/server/dist; `node apps/server/dist/index.js`). Under tsx a server has no web UI.
// 2. Three servers, each with a fresh database (A's first sign-up bootstraps its owner in the frame; B and C are
//    bootstrapped by this script through their API, so a rerun needs fresh databases) and its own BROWNIE_HOME,
//    started with only these (not a checkout's .env):
//      NODE_ENV=production DATABASE_URL=… PORT=<p> BROWNIE_AGENT_PORT=0 BROWNIE_HOME=… BROWNIE_SECRET_KEY=…
//      PUBLIC_URL=https://a.e2e.example:<front> BROWNIE_CLIENT_ORIGINS=https://shell.e2e.example:<shell port>
// 3. Run (Chromium and Firefox from the host's playwright-core browsers; Chromium is the full browser in its own
//    throwaway profile, `channel: "chromium"`, not the headless shell, so it can install the app):
//
//      node --import tsx apps/shell/e2e/frame.e2e.ts --browser chromium --certs /tmp/e2e-certs --shots /tmp/shots \
//        --dist apps/shell/dist --shell https://shell.e2e.example:3237 \
//        --a https://a.e2e.example:3240 --a-up http://127.0.0.1:3236 \
//        --b https://b.e2e.example:3241 --b-up http://127.0.0.1:3238 \
//        --c https://c.e2e.example:3242 --c-up http://127.0.0.1:3239
//
//    (A fourth server, --d https://d.e2e.example:3243 --d-up http://127.0.0.1:<port>, fresh and never signed in, is for
//    a pending add beside a rail; WebKit's container needs its name in its hosts file too.)
//
//    WebKit needs system libraries a host may lack: copy e2e/frame.e2e.ts and e2e/serve.ts, playwright-core and the
//    shell's dist into one scratch folder (<dir>/e2e/…, <dir>/node_modules/playwright-core, <dir>/dist), make the
//    certificate there first (a host run, or `ensureCert`), and run in the image of the pinned version, mounting only
//    that folder, with the names in the container's hosts file:
//
//      docker run --rm --network host --user "$(id -u):$(id -g)" -v <dir>:<dir> \
//        --add-host shell.e2e.example:127.0.0.1 --add-host a.e2e.example:127.0.0.1 \
//        --add-host b.e2e.example:127.0.0.1 --add-host c.e2e.example:127.0.0.1 \
//        mcr.microsoft.com/playwright:v<version>-noble node <dir>/e2e/frame.e2e.ts --browser webkit \
//        --dist <dir>/dist --certs <dir>/certs …
//
// The add code (plan Task 15 step 5; spec §5.3, design §9.3) is its own run, `--flow add-code`, on A alone (a fresh
// database; A's owner, team name and invite are made through its API), so it needs only three ports:
//
//      node --import tsx apps/shell/e2e/frame.e2e.ts --flow add-code --browser chromium --certs /tmp/e2e-certs \
//        --shots /tmp/shots --dist apps/shell/dist --shell https://shell.e2e.example:3242 \
//        --a https://a.e2e.example:3243 --a-up http://127.0.0.1:3244
//
//    A new person signs up through the invite on A's own tab, takes "Open in the Brownie app" on the "You're in."
//    step and Continues in the shell's tab it opens; then a used, an expired (it waits out the 2 minutes) and a
//    rate-limited code fall back to the frame's sign-in, on new devices (fresh contexts); the user menu's item mints
//    and opens the shell; the plugin's own verify is refused from the browser. Each link is read from the mint's
//    response and kept in memory: no code, invite, token or password is printed (`redact`), and a shot that would show
//    one isn't taken. Its shots (Chromium only) are `<what>-<desktop|phone>-<light|dark>.png`, in reduced motion; while
//    shooting, the first claim is held 8 s so "Checking…" can be shot, and each look's success toast is its own claim.
//    WebKit runs with service workers blocked (a SKIP, both flows): there a registered worker, even an empty one, hangs a page.
//
// Fixtures, not the flow: onboarding is skipped through the API with the frame's own token; B and C's owners, team
// names and the unread items (a second user's task comment that mentions the owner) are made through the servers'
// API by this script. "A server that stopped" is C's front closed mid-run. The installed app (⌘/Ctrl+1–9) is a real
// install in Chromium (CDP's PWA.install, then PWA.launch opens its standalone window; CDP's setEmulatedMedia ignores
// display-mode); Firefox and WebKit can neither install it nor emulate display-mode, so those steps SKIP there.
// Every step prints PASS, FAIL or SKIP; the exit code is the number of failures. No token, password or invite is
// ever printed or screenshotted.
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  type Browser,
  type BrowserContext,
  chromium,
  type Frame,
  firefox,
  type Locator,
  type Page,
  webkit,
} from "playwright-core";
import { ensureCert, startProxy, startStatic, stop } from "./serve.ts";

const { values: args } = parseArgs({
  options: {
    browser: { type: "string" },
    shell: { type: "string" },
    dist: { type: "string" },
    certs: { type: "string" },
    a: { type: "string" },
    b: { type: "string" },
    c: { type: "string" },
    d: { type: "string" },
    "a-up": { type: "string" },
    "d-up": { type: "string" },
    "b-up": { type: "string" },
    "c-up": { type: "string" },
    shots: { type: "string" },
    flow: { type: "string", default: "shell" },
    headed: { type: "boolean", default: false },
  },
});

const BROWSERS = { chromium, firefox, webkit } as const;
const browserName = args.browser ?? process.env.E2E_BROWSER ?? "chromium";
if (!(browserName in BROWSERS))
  throw new Error(`--browser must be one of ${Object.keys(BROWSERS)}`);
const need = (name: string, value: string | undefined) => {
  if (!value) throw new Error(`--${name} is required`);
  return value;
};
/** `shell` (the default): the shell's own run on A, B, C and D. `add-code`: only the add-code flow, on A alone. */
const FLOW = args.flow === "add-code" ? "add-code" : "shell";
if (args.flow !== FLOW) throw new Error("--flow must be shell or add-code");
const SHELL = new URL(args.shell ?? "https://shell.e2e.example:3237").origin;
const A = new URL(args.a ?? "https://a.e2e.example:3240").origin;
const B = new URL(args.b ?? "https://b.e2e.example:3241").origin;
const C = new URL(args.c ?? "https://c.e2e.example:3242").origin;
/** A fourth server (only ever added pending, for the rail-plus-pending-add shot; it needs no owner). */
const D = new URL(args.d ?? "https://d.e2e.example:3243").origin;
/** The servers this run uses: the add-code flow needs only A. */
const SERVERS = FLOW === "add-code" ? [A] : [A, B, C, D];
const UP: Record<string, string> = {};
for (const [o, name] of [
  [A, "a-up"],
  [B, "b-up"],
  [C, "c-up"],
  [D, "d-up"],
] as const)
  if (SERVERS.includes(o)) UP[o] = need(name, args[name]);
const DIST = need("dist", args.dist);
const CERTS = need("certs", args.certs);
const SHOTS = args.shots ?? process.env.E2E_SHOTS;
const hostOf = (origin: string) => new URL(origin).host;
const portOf = (origin: string) => Number(new URL(origin).port || 443);
const hostA = hostOf(A);
const hostB = hostOf(B);
const hostC = hostOf(C);
/** The team names: A keeps a fresh server's default (the add-code flow names it); B and C are named by the fixture. */
const NAME = { [A]: FLOW === "add-code" ? "Alpha" : "Brownie", [B]: "Bravo", [C]: "Charlie" };

/** Long enough for a cold server's first page; the load watchdog alone is 20 s. */
const STEP_MS = 30_000;
const UNREACHABLE_MS = 60_000;

type Result = { step: string; ok: boolean | "skip"; detail: string };
const results: Result[] = [];
const consoleLines: string[] = [];

/** Every code, invite, token and password the run holds: never printed, never on screen in a shot. */
const secrets = new Set<string>();
const keep = (secret: string) => {
  if (secret.length >= 8) secrets.add(secret);
  return secret;
};
/** A line with every secret the run holds cut out: what goes to the log. */
const redact = (line: string) => {
  let out = line;
  for (const s of secrets) out = out.split(s).join("<redacted>");
  return out;
};

function record(step: string, ok: boolean | "skip", detail = "") {
  detail = redact(detail);
  results.push({ step, ok, detail });
  const word = ok === "skip" ? "SKIP" : ok ? "PASS" : "FAIL";
  console.log(`${word} ${step}${detail ? ` (${detail})` : ""}`);
}

/** Runs one step; a throw is that step's failure, and the flow goes on where it can. */
async function step(name: string, fn: () => Promise<string | undefined>) {
  try {
    record(name, true, (await fn()) ?? "");
    return true;
  } catch (error) {
    record(name, false, error instanceof Error ? error.message.split("\n")[0] : String(error));
    return false;
  }
}

async function until<T>(
  what: string,
  fn: () => Promise<T | null | undefined | false>,
  timeout = STEP_MS,
): Promise<T> {
  const end = Date.now() + timeout;
  let last: unknown;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v !== null && v !== undefined && v !== false) return v;
    } catch (error) {
      last = error;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(
    `timed out waiting for ${what}${last instanceof Error ? `: ${last.message.split("\n")[0]}` : ""}`,
  );
}

// ---- The servers' API, from this process (fixtures). Tokens and passwords stay in memory, never printed. ----

let TLS: ReturnType<typeof ensureCert>;

type ApiAnswer = {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  json: unknown;
};

/** A request to a workspace through its https front, as its own origin (better-auth checks Origin) or `from`'s. */
function api(
  origin: string,
  pathname: string,
  o: { method?: string; body?: unknown; bearer?: string; from?: string } = {},
): Promise<ApiAnswer> {
  const url = new URL(pathname, origin);
  const body = o.body === undefined ? undefined : JSON.stringify(o.body);
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: "127.0.0.1",
        port: portOf(origin),
        servername: url.hostname,
        ca: TLS.cert,
        method: o.method ?? "GET",
        path: `${url.pathname}${url.search}`,
        headers: {
          host: url.host,
          origin: o.from ?? origin,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...(o.bearer === undefined ? {} : { authorization: `Bearer ${o.bearer}` }),
        },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (d) => {
          text += d;
        });
        res.on("end", () => {
          let json: unknown = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, json });
        });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

type Account = { email: string; password: string; token: string };

async function signUpApi(origin: string, handle: string, invite?: string): Promise<Account> {
  const email = `${handle}-${randomBytes(4).toString("hex")}@example.test`;
  const password = keep(`e2e-${randomBytes(12).toString("hex")}`);
  const res = await api(origin, "/api/auth/sign-up/email", {
    method: "POST",
    body: { name: `E2E ${handle}`, handle, email, password, ...(invite ? { invite } : {}) },
  });
  const token = keep(String(res.headers["set-auth-token"] ?? ""));
  if (res.status !== 200 || !token)
    throw new Error(`sign-up of ${handle} on ${hostOf(origin)} answered ${res.status}`);
  return { email, password, token };
}

/** B's and C's owner, their team name, onboarding skipped: a server someone already runs. */
async function bootstrap(origin: string): Promise<Account> {
  const owner = await signUpApi(origin, "owner");
  const named = await api(origin, "/api/settings/team", {
    method: "PATCH",
    body: { name: NAME[origin] },
    bearer: owner.token,
  });
  if (named.status !== 200) throw new Error(`naming ${hostOf(origin)} answered ${named.status}`);
  const skipped = await api(origin, "/api/onboarding/skip", {
    method: "POST",
    bearer: owner.token,
  });
  if (skipped.status !== 204) throw new Error(`skipping onboarding answered ${skipped.status}`);
  return owner;
}

/** One more unread Inbox item for the owner: a second user (by invite) comments on a task, mentioning them. */
async function mentionOwner(origin: string, owner: Account, other: { account?: Account }) {
  if (!other.account) {
    const invite = await api(origin, "/api/invites", { method: "POST", bearer: owner.token });
    const link = (invite.json as { link?: string } | null)?.link;
    const code = link ? keep(new URL(link).searchParams.get("invite") ?? "") : null;
    if (invite.status !== 201 || !code) throw new Error(`the invite answered ${invite.status}`);
    other.account = await signUpApi(origin, "sam", code);
  }
  const me = (await api(origin, "/api/me", { bearer: owner.token })).json as { ref: string };
  const task = await api(origin, "/api/tasks", {
    method: "POST",
    body: { title: "E2E unread" },
    bearer: other.account.token,
  });
  const key = (task.json as { task?: { key?: string } } | null)?.task?.key;
  if (task.status !== 201 || !key) throw new Error(`creating a task answered ${task.status}`);
  const comment = await api(origin, `/api/tasks/${key}/comments`, {
    method: "POST",
    body: { body: `<@${me.ref}> have a look` },
    bearer: other.account.token,
  });
  if (comment.status !== 201) throw new Error(`the comment answered ${comment.status}`);
}

async function unreadOf(origin: string, owner: Account) {
  const res = await api(origin, "/api/inbox/unread-count", { bearer: owner.token });
  return (res.json as { count: number }).count;
}

// ---- The page ----

/** The shell's path, search and hash. */
const shellHref = (page: Page) => {
  const u = new URL(page.url());
  return `${u.pathname}${u.search}${u.hash}`;
};

async function urlIs(page: Page, expected: string | RegExp, timeout = STEP_MS) {
  await until(
    `the address bar to read ${expected}`,
    async () => {
      const href = shellHref(page);
      return typeof expected === "string" ? href === expected : expected.test(href);
    },
    timeout,
  ).catch((error: Error) => {
    throw new Error(`${error.message}; it reads ${shellHref(page)}`);
  });
}

function frameOf(page: Page, origin: string): Frame | undefined {
  return page.frames().find((f) => f.url().startsWith(`${origin}/`));
}

const frameLocator = (page: Page, origin: string) => page.frameLocator(`iframe[src^="${origin}/"]`);
const iframe = (page: Page, origin: string) => page.locator(`iframe[src^="${origin}/"]`);

/** The workspace records in the shell's IndexedDB, without their tokens (never printed). */
async function storedWorkspaces(page: Page) {
  return page.evaluate(
    () =>
      new Promise<
        { host: string; lastPath: string; order: number; muted: boolean; hasToken: boolean }[]
      >((resolve, reject) => {
        const req = indexedDB.open("brownie-shell");
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const db = req.result;
          const all = db.transaction("workspaces").objectStore("workspaces").getAll();
          all.onerror = () => reject(all.error);
          all.onsuccess = () => {
            db.close();
            resolve(
              (
                all.result as {
                  host: string;
                  lastPath: string;
                  order: number;
                  muted: boolean;
                  token: unknown;
                }[]
              ).map((w) => ({
                host: w.host,
                lastPath: w.lastPath,
                order: w.order,
                muted: w.muted,
                hasToken: typeof w.token === "string" && w.token.length > 0,
              })),
            );
          };
        };
      }),
  );
}

const historyLength = (page: Page) => page.evaluate(() => window.history.length);

/** Marks the shell document; a reload loses the mark. */
async function markDocument(page: Page) {
  await page.evaluate(() => {
    (window as unknown as { __e2e: boolean }).__e2e = true;
  });
}
const sameDocument = (page: Page) =>
  page.evaluate(() => (window as unknown as { __e2e?: boolean }).__e2e === true);

async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  // Menus, tooltips and dialogs fade in: shoot the UI at rest, not mid-animation.
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(SHOTS, `${browserName}-${name}.png`) });
}

const rail = (page: Page) => page.getByRole("toolbar", { name: "Workspaces" });
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A workspace's rail tile: its button's name starts with the workspace's name. */
const tile = (page: Page, origin: string) =>
  rail(page).getByRole("button", { name: new RegExp(`^${escapeRe(NAME[origin] ?? "")}(,|$)`) });
const tileNames = async (page: Page) =>
  rail(page)
    .getByRole("button")
    .evaluateAll((els) =>
      els
        .filter(
          (e) =>
            e.closest("[data-rail-item]") === e && e.getAttribute("aria-label") !== "App settings",
        )
        .map((e) => e.getAttribute("aria-label") ?? ""),
    );

/** The trust bar over a workspace: a region named by its address, which for https is the host (design §4.3). */
/** The workspace icon in `where` (the first one) is `px` square: the default tile's mark included. */
async function iconIs(where: Locator, px: number) {
  const icon = where
    .locator('span[aria-hidden="true"]:has(> svg), img[aria-hidden="true"]')
    .first();
  const box = await icon.boundingBox({ timeout: STEP_MS });
  const mark = await icon
    .locator("svg")
    .boundingBox()
    .catch(() => null);
  if (!box || Math.round(box.width) !== px || Math.round(box.height) !== px)
    throw new Error(`the icon is ${box?.width}×${box?.height}, not ${px}px`);
  if (mark && (mark.width < px / 2 || mark.height < px / 2))
    throw new Error(`the icon's mark is ${mark.width}×${mark.height} in a ${px}px tile`);
}

async function trustBar(page: Page, origin: string) {
  return page.getByRole("region", { name: hostOf(origin), exact: true });
}

/** Signs up the server's first user in its frame (a real form submission) and returns once the frame has left /sign-up. */
async function signUpInFrame(page: Page, origin: string, label: string) {
  const frame = frameLocator(page, origin);
  await step(`${label}: the frame shows its sign-in page`, async () => {
    await frame.getByRole("link", { name: "Sign up" }).click({ timeout: STEP_MS });
    await frame.getByLabel("Name").fill("E2E Owner", { timeout: STEP_MS });
    return undefined;
  });
  await frame.getByLabel("Handle").fill("owner");
  await frame.getByLabel("Email").fill(`owner-${randomBytes(4).toString("hex")}@example.test`);
  // A throwaway password, never printed.
  await frame.getByLabel("Password").fill(`e2e-${randomBytes(12).toString("hex")}`);
  const before = consoleLines.length;
  await frame.getByRole("button", { name: "Sign up" }).click();
  await step(`${label}: the sign-up form submits in the frame`, async () => {
    // The frame's own URL, not the address bar: this step must not depend on route mirroring.
    await until("the frame to leave /sign-up", async () => {
      const url = frameOf(page, origin)?.url();
      return url !== undefined && !new URL(url).pathname.startsWith("/sign-up");
    }).catch((error: Error) => {
      const blocked = consoleLines
        .slice(before)
        .some((l) => /form submission|allow-forms/i.test(l));
      throw blocked ? new Error("the sandbox blocked the form submission") : error;
    });
    return undefined;
  });
}

/** Signs in to the frame's sign-in page with an existing account. */
async function signInInFrame(page: Page, origin: string, account: Account) {
  const frame = frameLocator(page, origin);
  await frame.getByLabel("Email").fill(account.email, { timeout: STEP_MS });
  await frame.getByLabel("Password").fill(account.password);
  await frame.getByRole("button", { name: "Sign in" }).click();
}

/** A test fixture, not the flow: skips onboarding through the API with the frame's own token. */
async function skipOnboarding(page: Page, origin: string) {
  const frame = await until("the frame", async () => frameOf(page, origin));
  const status = await frame.evaluate(async () => {
    const raw = localStorage.getItem("bwn-frame-token");
    const token = raw ? (JSON.parse(raw) as { token?: string }).token : undefined;
    if (!token) return 0;
    const res = await fetch("/api/onboarding/skip", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    return res.status;
  });
  if (status !== 204) throw new Error(`skipping onboarding answered ${status}`);
}

const inboxHeading = (page: Page, origin: string) =>
  frameLocator(page, origin).getByRole("heading", { name: "Inbox", level: 1 });

/** The open menu (Radix dropdown or the adaptive menu's dropdown). */
const openMenu = (page: Page) => page.getByRole("menu");

async function closeMenu(page: Page) {
  await page.keyboard.press("Escape");
  await openMenu(page).waitFor({ state: "detached", timeout: STEP_MS });
}

/** Opens a workspace's menu from its rail tile, by right click (design §2.1). */
async function tileMenu(page: Page, origin: string): Promise<Locator> {
  await tile(page, origin).click({ button: "right" });
  const menu = openMenu(page);
  await menu.waitFor({ timeout: STEP_MS });
  return menu;
}

async function choose(page: Page, item: string | RegExp) {
  await openMenu(page).getByRole("menuitem", { name: item }).click();
}

async function setTheme(page: Page, theme: "Light" | "Dark") {
  await rail(page).getByRole("button", { name: "App settings" }).click();
  await openMenu(page).getByRole("menuitemradio", { name: theme }).click();
  await until(
    "the shell's theme",
    async () =>
      (await page.evaluate(() => document.documentElement.dataset.theme)) === theme.toLowerCase(),
  );
}

async function run(context: BrowserContext) {
  // Every frame reports its CSP and Trusted Types violations to the console, which the run collects.
  await context.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (e) => {
      console.error(
        `[securitypolicyviolation] ${e.violatedDirective} blocked ${e.blockedURI} in ${location.origin} (${e.sample})`,
      );
    });
  });
  const page = await context.newPage();
  page.on("console", (m) => {
    if (m.type() === "error" || m.type() === "warning")
      consoleLines.push(`${m.type()}: ${m.text().slice(0, 300)}`);
  });
  page.on("pageerror", (e) => consoleLines.push(`pageerror: ${e.message.slice(0, 300)}`));

  const owners: Record<string, Account> = {};
  const others: Record<string, { account?: Account }> = { [B]: {}, [C]: {} };
  await step("fixture: B and C have an owner and a team name (API)", async () => {
    owners[B] = await bootstrap(B);
    owners[C] = await bootstrap(C);
    return `${NAME[B]}, ${NAME[C]}`;
  });

  try {
    // ---- The production build's headers, manifest and icons ----
    const doc = await page.goto(`${SHELL}/`);
    await step("the shell document carries the production CSP", async () => {
      const csp = (await doc?.allHeaders())?.["content-security-policy"] ?? "";
      const dirs = new Map(
        csp.split(";").map((d) => {
          const [k, ...v] = d.trim().split(/\s+/);
          return [k, v.join(" ")] as const;
        }),
      );
      const want: [string, string][] = [
        ["script-src", "'self'"],
        ["require-trusted-types-for", "'script'"],
        ["trusted-types", "brownie-sw"],
        ["frame-ancestors", "'none'"],
        ["frame-src", "https:"],
      ];
      for (const [k, v] of want)
        if (dirs.get(k) !== v) throw new Error(`${k} is "${dirs.get(k) ?? "missing"}"`);
      return want.map(([k, v]) => `${k} ${v}`).join("; ");
    });
    await step("the manifest and every icon it lists answer 200 image/png", async () => {
      const out = await page.evaluate(async () => {
        const res = await fetch("/manifest.webmanifest");
        const m = (await res.json()) as { icons: { src: string }[] };
        const icons = await Promise.all(
          m.icons.map(async (i) => {
            const r = await fetch(i.src);
            return { src: i.src, status: r.status, type: r.headers.get("content-type") };
          }),
        );
        return { status: res.status, icons };
      });
      if (out.status !== 200) throw new Error(`the manifest answered ${out.status}`);
      const bad = out.icons.filter((i) => i.status !== 200 || i.type !== "image/png");
      if (out.icons.length === 0 || bad.length > 0)
        throw new Error(`bad icons: ${JSON.stringify(bad)}`);
      return out.icons.map((i) => i.src).join(", ");
    });

    // ---- A page outside A's client origins frames A, naming itself as the shell (spec §4.2, §7.1) ----
    // The parent is a real page on loopback (D's offline page; D is no client origin of A): a document the run made
    // itself (`page.route`) has no address, and Chromium's local network checks would refuse the frame for that alone.
    await step("a parent outside A's client origins can't frame it and hears nothing", async () => {
      const hostile = await context.newPage();
      const said: string[] = [];
      hostile.on("console", (m) => said.push(m.text()));
      try {
        const search = `?embed=${encodeURIComponent(D)}&v=1`;
        // The header the browser enforces, read from this process (a refused frame's response is a failed request).
        const { headers } = await api(A, `/${search}`);
        const csp = String(headers["content-security-policy"] ?? "");
        const ancestors = csp.split(";").find((d) => d.trim().startsWith("frame-ancestors"));
        if (ancestors?.trim() !== `frame-ancestors 'self' ${SHELL}`)
          throw new Error(`A's frame-ancestors is "${ancestors ?? "missing"}"`);
        await hostile.goto(`${D}/offline.html`);
        await hostile.evaluate(
          ({ src, timeout }) => {
            const w = window as unknown as { heard: string[] };
            w.heard = [];
            addEventListener("message", (e) => w.heard.push(e.origin));
            const frame = document.createElement("iframe");
            frame.src = src;
            document.body.append(frame);
            return new Promise((settled) => {
              frame.addEventListener("load", settled, { once: true });
              setTimeout(settled, timeout);
            });
          },
          { src: `${A}/${search}`, timeout: STEP_MS },
        );
        const frame = await (await hostile.locator("iframe").elementHandle())?.contentFrame();
        // A refused frame holds the browser's error page, never A's document.
        const loaded = await frame?.evaluate(() => location.origin).catch(() => null);
        if (loaded === A) throw new Error("the browser loaded A's document in the frame");
        // Chromium says why it refused; a refusal for any other reason (local network checks) proves nothing here.
        if (browserName === "chromium")
          await until("Chromium's frame-ancestors refusal in the console", async () =>
            said.some((l) => l.includes(`Framing '${A}/'`) && l.includes("frame-ancestors")),
          );
        // Long enough for A's frame to fetch discovery and post ready, had it loaded.
        await new Promise((r) => setTimeout(r, 5_000));
        const heard = await hostile.evaluate(
          () => (window as unknown as { heard: string[] }).heard,
        );
        if (heard.length > 0) throw new Error(`the parent heard messages from ${heard}`);
        return `${ancestors.trim()}; the frame holds ${loaded ?? "no document"}; no message in 5 s`;
      } finally {
        await hostile.close();
      }
    });

    // ---- Workspace A: add, sign up, persist ----
    await step("first run: adding A opens it as a pending add under the trust bar", async () => {
      await page.getByLabel("Server address").fill(A, { timeout: STEP_MS });
      await page.getByRole("button", { name: "Continue" }).click();
      await urlIs(page, new RegExp(`^/w/${hostA}/`));
      const bar = await trustBar(page, A);
      await bar.getByText("Signing in to").waitFor({ timeout: STEP_MS });
      // The address may be cut in the middle on screen; its title is the whole of it.
      await bar.locator(`[title="${hostA}"]`).waitFor();
      await bar.getByRole("button", { name: "Cancel" }).waitFor();
      await iconIs(bar, 20);
      return `at ${shellHref(page)}`;
    });
    await shot(page, "desktop-light-pending-trust-bar");
    await step("nothing is stored while the add is pending", async () => {
      const stored = await storedWorkspaces(page);
      if (stored.length !== 0) throw new Error(`stored: ${stored.map((w) => w.host)}`);
      return undefined;
    });

    await signUpInFrame(page, A, "A");
    await step("A: signed in, the trust bar goes and the add is stored with a token", async () => {
      await urlIs(page, new RegExp(`^/w/${hostA}/onboarding`));
      await until(
        "the trust bar to go",
        async () => (await (await trustBar(page, A)).count()) === 0,
      );
      const stored = await until("the stored record", async () =>
        (await storedWorkspaces(page)).find((w) => w.host === hostA && w.hasToken),
      );
      return `URL ${shellHref(page)}, lastPath ${stored.lastPath}`;
    });
    await skipOnboarding(page, A);

    await step("reload keeps the workspace (signed in from the shell's token)", async () => {
      const before = shellHref(page);
      await page.reload();
      await urlIs(page, before);
      await frameLocator(page, A)
        .getByRole("heading", { name: "Connect your AI account" })
        .waitFor({ timeout: STEP_MS });
      if ((await page.getByRole("heading", { name: "Add your Brownie server" }).count()) > 0)
        throw new Error("first run showed after the reload");
      if ((await (await trustBar(page, A)).count()) > 0) throw new Error("the trust bar is back");
      return `at ${before}`;
    });

    await step("a deep link opens the workspace at its path: the Inbox", async () => {
      await page.goto(`${SHELL}/w/${hostA}/inbox`);
      await inboxHeading(page, A).waitFor({ timeout: STEP_MS });
      await urlIs(page, `/w/${hostA}/inbox`);
      return undefined;
    });

    await markDocument(page);
    await step("navigating in the frame mirrors the address bar", async () => {
      await frameLocator(page, A).getByRole("link", { name: "Tasks", exact: true }).click();
      await urlIs(page, `/w/${hostA}/tasks`);
      return undefined;
    });
    await step("Back steps inside the frame (same shell document)", async () => {
      await page.evaluate(() => window.history.back());
      await urlIs(page, `/w/${hostA}/inbox`);
      await inboxHeading(page, A).waitFor({ timeout: STEP_MS });
      if (!(await sameDocument(page))) throw new Error("the shell reloaded");
      return undefined;
    });
    await step("Forward steps inside the frame again", async () => {
      await page.evaluate(() => window.history.forward());
      await urlIs(page, `/w/${hostA}/tasks`);
      if (!(await sameDocument(page))) throw new Error("the shell reloaded");
      return undefined;
    });
    await page.evaluate(() => window.history.back());
    await urlIs(page, `/w/${hostA}/inbox`);

    // ---- Workspaces B and C: added through the real Add flow, signed in in the frame ----
    await step("the rail's + opens the add page", async () => {
      await rail(page).getByRole("link", { name: "Add a server" }).click();
      await urlIs(page, "/add");
      return undefined;
    });
    await shot(page, "desktop-light-add");
    for (const origin of [B, C]) {
      const label = hostOf(origin)[0]?.toUpperCase() ?? "";
      if (origin === C) await page.goto(`${SHELL}/add`);
      await step(`adding ${label} opens it pending under its own trust bar`, async () => {
        await page.getByLabel("Server address").fill(origin, { timeout: STEP_MS });
        await page.getByRole("button", { name: "Continue" }).click();
        await urlIs(page, new RegExp(`^/w/${hostOf(origin)}/`));
        await (await trustBar(page, origin))
          .getByText("Signing in to")
          .waitFor({ timeout: STEP_MS });
        return undefined;
      });
      await step(`${label}: signing in in the frame stores it with a token`, async () => {
        await signInInFrame(page, origin, owners[origin] as Account);
        await until(`${label} stored`, async () =>
          (await storedWorkspaces(page)).find((w) => w.host === hostOf(origin) && w.hasToken),
        );
        await until(
          "the trust bar to go",
          async () => (await (await trustBar(page, origin)).count()) === 0,
        );
        return undefined;
      });
    }

    await step("the rail shows the three workspaces in order, the current one marked", async () => {
      await page.goto(`${SHELL}/w/${hostB}/inbox`);
      await inboxHeading(page, B).waitFor({ timeout: STEP_MS });
      const names = await until("three tiles", async () => {
        const n = await tileNames(page);
        return n.length === 3 ? n : null;
      });
      const want = [NAME[A], NAME[B], NAME[C]];
      if (names.some((n, i) => !n.startsWith(want[i] ?? "")))
        throw new Error(`tiles: ${names.join(" | ")}`);
      if ((await tile(page, B).getAttribute("aria-current")) !== "page")
        throw new Error("B's tile isn't aria-current");
      for (const o of [A, C])
        if ((await tile(page, o).getAttribute("aria-current")) !== null)
          throw new Error(`${NAME[o]}'s tile is aria-current`);
      return names.join(" | ");
    });

    await step(
      "a pending add beside a rail: the pending tile ends the rail, then Cancel",
      async () => {
        await page.goto(`${SHELL}/add`);
        await page.getByLabel("Server address").fill(D, { timeout: STEP_MS });
        await page.getByRole("button", { name: "Continue" }).click();
        await urlIs(page, new RegExp(`^/w/${hostOf(D)}/`));
        const bar = await trustBar(page, D);
        await bar.getByText("Signing in to").waitFor({ timeout: STEP_MS });
        await shot(page, "desktop-light-pending-with-rail");
        await bar.getByRole("button", { name: "Cancel" }).click();
        await until(
          "the pending add to go",
          async () => (await (await trustBar(page, D)).count()) === 0,
        );
        const stored = await storedWorkspaces(page);
        if (stored.length !== 3) throw new Error(`stored: ${stored.map((w) => w.host)}`);
        return undefined;
      },
    );

    // ---- Switching (Review Focus 5) ----
    await page.goto(`${SHELL}/add`);
    await markDocument(page);
    await step(
      "Open it (an added server) switches with exactly one history entry, at its last path",
      async () => {
        await page.getByLabel("Server address").fill(A, { timeout: STEP_MS });
        await page.getByRole("button", { name: "Continue" }).click();
        const before = await historyLength(page);
        await page.getByRole("button", { name: "Open it" }).click({ timeout: STEP_MS });
        await urlIs(page, `/w/${hostA}/inbox`);
        await inboxHeading(page, A).waitFor({ timeout: STEP_MS });
        const added = (await historyLength(page)) - before;
        if (added !== 1) throw new Error(`${added} history entries added`);
        return undefined;
      },
    );
    // A frame's window is marked: if the frame reloads, the mark is gone.
    const markFrame = async (origin: string) =>
      (await until("the frame", async () => frameOf(page, origin))).evaluate(() => {
        (window as unknown as { __e2e: boolean }).__e2e = true;
      });
    const frameKept = async (origin: string) =>
      (await until("the frame", async () => frameOf(page, origin))).evaluate(
        () => (window as unknown as { __e2e?: boolean }).__e2e === true,
      );
    await markFrame(A);
    await step(
      "clicking B's rail tile switches A → B with one entry; mirroring adds none",
      async () => {
        const before = await historyLength(page);
        await tile(page, B).click();
        await urlIs(page, `/w/${hostB}/inbox`);
        await inboxHeading(page, B).waitFor({ timeout: STEP_MS });
        // B's frame booted and reported its route: still the one entry.
        await page.waitForTimeout(1500);
        const added = (await historyLength(page)) - before;
        if (added !== 1) throw new Error(`${added} history entries added`);
        if ((await tile(page, B).getAttribute("aria-current")) !== "page")
          throw new Error("B's tile isn't aria-current");
        return undefined;
      },
    );
    await markFrame(B);
    await step("Back returns to workspace A at its path, its frame kept live", async () => {
      await page.evaluate(() => window.history.back());
      await urlIs(page, `/w/${hostA}/inbox`);
      if (!(await iframe(page, A).isVisible())) throw new Error("A is hidden");
      if (await iframe(page, B).isVisible()) throw new Error("B still shows");
      if (!(await frameKept(A))) throw new Error("A's frame reloaded");
      if (!(await sameDocument(page))) throw new Error("the shell reloaded");
      if ((await tile(page, A).getAttribute("aria-current")) !== "page")
        throw new Error("A's tile isn't aria-current");
      return undefined;
    });
    await step("Forward returns to B, its frame kept live", async () => {
      await page.evaluate(() => window.history.forward());
      await urlIs(page, `/w/${hostB}/inbox`);
      if (!(await frameKept(B))) throw new Error("B's frame reloaded");
      return undefined;
    });

    // ---- Review Focus 1: the hidden workspace's message is its own ----
    await step(
      "a route from hidden A while B is current moves only A's record, not the URL",
      async () => {
        const frameA = await until("A's frame", async () => frameOf(page, A));
        await frameA.evaluate(() => window.history.pushState({}, "", "/tasks"));
        const stored = await until("A's lastPath to follow its frame", async () => {
          const all = await storedWorkspaces(page);
          const a = all.find((w) => w.host === hostA);
          return a?.lastPath === "/tasks" ? all : null;
        });
        await page.waitForTimeout(500);
        const href = shellHref(page);
        if (href !== `/w/${hostB}/inbox`) throw new Error(`the URL moved to ${href}`);
        const b = stored.find((w) => w.host === hostB);
        if (b?.lastPath !== "/inbox") throw new Error(`B's lastPath is ${b?.lastPath}`);
        return undefined;
      },
    );

    await step("reload restores the current workspace at its last path", async () => {
      await page.reload();
      await urlIs(page, `/w/${hostB}/inbox`);
      await inboxHeading(page, B).waitFor({ timeout: STEP_MS });
      return undefined;
    });
    await step("/ opens the first workspace at its last path", async () => {
      await page.goto(`${SHELL}/`);
      await urlIs(page, `/w/${hostA}/tasks`);
      await frameLocator(page, A)
        .getByRole("heading", { name: "Tasks", level: 1 })
        .waitFor({ timeout: STEP_MS });
      return undefined;
    });

    // ---- Unread (design §7.1) ----
    await step(
      "polling: a workspace without a live frame gets its unread from the API",
      async () => {
        if ((await iframe(page, C).count()) > 0) throw new Error("C has a live frame");
        await mentionOwner(C, owners[C] as Account, others[C] as { account?: Account });
        if ((await unreadOf(C, owners[C] as Account)) !== 1)
          throw new Error("the server's count isn't 1");
        // The shell polls at once on load (then every minute, and on focus and online).
        await page.reload();
        await until("C's tile to read 1 unread", async () =>
          (await tile(page, C).getAttribute("aria-label"))?.startsWith(`${NAME[C]}, 1 unread`),
        );
        if ((await iframe(page, C).count()) > 0) throw new Error("C's frame was mounted");
        return (await tile(page, C).getAttribute("aria-label")) ?? "";
      },
    );
    await step("live: the hidden B frame's unread updates B's pill only", async () => {
      await tile(page, B).click();
      await inboxHeading(page, B).waitFor({ timeout: STEP_MS });
      await tile(page, A).click();
      await urlIs(page, `/w/${hostA}/tasks`);
      if (!(await iframe(page, B).isHidden())) throw new Error("B isn't hidden");
      await mentionOwner(B, owners[B] as Account, others[B] as { account?: Account });
      await until("B's tile to read 1 unread", async () =>
        (await tile(page, B).getAttribute("aria-label"))?.startsWith(`${NAME[B]}, 1 unread`),
      );
      const a = (await tile(page, A).getAttribute("aria-label")) ?? "";
      if (/unread/.test(a)) throw new Error(`A's tile reads ${a}`);
      const title = await page.title();
      if (!title.startsWith("(2) ")) throw new Error(`the title is "${title}"`);
      return `title "${title}"`;
    });

    // ---- The switch keys in the installed app (design §2.4) ----
    const mod = "Control"; // Every engine here runs on Linux, where the platform's modifier is Ctrl.
    await step("in a browser tab, Ctrl+2 doesn't switch", async () => {
      await tile(page, A).focus();
      await page.keyboard.press(`${mod}+2`);
      await page.waitForTimeout(1000);
      if (shellHref(page) !== `/w/${hostA}/tasks`)
        throw new Error(`it moved to ${shellHref(page)}`);
      return undefined;
    });
    if (browserName !== "chromium") {
      const why = `${browserName} can't install the app or emulate display-mode: standalone`;
      record("installed app: Ctrl+2 from the shell switches to the 2nd workspace", "skip", why);
      record("installed app: Ctrl+1 forwarded from the frame switches to the 1st", "skip", why);
    } else {
      let app: Page | null = null;
      await step("installed app: Ctrl+2 from the shell switches to the 2nd workspace", async () => {
        app = await openInstalledApp(context, page, `/w/${hostA}/tasks`);
        app.on("console", (m) => {
          if (m.type() === "error" || m.type() === "warning")
            consoleLines.push(`${m.type()}: ${m.text().slice(0, 300)}`);
        });
        if (!(await app.evaluate(() => matchMedia("(display-mode: standalone)").matches)))
          throw new Error("the app window isn't standalone");
        await frameLocator(app, A)
          .getByRole("heading", { name: "Tasks", level: 1 })
          .waitFor({ timeout: STEP_MS });
        await tile(app, A).focus();
        await app.keyboard.press(`${mod}+2`);
        await urlIs(app, `/w/${hostB}/inbox`);
        return "in the app window opened by CDP's PWA.launch";
      });
      await step("installed app: Ctrl+1 forwarded from the frame switches to the 1st", async () => {
        if (!app) throw new Error("no app window");
        const w: Page = app;
        await inboxHeading(w, B).click({ timeout: STEP_MS });
        await w.keyboard.press(`${mod}+1`);
        await urlIs(w, `/w/${hostA}/tasks`);
        return undefined;
      });
      await (app as Page | null)?.close();
    }

    // ---- The workspace menu: Move up / down, Mute ----
    await step("the tile's menu: Move down puts A after B, Move up puts it back", async () => {
      await tileMenu(page, A);
      if ((await openMenu(page).getByRole("menuitem", { name: "Move up" }).count()) > 0)
        throw new Error("the first tile offers Move up");
      await shot(page, "desktop-light-workspace-menu");
      await choose(page, "Move down");
      await until("the order B, A, C", async () => {
        const n = await tileNames(page);
        return n[0]?.startsWith(NAME[B] ?? "") && n[1]?.startsWith(NAME[A] ?? "");
      });
      const stored = (await storedWorkspaces(page)).sort((x, y) => x.order - y.order);
      if (stored[0]?.host !== hostB) throw new Error("the stored order didn't change");
      await tileMenu(page, A);
      await choose(page, "Move up");
      await until("the order A, B, C", async () => {
        const n = await tileNames(page);
        return n[0]?.startsWith(NAME[A] ?? "") && n[1]?.startsWith(NAME[B] ?? "");
      });
      return undefined;
    });
    await step("the tile's menu: Mute notifications marks A muted", async () => {
      await tileMenu(page, A);
      await choose(page, "Mute notifications");
      await until("A's tile to read Muted", async () =>
        (await tile(page, A).getAttribute("aria-label"))?.endsWith("Muted"),
      );
      return (await tile(page, A).getAttribute("aria-label")) ?? "";
    });

    // ---- Sign out (the frame shows its sign-in under the trust bar) ----
    await step("Sign out of Bravo: B's frame shows its sign-in under the trust bar", async () => {
      await tile(page, B).click();
      await inboxHeading(page, B).waitFor({ timeout: STEP_MS });
      await tileMenu(page, B);
      await shot(page, "desktop-light-workspace-menu-sign-out");
      await choose(page, `Sign out of ${NAME[B]}`);
      const bar = await trustBar(page, B);
      await bar.getByText(`Signed out of ${NAME[B]}`).waitFor({ timeout: STEP_MS });
      await frameLocator(page, B).getByLabel("Email").waitFor({ timeout: STEP_MS });
      const stored = (await storedWorkspaces(page)).find((w) => w.host === hostB);
      if (stored?.hasToken) throw new Error("B's token is still stored");
      return undefined;
    });
    await shot(page, "desktop-light-signed-out");
    await step("signing in again in the frame stores a token and the trust bar goes", async () => {
      await signInInFrame(page, B, owners[B] as Account);
      await until("B's token", async () =>
        (await storedWorkspaces(page)).find((w) => w.host === hostB && w.hasToken),
      );
      await until(
        "the trust bar to go",
        async () => (await (await trustBar(page, B)).count()) === 0,
      );
      return undefined;
    });
    // Back to A, so B is a hidden live frame with its unread again.
    await tile(page, A).click();
    await urlIs(page, new RegExp(`^/w/${hostA}/`));

    // ---- Review Focus 2: a server that stopped ----
    const fronts = (globalThis as unknown as { __fronts: Map<string, import("node:https").Server> })
      .__fronts;
    await step("C's server stops: opening C shows Unreachable with Try again and ⋯", async () => {
      const front = fronts.get(C);
      if (front) await stop(front);
      fronts.delete(C);
      await tile(page, C).click();
      await urlIs(page, new RegExp(`^/w/${hostC}/`));
      await page.getByText(`Can't reach ${NAME[C]}.`).waitFor({ timeout: UNREACHABLE_MS });
      await page.getByText(`${hostC} didn't answer.`, { exact: false }).waitFor();
      await page.getByRole("button", { name: "Try again" }).waitFor();
      await page.getByRole("link", { name: "Open in its own tab" }).waitFor();
      await page.getByRole("button", { name: "More actions" }).waitFor();
      await until("C's tile to read Can't reach it", async () =>
        (await tile(page, C).getAttribute("aria-label"))?.endsWith("Can't reach it"),
      );
      return (await tile(page, C).getAttribute("aria-label")) ?? "";
    });
    await shot(page, "desktop-light-rail");
    await step("Try again re-checks and it stays Unreachable", async () => {
      await page.getByRole("button", { name: "Try again" }).click();
      await page.getByText(`Can't reach ${NAME[C]}.`).waitFor({ timeout: STEP_MS });
      return undefined;
    });
    await step("the unreachable panel's ⋯ opens the workspace menu with Remove…", async () => {
      await page.getByRole("button", { name: "More actions" }).click();
      await openMenu(page)
        .getByRole("menuitem", { name: `Remove ${NAME[C]}…` })
        .waitFor({ timeout: STEP_MS });
      await shot(page, "desktop-light-unreachable-menu");
      await closeMenu(page);
      return undefined;
    });
    await step("the app menu: Theme, About and the version", async () => {
      await rail(page).getByRole("button", { name: "App settings" }).click();
      const menu = openMenu(page);
      for (const t of ["System", "Light", "Dark"])
        await menu.getByRole("menuitemradio", { name: t }).waitFor({ timeout: STEP_MS });
      await menu.getByText(/Brownie app .* · contract 1$/).waitFor();
      await shot(page, "desktop-light-app-menu");
      await closeMenu(page);
      return undefined;
    });

    // ---- Theme: the shell's choice reaches the frames ----
    await step("the app menu's Dark reaches the shell and the frames (data-theme)", async () => {
      await tile(page, B).click();
      await inboxHeading(page, B).waitFor({ timeout: STEP_MS });
      await setTheme(page, "Dark");
      for (const o of [A, B]) {
        await until(
          `${NAME[o]}'s frame to be dark`,
          async () =>
            (await frameOf(page, o)?.evaluate(() => document.documentElement.dataset.theme)) ===
            "dark",
        );
      }
      return undefined;
    });
    await shot(page, "desktop-dark-workspace");
    await tile(page, C).click();
    await page.getByText(`Can't reach ${NAME[C]}.`).waitFor({ timeout: UNREACHABLE_MS });
    await shot(page, "desktop-dark-rail");
    await page.getByRole("button", { name: "More actions" }).click();
    await openMenu(page).waitFor();
    await shot(page, "desktop-dark-unreachable-menu");
    await closeMenu(page);
    await tileMenu(page, B);
    await shot(page, "desktop-dark-workspace-menu");
    await closeMenu(page);
    await rail(page).getByRole("button", { name: "App settings" }).click();
    await openMenu(page).waitFor();
    await shot(page, "desktop-dark-app-menu");
    await closeMenu(page);
    await page.goto(`${SHELL}/add`);
    await page.getByLabel("Server address").waitFor();
    await shot(page, "desktop-dark-add");

    // ---- The phone (375px): no rail, the 48px header, the switcher drawer ----
    await page.setViewportSize({ width: 375, height: 812 });
    for (const theme of ["dark", "light"] as const) {
      const t = theme === "dark" ? "Dark" : "Light";
      await step(
        `phone (${theme}): no rail; the add page has the 48px "Brownie" header`,
        async () => {
          await page.goto(`${SHELL}/add`);
          await page.getByLabel("Server address").waitFor({ timeout: STEP_MS });
          if (await rail(page).isVisible()) throw new Error("the rail shows");
          const header = page.getByRole("banner");
          const box = await header.boundingBox();
          if (!box || Math.round(box.height) !== 48)
            throw new Error(`the header is ${box?.height}px`);
          await header.getByRole("button", { name: "Brownie, Workspaces" }).waitFor();
          return undefined;
        },
      );
      await shot(page, `phone-${theme}-add`);
      await step(
        `phone (${theme}): the unreachable workspace has the header with its name`,
        async () => {
          await page.goto(`${SHELL}/w/${hostC}/`);
          await page.getByText(`Can't reach ${NAME[C]}.`).waitFor({ timeout: UNREACHABLE_MS });
          await page
            .getByRole("banner")
            .getByRole("button", { name: `${NAME[C]}, Workspaces` })
            .waitFor();
          await iconIs(page.getByRole("banner"), 28);
          return undefined;
        },
      );
      await shot(page, `phone-${theme}-unreachable`);
      await step(
        `phone (${theme}): the header opens the switcher drawer with every workspace`,
        async () => {
          await page.getByRole("banner").getByRole("button").click();
          const drawer = page.getByRole("dialog", { name: "Workspaces" });
          await drawer.waitFor({ timeout: STEP_MS });
          for (const o of [A, B, C])
            await drawer
              .getByRole("button", { name: new RegExp(`^${escapeRe(NAME[o] ?? "")}`) })
              .first()
              .waitFor();
          const current = drawer.locator('button[aria-current="true"]');
          if (!(await current.textContent())?.startsWith(NAME[C] ?? ""))
            throw new Error("the current row isn't Charlie's");
          await iconIs(current, 40);
          await page.waitForTimeout(600); // the drawer's slide-in
          return undefined;
        },
      );
      await shot(page, `phone-${theme}-drawer`);
      if (theme === "dark") {
        await step("phone: the drawer's row ⋯ opens the workspace menu as a sheet", async () => {
          await page
            .getByRole("dialog", { name: "Workspaces" })
            .getByRole("button", { name: `More actions, ${NAME[B]}` })
            .click();
          // On a phone the adaptive menu is a bottom sheet titled with the workspace's name, its items buttons.
          const sheet = page.getByRole("dialog", { name: NAME[B] });
          for (const item of [`Sign out of ${NAME[B]}`, `Remove ${NAME[B]}…`])
            await sheet.getByRole("button", { name: item }).waitFor({ timeout: STEP_MS });
          await page.waitForTimeout(600); // the sheet's slide-in
          await shot(page, "phone-dark-workspace-menu");
          await sheet.getByRole("button", { name: "Cancel" }).click();
          await sheet.waitFor({ state: "detached", timeout: STEP_MS });
          return undefined;
        });
      }
      await step(`phone (${theme}): a drawer row switches and the drawer closes`, async () => {
        const drawer = page.getByRole("dialog", { name: "Workspaces" });
        if (!(await drawer.isVisible())) await page.getByRole("banner").getByRole("button").click();
        await drawer
          .getByRole("button", { name: new RegExp(`^${NAME[B]}`) })
          .first()
          .click();
        await urlIs(page, `/w/${hostB}/inbox`);
        await drawer.waitFor({ state: "hidden", timeout: STEP_MS });
        await inboxHeading(page, B).waitFor({ timeout: STEP_MS });
        if ((await page.getByRole("banner").count()) > 0)
          throw new Error("a header over a live frame");
        return undefined;
      });
      await shot(page, `phone-${theme}-workspace`);
      await step(
        `phone (${theme}): the drawer's Theme row switches to ${theme === "dark" ? "Light" : "Dark"}`,
        async () => {
          await page.goto(`${SHELL}/add`);
          await page.getByRole("banner").getByRole("button").click();
          const drawer = page.getByRole("dialog", { name: "Workspaces" });
          await drawer.waitFor({ timeout: STEP_MS });
          const next = theme === "dark" ? "Light" : "Dark";
          await drawer.locator("label").filter({ hasText: next }).click();
          await until(
            "the shell's theme",
            async () =>
              (await page.evaluate(() => document.documentElement.dataset.theme)) ===
              next.toLowerCase(),
          );
          await page.keyboard.press("Escape");
          await drawer.waitFor({ state: "hidden", timeout: STEP_MS });
          return `${t} → ${next}`;
        },
      );
    }
    await setThemeOnPhone(page, "Light");
    await page.setViewportSize({ width: 1280, height: 800 });

    // ---- Remove… with the confirm ----
    await step("Remove… the current workspace (C) asks first, then opens the next", async () => {
      await page.goto(`${SHELL}/w/${hostC}/`);
      await page.getByText(`Can't reach ${NAME[C]}.`).waitFor({ timeout: UNREACHABLE_MS });
      await page.getByRole("button", { name: "More actions" }).click();
      await choose(page, `Remove ${NAME[C]}…`);
      const dialog = page.getByRole("alertdialog").or(page.getByRole("dialog"));
      await dialog.getByText(`Remove ${NAME[C]} from this app?`).waitFor({ timeout: STEP_MS });
      await shot(page, "desktop-light-remove-confirm");
      await dialog.getByRole("button", { name: `Remove ${NAME[C]}` }).click();
      await urlIs(page, new RegExp(`^/w/(${hostA}|${hostB})/`));
      const stored = await storedWorkspaces(page);
      if (stored.some((w) => w.host === hostC)) throw new Error("C is still stored");
      await until("the rail to have two tiles", async () => (await tileNames(page)).length === 2);
      return `opened ${shellHref(page)}`;
    });
    await step("removing the rest from the tile menu ends at first run", async () => {
      for (const o of [B, A]) {
        await tileMenu(page, o);
        await choose(page, `Remove ${NAME[o]}…`);
        const dialog = page.getByRole("alertdialog").or(page.getByRole("dialog"));
        await dialog.getByRole("button", { name: `Remove ${NAME[o]}` }).click({ timeout: STEP_MS });
        await until(
          `${NAME[o]} removed`,
          async () => !(await storedWorkspaces(page)).some((w) => w.host === hostOf(o)),
        );
      }
      await page
        .getByRole("heading", { name: "Add your Brownie server" })
        .waitFor({ timeout: STEP_MS });
      if (await rail(page).isVisible()) throw new Error("the rail shows at first run");
      await urlIs(page, "/");
      return undefined;
    });
    await shot(page, "desktop-light-first-run");

    await step("no CSP or Trusted Types violation in the whole run", async () => {
      const bad = consoleLines.filter((l) =>
        /content.security.policy|securitypolicyviolation|trusted.?type|TrustedHTML|TrustedScript|Refused to (load|execute|frame|connect|apply|create)/i.test(
          l,
        ),
      );
      if (bad.length > 0) throw new Error(bad.slice(0, 5).join(" | "));
      return `${consoleLines.length} other console errors/warnings`;
    });
    // The control: the check above can only pass honestly if a violation would have been heard.
    await step("control: a deliberate Trusted Types violation is enforced and heard", async () => {
      const before = consoleLines.length;
      const threw = await page.evaluate(() => {
        try {
          document.createElement("div").innerHTML = "<b>x</b>";
          return false;
        } catch {
          return true;
        }
      });
      if (!threw)
        throw new Error("a plain string reached innerHTML: Trusted Types aren't enforced");
      await until("the violation in the console", async () =>
        consoleLines.slice(before).some((l) => /securitypolicyviolation|trusted.?type/i.test(l)),
      );
      return "innerHTML with a string threw and was reported";
    });
  } finally {
    await context.close();
  }
}

/**
 * Installs the shell as an app and opens it at `path` in its own window (Chromium only: CDP's PWA domain, in the full
 * browser's headless mode). Its document matches `display-mode: standalone`, as the installed app's does.
 */
async function openInstalledApp(context: BrowserContext, page: Page, path: string): Promise<Page> {
  const cdp = await context.newCDPSession(page);
  const manifestId = `${SHELL}/`;
  await cdp.send("PWA.install", { manifestId, installUrlOrBundleUrl: manifestId });
  await cdp.send("PWA.changeAppUserSettings", { manifestId, displayMode: "standalone" });
  const opened = context.waitForEvent("page", { timeout: STEP_MS });
  await cdp.send("PWA.launch", { manifestId, url: `${SHELL}${path}` });
  const app = await opened;
  await app.waitForLoadState();
  await cdp.detach();
  return app;
}

/** The theme back from the phone's drawer row (the steps above left it on the other one). */
async function setThemeOnPhone(page: Page, theme: "Light" | "Dark") {
  if ((await page.evaluate(() => document.documentElement.dataset.theme)) === theme.toLowerCase())
    return;
  await page.goto(`${SHELL}/add`);
  await page.getByRole("banner").getByRole("button").click();
  const drawer = page.getByRole("dialog", { name: "Workspaces" });
  await drawer.locator("label").filter({ hasText: theme }).click();
  await page.keyboard.press("Escape");
}

// ---- The add code (plan Task 15; spec §5.3, design §9.3): an invite, the app step, the claim ----

/** Every page of `context`, popups included, reports its CSP and Trusted Types violations and console errors. */
async function watch(context: BrowserContext) {
  await context.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (e) => {
      console.error(
        `[securitypolicyviolation] ${e.violatedDirective} blocked ${e.blockedURI} in ${location.origin} (${e.sample})`,
      );
    });
  });
  const listen = (p: Page) => {
    p.on("console", (m) => {
      if (m.type() === "error" || m.type() === "warning")
        consoleLines.push(`${m.type()}: ${m.text().slice(0, 300)}`);
    });
    p.on("pageerror", (e) => consoleLines.push(`pageerror: ${e.message.slice(0, 300)}`));
  };
  for (const p of context.pages()) listen(p);
  context.on("page", listen);
}

type Seen = { page: Page | null; method: string; path: string; status?: number };

/**
 * What `context`'s pages ask A's /api/shell routes, and the links the browser mints (kept in memory for the later
 * steps, their codes added to the secrets at once: never printed).
 */
function track(context: BrowserContext) {
  const seen: Seen[] = [];
  const minted: string[] = [];
  const pageOf = (r: import("playwright-core").Request) => {
    try {
      return r.frame().page();
    } catch {
      return null;
    }
  };
  context.on("request", (r) => {
    const u = new URL(r.url());
    if (u.origin === A && u.pathname.startsWith("/api/shell"))
      seen.push({ page: pageOf(r), method: r.method(), path: u.pathname });
  });
  context.on("response", async (r) => {
    const u = new URL(r.url());
    if (u.origin !== A || !u.pathname.startsWith("/api/shell")) return;
    const req = [...seen]
      .reverse()
      .find((s) => s.path === u.pathname && s.method === r.request().method() && !s.status);
    if (req) req.status = r.status();
    if (u.pathname === "/api/shell/codes" && r.request().method() === "POST") {
      const url = ((await r.json().catch(() => null)) as { url?: string } | null)?.url;
      if (url) {
        keep(codeOf(url));
        minted.push(url);
      }
    }
  });
  return {
    seen,
    minted,
    claims: () => seen.filter((s) => s.path === "/api/shell/claim" && s.method === "POST"),
  };
}

const codeOf = (link: string) => new URLSearchParams(new URL(link).hash.slice(1)).get("code") ?? "";

/** A page's path and search, and whether it has a fragment: never the fragment itself (it may hold a code). */
const safeHref = (page: Page) => {
  const u = new URL(page.url());
  return `${u.pathname}${u.search}${u.hash ? "#…" : ""}`;
};

async function safeUrlIs(page: Page, expected: RegExp) {
  await until(`the address to match ${expected}`, async () => expected.test(safeHref(page))).catch(
    (error: Error) => {
      throw new Error(`${error.message}; it reads ${safeHref(page)}`);
    },
  );
}

/** Mints an add link through the API with a session's bearer token, as the web app's menu item does. */
async function mintApi(token: string): Promise<string> {
  const res = await api(A, "/api/shell/codes", { method: "POST", bearer: token });
  const url = (res.json as { url?: string } | null)?.url;
  if (res.status !== 201 || !url) throw new Error(`minting answered ${res.status}`);
  keep(codeOf(url));
  return url;
}

/** Claims a code through the API from the shell's origin, as the shell does; the session it makes is kept secret. */
async function claimApi(code: string): Promise<number> {
  const res = await api(A, "/api/shell/claim", { method: "POST", body: { code }, from: SHELL });
  const token = (res.json as { token?: string } | null)?.token;
  if (token) keep(token);
  return res.status;
}

type Look = { viewport: "desktop" | "phone"; theme: "light" | "dark" };
const LOOKS: readonly Look[] = [
  { viewport: "desktop", theme: "light" },
  { viewport: "desktop", theme: "dark" },
  { viewport: "phone", theme: "light" },
  { viewport: "phone", theme: "dark" },
];
const shotFiles: string[] = [];

async function setLook(page: Page, look: Look) {
  await page.setViewportSize(
    look.viewport === "desktop" ? { width: 1280, height: 800 } : { width: 375, height: 812 },
  );
  await page.emulateMedia({ colorScheme: look.theme, reducedMotion: "reduce" });
}

/** Whether any secret the run holds is in the page's text or a field's value, in any of its frames. */
async function showsSecret(page: Page): Promise<boolean> {
  for (const frame of page.frames()) {
    const text = await frame
      .evaluate(() =>
        [
          document.body?.textContent ?? "",
          document.title,
          ...Array.from(
            document.querySelectorAll("input, textarea"),
            (e) => (e as HTMLInputElement).value,
          ),
        ].join("\n"),
      )
      .catch(() => "");
    for (const s of secrets) if (text.includes(s)) return true;
  }
  return false;
}

/**
 * Shoots `page` in every look (desktop 1280×800 and phone 375 wide, light and dark, reduced motion) as
 * `<name>-<viewport>-<theme>.png`, `prepare` putting the UI back in each; a shot that would show a secret is not
 * taken (a FAIL). The page is left in the desktop light look.
 */
async function looks(page: Page, name: string, prepare?: (look: Look) => Promise<void>) {
  if (!SHOTS || browserName !== "chromium") return;
  mkdirSync(SHOTS, { recursive: true });
  for (const look of LOOKS) {
    const file = `${name}-${look.viewport}-${look.theme}.png`;
    try {
      await setLook(page, look);
      if (prepare) await prepare(look);
      await page.waitForTimeout(500);
      if (await showsSecret(page))
        throw new Error("a code, invite or token is on screen: not taken");
      await page.screenshot({ path: path.join(SHOTS, file) });
      shotFiles.push(file);
    } catch (error) {
      record(`shot ${file}`, false, error instanceof Error ? error.message.split("\n")[0] : "");
    }
  }
  await setLook(page, LOOKS[0] as Look);
}

const toast = (page: Page) => page.getByText(/^Added .* · signed in as /);

/** Whether the toast is drawn on screen and on top (what is at its centre is the toast), and where it is. */
async function toastOnTop(page: Page): Promise<{ ok: boolean; where: string }> {
  return toast(page).evaluate((el) => {
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    const at = document.elementFromPoint(x, y);
    const inside = r.width > 0 && x >= 0 && y >= 0 && x <= innerWidth && y <= innerHeight;
    const where = `at ${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}×${Math.round(r.height)} in ${innerWidth}×${innerHeight}; on top: ${at ? at.tagName.toLowerCase() : "nothing"}; the toaster's bottom: ${(() => {
      const ol = el.closest("ol");
      return ol ? `${getComputedStyle(ol).bottom} (${ol.getAttribute("style") ?? ""})` : "no list";
    })()}`;
    return {
      ok:
        inside &&
        at !== null &&
        (el.contains(at) || at.contains(el) || el.closest("li")?.contains(at) === true),
      where,
    };
  });
}

/** On a fresh device (no workspaces), a used, expired or refused code falls back to the frame's own sign-in. */
async function fallsBack(page: Page, seen: ReturnType<typeof track>, status: number) {
  const before = seen.claims().length;
  const cont = page.getByRole("button", { name: "Continue" });
  await cont.waitFor({ timeout: STEP_MS });
  if (!(await cont.evaluate((el) => el === document.activeElement)))
    throw new Error("Continue isn't focused");
  await page.keyboard.press("Enter");
  const bar = await trustBar(page, A);
  await bar.getByText("Signing in to").waitFor({ timeout: STEP_MS });
  await frameLocator(page, A).getByLabel("Email").waitFor({ timeout: STEP_MS });
  const claims = seen.claims().slice(before);
  await until("the claim's answer", async () => claims.every((c) => c.status !== undefined));
  if (claims.length !== 1 || claims[0]?.status !== status)
    throw new Error(`claims: ${claims.map((c) => c.status).join(", ") || "none"}`);
  await page.waitForTimeout(1500);
  if ((await toast(page).count()) > 0) throw new Error("a toast says it was added");
  const stored = await storedWorkspaces(page);
  if (stored.some((w) => w.hasToken)) throw new Error("a token was stored");
  return `claim ${status}, the frame's sign-in under the trust bar, no toast`;
}

async function runAddCode(context: BrowserContext, fresh: () => Promise<BrowserContext>) {
  await watch(context);
  const net = track(context);
  const server = await context.newPage();
  const extra: BrowserContext[] = [];
  const hex = randomBytes(4).toString("hex");
  const person = {
    name: "E2E Newcomer",
    handle: `newcomer${hex}`,
    email: `newcomer-${hex}@e2e.example`,
    password: keep(`e2e-${randomBytes(12).toString("hex")}`),
  };
  let owner: Account | null = null;
  let invite = "";
  let expiring: { link: string; at: number } | null = null;
  await step("fixture: A has an owner, a team name and an invite (API)", async () => {
    owner = await bootstrap(A);
    const res = await api(A, "/api/invites", { method: "POST", bearer: owner.token });
    invite = (res.json as { link?: string } | null)?.link ?? "";
    if (res.status !== 201 || !invite) throw new Error(`the invite answered ${res.status}`);
    keep(new URL(invite).searchParams.get("invite") ?? "");
    // A code to let expire: minted now, opened once its 2 minutes are over.
    expiring = { link: await mintApi(owner.token), at: Date.now() };
    return NAME[A];
  });

  try {
    // ---- (a) The invite, the app step, the arrival and the claim ----
    await step("invite: the new person signs up through the link on A's own tab", async () => {
      await server.goto(invite);
      await server.getByLabel("Name").fill(person.name, { timeout: STEP_MS });
      await server.getByLabel("Handle").fill(person.handle);
      await server.getByLabel("Email").fill(person.email);
      await server.getByLabel("Password").fill(person.password);
      await server.getByRole("button", { name: "Sign up" }).click();
      return undefined;
    });
    await step('invite: the full-screen "You\'re in." step comes before onboarding', async () => {
      await server
        .getByRole("heading", { name: "You're in.", level: 1 })
        .waitFor({ timeout: STEP_MS });
      await server.getByRole("button", { name: "Open in the Brownie app" }).waitFor();
      await server.getByRole("button", { name: "Continue in the browser" }).waitFor();
      await server.getByText(`Open ${NAME[A]} in the Brownie app`, { exact: false }).waitFor();
      return `at ${safeHref(server)}`;
    });
    await looks(server, "invite-step");

    let arrival: Page | null = null;
    await step(
      "Open in the Brownie app: a new tab opens the shell at /add?server=<host>",
      async () => {
        const opened = context.waitForEvent("page", { timeout: STEP_MS });
        await server.getByRole("button", { name: "Open in the Brownie app" }).click();
        const tab = await opened;
        arrival = tab;
        await until("the shell in the new tab", async () => tab.url().startsWith(`${SHELL}/`));
        await tab.getByRole("button", { name: "Continue" }).waitFor({ timeout: STEP_MS });
        await safeUrlIs(tab, new RegExp(`^/add\\?server=${escapeRe(hostA)}$`));
        return `at ${safeHref(tab)}`;
      },
    );
    if (!arrival) throw new Error("no arrival tab");
    const tab: Page = arrival;
    await step("arrival: the code is gone from the address and the history entry", async () => {
      const out = await tab.evaluate(() => {
        const nav = (window as unknown as { navigation?: { entries(): { url: string }[] } })
          .navigation;
        return {
          hash: location.hash,
          href: location.href.includes("code="),
          state: JSON.stringify(history.state ?? null).includes("code"),
          entries: nav ? nav.entries().filter((e) => e.url.includes("code=")).length : null,
        };
      });
      if (out.hash !== "" || out.href) throw new Error("the address still has a fragment");
      if (out.state) throw new Error("the history entry's state holds the code");
      if (out.entries !== null && out.entries > 0)
        throw new Error(`${out.entries} history entries hold the code`);
      return `location.hash is ''${out.entries === null ? "; no Navigation API to list entries" : "; no history entry holds it"}`;
    });
    await step("arrival: the field holds the server, Continue is focused", async () => {
      const value = await tab.getByLabel("Server address").inputValue();
      if (value !== hostA) throw new Error(`the field reads ${value}`);
      const focused = await tab
        .getByRole("button", { name: "Continue" })
        .evaluate((el) => el === document.activeElement);
      if (!focused) throw new Error("Continue isn't focused");
      return undefined;
    });
    await step("arrival: nothing is claimed or discovered before Continue", async () => {
      await tab.waitForTimeout(1500);
      const asked = net.seen.filter((s) => s.page === tab);
      if (asked.length > 0) throw new Error(`asked ${asked.map((s) => `${s.method} ${s.path}`)}`);
      if (net.claims().length > 0) throw new Error("a claim was made");
      return "no request to A's /api/shell or /api/shell/claim";
    });
    const l1 = net.minted[0];
    await looks(tab, "arrival-code");

    // While shooting, the claim is held a moment so its state can be seen (a test delay, nothing else changes).
    const holding = Boolean(SHOTS && browserName === "chromium");
    if (holding)
      await tab.route(`${A}/api/shell/claim`, async (route) => {
        await new Promise((r) => setTimeout(r, 8000));
        await route.continue();
      });
    await step("Continue claims the code once and opens the workspace signed in", async () => {
      await tab.keyboard.press("Enter");
      if (holding) {
        await until("the claim to start", async () => net.claims().length > 0);
        await looks(tab, "claiming");
      }
      await safeUrlIs(tab, new RegExp(`^/w/${escapeRe(hostA)}/`));
      const t = toast(tab);
      await t.waitFor({ timeout: STEP_MS });
      await t.hover();
      const text = (await t.textContent())?.trim();
      const want = `Added ${NAME[A]} · signed in as ${person.name} (${person.email}).`;
      if (text !== want) throw new Error(`the toast reads "${text}"`);
      const seen = await toastOnTop(tab);
      if (!seen.ok) throw new Error(`the toast isn't on screen: ${seen.where}`);
      return `the toast: "${text}"`;
    });
    if (holding) await tab.unroute(`${A}/api/shell/claim`);
    await step("claimed: the frame lands on the server's next page as the new person", async () => {
      const claims = net.claims();
      if (claims.length !== 1 || claims[0]?.status !== 200)
        throw new Error(`claims: ${claims.map((c) => c.status).join(", ")}`);
      if ((await (await trustBar(tab, A)).count()) > 0) throw new Error("a trust bar shows");
      const stored = await until("the stored record", async () =>
        (await storedWorkspaces(tab)).find((w) => w.host === hostA && w.hasToken),
      );
      const frame = await until("A's frame", async () => frameOf(tab, A));
      await until(
        "the frame to leave the sign-in",
        async () => !/^\/sign-(in|up)/.test(new URL(frame.url()).pathname),
      );
      await frameLocator(tab, A).getByRole("heading", { level: 1 }).first().waitFor();
      const handle = await frame.evaluate(async () => {
        const raw = localStorage.getItem("bwn-frame-token");
        const token = raw ? (JSON.parse(raw) as { token?: string }).token : undefined;
        const res = await fetch("/api/me", { headers: { authorization: `Bearer ${token}` } });
        return ((await res.json()) as { handle?: string }).handle;
      });
      if (handle !== person.handle) throw new Error(`signed in as ${handle}`);
      const minting = await server.evaluate(async () => (await fetch("/api/me")).status);
      if (minting !== 200) throw new Error(`the minting tab's session answers ${minting}`);
      return `frame at ${new URL(frame.url()).pathname}, URL ${safeHref(tab)}, lastPath ${stored.lastPath}; the minting tab is still signed in`;
    });

    // ---- (d) The plugin's own endpoints are refused from the browser ----
    await step(
      "the plugin's /api/auth/one-time-token/verify is refused from the browser",
      async () => {
        const out = await server.evaluate(async () => {
          const mint = await fetch("/api/shell/codes", { method: "POST" });
          const { url } = (await mint.json()) as { url: string };
          const code = new URLSearchParams(new URL(url).hash.slice(1)).get("code") ?? "";
          const verify = await fetch("/api/auth/one-time-token/verify", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ token: code }),
          });
          const generate = await fetch("/api/auth/one-time-token/generate");
          return { mint: mint.status, verify: verify.status, generate: generate.status, code };
        });
        keep(out.code);
        if (out.mint !== 201) throw new Error(`minting answered ${out.mint}`);
        if (out.verify !== 404) throw new Error(`verify answered ${out.verify}`);
        if (out.generate !== 404) throw new Error(`generate answered ${out.generate}`);
        // The refused verify consumed nothing: the code still claims (once).
        const claimed = await claimApi(out.code);
        if (claimed !== 200) throw new Error(`the code then claimed ${claimed}`);
        return "verify 404, generate 404; the code still claimed 200 afterwards";
      },
    );

    // The toast lasts 5 s and a phone's toaster is another one: each look is its own claim on a new device, shot
    // as the toast shows (shots only: 4 more claims, under the 10 a minute the rate-limit step counts on).
    if (SHOTS && browserName === "chromium")
      for (const look of LOOKS) {
        const file = `claim-success-${look.viewport}-${look.theme}.png`;
        const ctx = await fresh();
        try {
          await watch(ctx);
          const page = await ctx.newPage();
          await setLook(page, look);
          const link = await server.evaluate(async () => {
            const res = await fetch("/api/shell/codes", { method: "POST" });
            return ((await res.json()) as { url: string }).url;
          });
          keep(codeOf(link));
          await page.goto(link);
          await page.getByRole("button", { name: "Continue" }).click({ timeout: STEP_MS });
          await toast(page).waitFor({ timeout: STEP_MS });
          await frameLocator(page, A).getByRole("heading", { level: 1 }).first().waitFor();
          await page.waitForTimeout(500);
          const seen = await toastOnTop(page);
          if (!seen.ok)
            record(
              `claim success (${look.viewport}): the toast shows on screen`,
              false,
              seen.where,
            );
          if (await showsSecret(page)) throw new Error("a code, invite or token is on screen");
          await page.screenshot({ path: path.join(SHOTS, file) });
          shotFiles.push(file);
        } catch (error) {
          record(`shot ${file}`, false, error instanceof Error ? error.message.split("\n")[0] : "");
        } finally {
          await ctx.close();
        }
      }

    // ---- (c) The user menu's Open in the Brownie app ----
    await step("fixture: the new person skips onboarding (their own session)", async () => {
      const status = await server.evaluate(
        async () => (await fetch("/api/onboarding/skip", { method: "POST" })).status,
      );
      if (status !== 204) throw new Error(`skipping answered ${status}`);
      return undefined;
    });
    // The shell tabs opened since are in front: a menu in a background tab closes as it loses focus.
    await server.bringToFront();
    await server.goto(`${A}/inbox`);
    const userButton = () => server.getByRole("button", { name: new RegExp(person.name) }).last();
    const openUserMenu = async (look: Look) => {
      if ((await server.getByRole("menu").count()) > 0) {
        await server.keyboard.press("Escape");
        await server.getByRole("menu").waitFor({ state: "detached", timeout: STEP_MS });
      }
      // A phone's sidebar is a drawer, opened from the page header.
      const drawer = server.getByRole("dialog", { name: "Sidebar" });
      if (look.viewport === "phone" && !(await drawer.isVisible())) {
        await server.getByRole("button", { name: "Toggle Sidebar" }).first().click();
        await drawer.waitFor({ timeout: STEP_MS });
        await server.waitForTimeout(500);
      }
      await (look.viewport === "phone"
        ? drawer.getByRole("button", { name: new RegExp(person.name) })
        : userButton()
      ).click({ timeout: STEP_MS });
      await server
        .getByRole("menuitem", { name: "Open in the Brownie app" })
        .waitFor({ timeout: STEP_MS });
    };
    await step("the user menu on A's own tab has Open in the Brownie app", async () => {
      await server.getByRole("heading", { name: "Inbox", level: 1 }).waitFor({ timeout: STEP_MS });
      await openUserMenu(LOOKS[0] as Look);
      return undefined;
    });
    await looks(server, "user-menu-open-in-app", openUserMenu);
    let second: Page | null = null;
    await step("the user menu's item mints a link and opens the shell at /add", async () => {
      await openUserMenu(LOOKS[0] as Look);
      const before = net.minted.length;
      const opened = context.waitForEvent("page", { timeout: STEP_MS });
      await server.getByRole("menuitem", { name: "Open in the Brownie app" }).click();
      const t = await opened;
      second = t;
      await until("the shell in the new tab", async () => t.url().startsWith(`${SHELL}/`));
      await t.getByRole("button", { name: "Continue" }).waitFor({ timeout: STEP_MS });
      await safeUrlIs(t, new RegExp(`^/add\\?server=${escapeRe(hostA)}$`));
      if ((await t.evaluate(() => location.hash)) !== "") throw new Error("a fragment is left");
      await until("the minted link", async () => net.minted.length > before);
      return `at ${safeHref(t)}`;
    });
    const l2 = net.minted.at(-1);
    await step("an added server: Continue offers Open it and claims nothing", async () => {
      if (!second) throw new Error("no tab");
      const t: Page = second;
      const before = net.claims().length;
      await t.getByRole("button", { name: "Continue" }).click();
      await t
        .getByText(`${hostA} is already in your workspaces.`)
        .first()
        .waitFor({ timeout: STEP_MS });
      await t.getByRole("button", { name: "Open it" }).waitFor();
      await t.waitForTimeout(1000);
      if (net.claims().length !== before) throw new Error("a claim was made");
      await t.close();
      return undefined;
    });

    // ---- (b) A used and an expired code: the frame's own sign-in, no toast ----
    await step("a used code (the invite's link again, on a new device) falls back", async () => {
      if (!l1) throw new Error("the first link wasn't captured");
      const ctx = await fresh();
      extra.push(ctx);
      await watch(ctx);
      const seen = track(ctx);
      const page = await ctx.newPage();
      await page.goto(l1);
      return fallsBack(page, seen, 400);
    });
    await step("an expired code (over 2 minutes old, never claimed) falls back", async () => {
      if (!expiring) throw new Error("no code to let expire");
      const { link, at } = expiring as { link: string; at: number };
      const wait = at + 125_000 - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      const ctx = await fresh();
      extra.push(ctx);
      await watch(ctx);
      const seen = track(ctx);
      const page = await ctx.newPage();
      await page.goto(link);
      const detail = await fallsBack(page, seen, 400);
      await looks(page, "expired-code-fallback");
      return `waited ${Math.max(0, Math.round(wait / 1000))} s; ${detail}`;
    });

    // ---- A refused claim (429: the rate limit) falls back silently too ----
    await step("rate limit: bad claims from one address reach 429 within 11", async () => {
      const statuses: number[] = [];
      for (let i = 0; i < 11; i++) {
        statuses.push(await claimApi(randomBytes(32).toString("base64url")));
        if (statuses.at(-1) === 429) break;
      }
      if (statuses.at(-1) !== 429 || statuses.slice(0, -1).some((s) => s !== 400))
        throw new Error(`statuses ${statuses.join(", ")}`);
      return `${statuses.length - 1} × 400 then 429 (earlier claims in the minute count too)`;
    });
    await step("a rate-limited claim (a valid code) falls back silently", async () => {
      if (!l2) throw new Error("the menu's link wasn't captured");
      const ctx = await fresh();
      extra.push(ctx);
      await watch(ctx);
      const seen = track(ctx);
      const page = await ctx.newPage();
      await page.goto(l2);
      const detail = await fallsBack(page, seen, 429);
      await looks(page, "claim-rate-limited-fallback");
      return detail;
    });

    await step("no CSP or Trusted Types violation in the whole run", async () => {
      const bad = consoleLines.filter((l) =>
        /content.security.policy|securitypolicyviolation|trusted.?type|TrustedHTML|TrustedScript|Refused to (load|execute|frame|connect|apply|create)/i.test(
          l,
        ),
      );
      if (bad.length > 0) throw new Error(bad.slice(0, 5).join(" | "));
      return `${consoleLines.length} other console errors/warnings`;
    });
    await step("control: a deliberate Trusted Types violation is enforced and heard", async () => {
      const before = consoleLines.length;
      const threw = await tab.evaluate(() => {
        try {
          document.createElement("div").innerHTML = "<b>x</b>";
          return false;
        } catch {
          return true;
        }
      });
      if (!threw)
        throw new Error("a plain string reached innerHTML: Trusted Types aren't enforced");
      await until("the violation in the console", async () =>
        consoleLines.slice(before).some((l) => /securitypolicyviolation|trusted.?type/i.test(l)),
      );
      return "innerHTML with a string threw and was reported";
    });
    if (shotFiles.length > 0) console.log(`shots in ${SHOTS}: ${shotFiles.join(", ")}`);
  } finally {
    for (const c of extra) await c.close();
    await context.close();
  }
}

// ---- The fronts, then the browser ----
const names = [SHELL, ...SERVERS].map((o) => new URL(o).hostname);
TLS = ensureCert(CERTS, names);
const fronts = new Map<string, import("node:https").Server>();
(globalThis as unknown as { __fronts: typeof fronts }).__fronts = fronts;
fronts.set(SHELL, await startStatic({ dist: DIST, port: portOf(SHELL), tls: TLS }));
for (const o of SERVERS)
  fronts.set(o, await startProxy({ port: portOf(o), upstream: UP[o] as string, tls: TLS }));

const contextOptions = {
  viewport: { width: 1280, height: 800 },
  colorScheme: "light" as const,
  // Chromium trusts the run's certificate by its key (launch flags); the other engines need this.
  ignoreHTTPSErrors: browserName !== "chromium",
  // WebKit (the pinned image's, 27.2) stops answering a page once a service worker is registered, even an empty one
  // (the add-code flow's server tab; the shell flow's tab at the tile menu's Mute): no service workers in WebKit,
  // reported as a SKIP below. R30: the evidence is in the plan's "Deferred from PR4b".
  ...(browserName === "webkit" ? { serviceWorkers: "block" as const } : {}),
};
if (browserName === "webkit")
  record(
    "service workers in WebKit",
    "skip",
    "blocked: WebKit 27.2 (pinned image) hangs a page once any service worker is registered, even an empty script (R30)",
  );
let context: BrowserContext;
let browser: Browser | null = null;
let profile: string | null = null;
const chromiumArgs = [
  `--host-resolver-rules=${names.map((n) => `MAP ${n} 127.0.0.1`).join(", ")}`,
  `--ignore-certificate-errors-spki-list=${TLS.spki}`,
];
if (browserName === "chromium" && FLOW === "add-code") {
  // The full Chromium, as a browser of fresh contexts: the add-code flow starts devices that never saw the server.
  browser = await chromium.launch({
    channel: "chromium",
    headless: !args.headed,
    args: chromiumArgs,
  });
  context = await browser.newContext(contextOptions);
} else if (browserName === "chromium") {
  // The full Chromium (not the headless shell) in a throwaway profile: installing the app needs both.
  profile = mkdtempSync(path.join(tmpdir(), "shell-e2e-"));
  context = await chromium.launchPersistentContext(profile, {
    ...contextOptions,
    channel: "chromium",
    headless: !args.headed,
    args: chromiumArgs,
  });
} else {
  browser = await BROWSERS[browserName as "firefox" | "webkit"].launch({
    headless: !args.headed,
    ...(browserName === "firefox"
      ? { firefoxUserPrefs: { "network.dns.localDomains": names.join(",") } }
      : {}),
  });
  context = await browser.newContext(contextOptions);
}
console.log(
  `${browserName} ${context.browser()?.version() ?? ""} (${FLOW}): shell ${SHELL}, ${SERVERS.map((o) => hostOf(o)).join(", ")}`,
);
const freshContext = async () => {
  if (!browser) throw new Error("no browser for a fresh context");
  return browser.newContext(contextOptions);
};
try {
  if (FLOW === "add-code") await runAddCode(context, freshContext);
  else await run(context);
} catch (error) {
  record(
    "the run finished",
    false,
    error instanceof Error ? error.message.split("\n")[0] : String(error),
  );
} finally {
  await browser?.close();
  if (profile) rmSync(profile, { recursive: true, force: true });
  for (const f of fronts.values()) await stop(f);
}
const failed = results.filter((r) => r.ok === false);
const skipped = results.filter((r) => r.ok === "skip");
// Console errors and warnings, deduplicated: frames' own messages included (never logs, which may hold tokens).
for (const line of [...new Set(consoleLines)]) console.log(`console ${redact(line)}`);
console.log(
  `${browserName}: ${results.length - failed.length - skipped.length} passed, ${failed.length} failed, ${skipped.length} skipped`,
);
process.exitCode = failed.length;
