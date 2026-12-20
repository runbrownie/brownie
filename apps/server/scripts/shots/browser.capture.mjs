// Capture file for the built-in browser (browser spec §8): every Browser view state, the tab row with 1 and 12 tabs,
// long non-Latin titles, the Browser setting in the agent configuration and the profile editor, and the Agent details
// row. Run: pnpm shots apps/server/scripts/shots/browser.capture.mjs --out /tmp/browser-shots
//
// The view's states come from a fake viewport socket: each shot routes the page's `/api/agents/<ref>/viewport`
// WebSocket (Playwright `routeWebSocket`, never connected to the server) and serves the protocol's server messages
// (`packages/shared/src/viewport.ts`) plus a JPEG frame of a made-up page. No browser container ever starts. Every
// value is fake.

/** A made-up sign-in page, drawn once into a 1280×800 JPEG (the frame every awake shot shows). */
const FAKE_PAGE = `<!doctype html><html><head><style>
  *{box-sizing:border-box;margin:0}
  body{width:1280px;height:800px;font:16px/1.5 "DejaVu Sans",Arial,sans-serif;background:#f6f7f9;color:#1d2433}
  header{height:64px;background:#fff;border-bottom:1px solid #dde1e8;display:flex;align-items:center;padding:0 40px;gap:32px}
  .logo{font-weight:700;font-size:20px;color:#2f5bd3}
  nav a{color:#4a5468;margin-right:24px;text-decoration:none}
  main{display:flex;justify-content:center;padding-top:96px}
  .card{width:400px;background:#fff;border:1px solid #dde1e8;border-radius:12px;padding:32px}
  h1{font-size:24px;margin-bottom:24px}
  label{display:block;font-size:14px;color:#4a5468;margin:16px 0 6px}
  .input{height:40px;border:1px solid #c5cbd6;border-radius:8px;padding:8px 12px;color:#8a93a6}
  .btn{margin-top:24px;height:44px;border-radius:8px;background:#2f5bd3;color:#fff;display:flex;align-items:center;justify-content:center;font-weight:600}
  p{margin-top:16px;font-size:14px;color:#4a5468}
</style></head><body>
  <header><span class="logo">Northwind</span><nav><a>Products</a><a>Pricing</a><a>Docs</a></nav></header>
  <main><div class="card">
    <h1>Sign in to Northwind</h1>
    <label>Email</label><div class="input">you@example.com</div>
    <label>Password</label><div class="input">••••••••</div>
    <div class="btn">Continue</div>
    <p>New here? Create an account</p>
  </div></main>
</body></html>`;

const jpegs = new Map();
/** A made-up page's JPEG (base64; the sign-in page by default), rendered once by the shot's own Chromium and
 *  reused by every shot. */
export async function frameJpeg(page, html = FAKE_PAGE) {
  if (jpegs.has(html)) return jpegs.get(html);
  const p = await page.context().newPage();
  await p.setViewportSize({ width: 1280, height: 800 });
  await p.setContent(html);
  const b64 = (await p.screenshot({ type: "jpeg", quality: 80 })).toString("base64");
  await p.close();
  jpegs.set(html, b64);
  return b64;
}

/** Exactly 50 characters each (checked at load): Japanese and Hebrew (right to left). */
const TITLE_JA =
  "東京都内で人気のレストランを今すぐ予約できるグルメ情報サイト・口コミと写真で比べて選べる最新ランキン";
const TITLE_HE = "הזמנת כרטיסים להופעות ולהצגות בתל אביב ובחיפה היום";
for (const t of [TITLE_JA, TITLE_HE])
  if ([...t].length !== 50) throw new Error(`title is ${[...t].length} characters, not 50`);

export const ONE_TAB = {
  tabs: [
    {
      id: "t1",
      url: "https://accounts.northwind.example.com/signin?continue=%2Fdashboard%2Fbilling%2Finvoices",
      title: "Sign in · Northwind",
    },
  ],
  active: "t1",
};

/** An http page, for the address row's "Not secure". */
const ONE_HTTP_TAB = {
  tabs: [
    { id: "t1", url: "http://intranet.example.org/wiki/Onboarding", title: "Onboarding · Wiki" },
  ],
  active: "t1",
};

const TWELVE_TABS = {
  tabs: [
    { id: "t1", url: "https://mail.example.com/inbox", title: "Inbox (3) · Example Mail" },
    { id: "t2", url: "https://github.com/acme/web/pulls", title: "Pull requests · acme/web" },
    {
      id: "t3",
      url: "https://accounts.northwind.example.com/signin?continue=%2Fdashboard",
      title: "Sign in · Northwind",
    },
    { id: "t4", url: "https://www.tabelog.example.jp/tokyo/rank", title: TITLE_JA },
    { id: "t5", url: "https://tickets.example.co.il/shows", title: TITLE_HE },
    { id: "t6", url: "https://docs.example.dev/guide/getting-started", title: "" },
    { id: "t7", url: "about:blank", title: "" },
    { id: "t8", url: "http://intranet.example.org/wiki/Onboarding", title: "Onboarding · Wiki" },
    {
      id: "t9",
      url: "https://calendar.example.com/week",
      title: "Week of 30 November 2026 · Calendar",
    },
    { id: "t10", url: "https://news.ycombinator.com/", title: "Hacker News" },
    { id: "t11", url: "https://status.northwind.example.com/", title: "Northwind status" },
    {
      id: "t12",
      url: "https://en.wikipedia.org/wiki/Chromium_(web_browser)",
      title: "Chromium (web browser) - Wikipedia",
    },
  ],
  active: "t3",
};

/** The 50-character titles in front. */
const TITLE_TABS = { ...TWELVE_TABS, active: "t4" };
const HEBREW_TABS = { ...TWELVE_TABS, active: "t5" };

/** More than the wire's 50: the row's last item is "+N more". */
const MANY_TABS = {
  tabs: Array.from({ length: 50 }, (_, i) => ({
    id: `m${i}`,
    url: `https://shop.example.com/item/${1000 + i}`,
    title: `Item ${1000 + i} · Example Shop`,
  })),
  active: "m0",
  more: 23,
};

export const iso = (ms) => new Date(ms).toISOString();

/** Someone else, for the other-person states. */
const SAM = (since) => ({ ref: "h_sam", name: "Sam Rivera", since });

/** The control message for each role. `me` is the signed-in person ({ref, name}). */
const watching = (now) => ({
  type: "control",
  phase: "watching",
  driver: null,
  you: "viewer",
  now: iso(now),
});
export const driving = (me, now, extra = {}) => ({
  type: "control",
  phase: "driving",
  driver: { ...me, since: iso(now - 4 * 60_000) },
  you: "driver",
  now: iso(now),
  ...extra,
});

/**
 * Routes the page's viewport socket to `script` and opens the agent's Browser view. `script(now, me)` returns the
 * server messages for the first socket (`{frame: true}` sends the JPEG frame; `{close: code}` drops the socket);
 * later sockets (a reconnect) hear nothing, so they stay where the first left them.
 *
 * Options: `html` (the frame's made-up page), `before(page, s)` (run before the Browser view loads, e.g. page init
 * scripts for a phone's user agent and keyboard) and `respond(msg, send)` (answers the client's messages on the
 * first socket: `msg` parsed, `send(obj)` a server message).
 */
export const view =
  (agent, script, waitFor, o = {}) =>
  async (page, s) => {
    const jpeg = await frameJpeg(page, o.html);
    if (o.before) await o.before(page, s);
    let sockets = 0;
    const now = await page.evaluate(() => Date.now());
    const msgs = script(now, s.me);
    const state = msgs.findLast((m) => m.type === "browser")?.state;
    const control = msgs.findLast((m) => m.type === "control");
    const live = {
      ...(state ? { browser: { state } } : {}),
      // A takeover (pausing or held) pauses the agent, as the server's status says (statusOf: `takeover` → paused).
      ...(control?.driver ? { status: "paused", takeover: takeoverLive(control) } : {}),
    };
    if (Object.keys(live).length) await liveFields(page, s.refs[agent], live);
    await page.routeWebSocket(/\/api\/agents\/[^/]+\/viewport/, async (ws) => {
      const first = sockets++ === 0;
      ws.onMessage((m) => {
        // Acks and the like: nobody listens, unless the shot answers.
        if (!first || !o.respond || typeof m !== "string") return;
        o.respond(JSON.parse(m), (obj) => ws.send(JSON.stringify(obj)));
      });
      if (!first) return;
      for (const m of script(now, s.me)) {
        if (m.frame)
          ws.send(JSON.stringify({ type: "frame", seq: 1, jpeg, width: 1280, height: 800 }));
        else if (m.close) ws.close({ code: m.close, reason: "" });
        else ws.send(JSON.stringify(m));
      }
    });
    await page.goto(`${s.base}/agents/${s.refs[agent]}/browser`, { waitUntil: "load" });
    await page.locator("[data-browser-chrome]").first().waitFor({ timeout: 15_000 });
    if (waitFor) await page.getByText(waitFor).first().waitFor({ timeout: 15_000 });
    await page.waitForTimeout(400);
  };

/** The agent's live `takeover` while the fake viewport socket's control message names a driver. */
const takeoverLive = (control) => ({
  by: `<@${control.driver.ref}>`,
  name: control.driver.name,
  since: control.driver.since,
  phase: control.phase === "pausing" ? "pausing" : "held",
});

/**
 * Makes the server's live fields for `ref` (`browser`, and `status` and `takeover` under a takeover) say what the fake
 * viewport socket does: the agent list and detail reads, and the status frames of the app's socket (the header, the
 * sidebar and Agent details read them).
 */
async function liveFields(page, ref, live) {
  const patch = (a) => (a?.ref === ref ? { ...a, ...live } : a);
  await page.route(/\/api\/agents(\?.*)?$|\/api\/agents\/[^/?]+(\?.*)?$/, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const res = await route.fetch();
    const body = await res.json();
    if (Array.isArray(body.agents)) body.agents = body.agents.map(patch);
    else if (body.agent) body.agent = patch(body.agent);
    await route.fulfill({ response: res, json: body });
  });
  await page.routeWebSocket(/\/ws(\?.*)?$/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => server.send(m));
    server.onMessage((m) => {
      if (typeof m !== "string") return ws.send(m);
      const frame = JSON.parse(m);
      ws.send(
        frame.type === "agent_status" && frame.agent === ref
          ? JSON.stringify({ ...frame, ...live })
          : m,
      );
    });
  });
}

/** A shot of the Browser view; it starts on the agent's chat (no viewport socket) and `view` opens the Browser. */
export const browserShot = (name, script, o = {}) => ({
  name,
  route: (s) => `/agents/${s.refs[o.agent ?? "scout"]}`,
  waitFor: "main",
  ...(o.widths && { widths: o.widths }),
  setup: [view(o.agent ?? "scout", script, o.waitFor, o), ...(o.after ?? [])],
});

export const awake = (tabs) => [
  { type: "browser", state: "awake" },
  { type: "tabs", ...tabs },
  { frame: true },
];

/** Scrolls a configuration page's section (by its heading) to the top, as a reader arriving at it sees it. */
const toSection = (title) => async (page) => {
  const heading = page.getByRole("heading", { name: title, exact: true }).first();
  await heading.waitFor({ timeout: 15_000 });
  await page.waitForTimeout(300);
  await heading.evaluate((el) => el.scrollIntoView({ block: "start" }));
  await page.waitForTimeout(300);
};

/** Opens Agent details (a header button, or the ⋯ menu's item where the header is narrow) at its Browser row. At
 *  1280 the panel may already be open: it remembers. */
const detailsBrowserRow = async (page) => {
  const row = page.locator("dt", { hasText: /^Browser$/ }).first();
  await page.waitForTimeout(500);
  if (!(await row.isVisible())) {
    const button = page.locator("[aria-label='Agent details']").first();
    if (await button.isVisible()) await button.click();
    else {
      await page
        .getByRole("button", { name: /^Actions for / })
        .first()
        .click();
      // A drawer of items on a phone, not a menu.
      await page.locator(':text-is("Agent details"):visible').first().click();
    }
  }
  await row.waitFor({ timeout: 15_000 });
  await row.scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
};

export default {
  epoch: "2026-12-04T10:00:00Z",

  async seed(s) {
    const me = (await s.api("GET", "/api/me")).json;
    s.me = { ref: me.ref, name: me.displayName ?? me.name ?? "Dana Shots" };
    await s.credential({ name: "claude-main", harness: "claude", kind: "api_key" });
    await s.api("POST", "/api/secrets", {
      key: "proxy-password",
      displayName: "Proxy password",
      value: "fake-proxy-password-1",
    });
    // scout: Browser on; ledger: off; courier: on with a saved proxy.
    for (const [handle, displayName] of [
      ["scout", "Scout"],
      ["ledger", "Ledger"],
      ["courier", "Courier"],
    ])
      await s.agent({ handle, harness: "claude", credential: "claude-main", displayName });
    const setYaml = async (handle, extra) => {
      const cfg = (await s.api("GET", `/api/agents/${s.refs[handle]}/config`)).json;
      const y = cfg.files["agent.yaml"];
      await s.api("PUT", `/api/agents/${s.refs[handle]}/configure`, {
        files: {
          "agent.yaml": {
            content: `${y.content ?? ""}${y.content ? "\n" : ""}${extra}`,
            baseHash: y.hash,
          },
        },
      });
    };
    await setYaml("scout", "browser:\n  enabled: true\n");
    await setYaml(
      "courier",
      "browser:\n  enabled: true\n  proxy:\n    server: socks5://proxy.example.com:1080\n    username: courier\n    password: proxy-password\n",
    );
    // A profile with the Browser setting on and a proxy, for the profile editor's section.
    await s.api("POST", "/api/profiles", {
      name: "researcher",
      harness: "claude",
      description: "Reads the web and reports.",
    });
    const pc = (await s.api("GET", "/api/profiles/researcher/config")).json;
    pc.doc.yaml.browser = {
      enabled: true,
      proxy: {
        server: "http://proxy.example.com:3128",
        username: "research",
        password: "proxy-password",
      },
    };
    await s.api("PUT", "/api/profiles/researcher/config", { doc: pc.doc, baseHashes: pc.hashes });
  },

  shots: [
    // --- §8.3 states, watching (a viewer) ---
    browserShot("view-connecting", () => [], { waitFor: "Connecting…" }),
    browserShot("view-reconnecting", () => [...awake(ONE_TAB), { close: 1006 }], {
      waitFor: "Reconnecting…",
    }),
    browserShot("view-sleeping", (now) => [{ type: "browser", state: "sleeping" }, watching(now)], {
      waitFor: "Sleeping",
    }),
    browserShot("view-starting", (now) => [{ type: "browser", state: "starting" }, watching(now)], {
      waitFor: "Starting…",
      after: [{ clock: 1000 }, { wait: 1200 }],
    }),
    browserShot(
      "view-starting-pulling",
      (now) => [{ type: "browser", state: "starting", pulling: true }, watching(now)],
      { waitFor: "Downloading the browser", after: [{ clock: 42_000 }, { wait: 1200 }] },
    ),
    browserShot(
      "view-unreachable-viewer",
      (now) => [{ type: "browser", state: "unreachable" }, watching(now)],
      {
        waitFor: "Can't reach the browser",
      },
    ),
    ...["rootless", "root"].map((reason) =>
      browserShot(
        `view-unsupported-${reason}`,
        (now) => [{ type: "browser", state: "unsupported", reason }, watching(now)],
        { waitFor: "This server can't run the browser" },
      ),
    ),
    browserShot("view-awake-viewer-1-tab", (now) => [...awake(ONE_TAB), watching(now)], {
      waitFor: "Live",
    }),
    browserShot("view-awake-viewer-12-tabs", (now) => [...awake(TWELVE_TABS), watching(now)], {
      waitFor: "Live",
    }),
    browserShot("view-awake-viewer-title-ja", (now) => [...awake(TITLE_TABS), watching(now)], {
      waitFor: "Live",
    }),
    browserShot("view-awake-viewer-title-he", (now) => [...awake(HEBREW_TABS), watching(now)], {
      waitFor: "Live",
    }),
    browserShot("view-awake-viewer-73-tabs", (now) => [...awake(MANY_TABS), watching(now)], {
      waitFor: "Live",
      widths: [1280],
    }),
    // The same row scrolled to its end: the muted "+23 more".
    browserShot("view-awake-viewer-73-tabs-end", (now) => [...awake(MANY_TABS), watching(now)], {
      waitFor: "Live",
      widths: [1280],
      after: [
        async (page) => {
          await page.getByText("+23 more").first().scrollIntoViewIfNeeded();
          await page.waitForTimeout(200);
        },
      ],
    }),
    // Someone else has it, or is starting it.
    browserShot(
      "view-other-driver",
      (now) => [
        ...awake(ONE_TAB),
        {
          type: "control",
          phase: "driving",
          driver: SAM(iso(now - 7 * 60_000)),
          you: "viewer",
          now: iso(now),
        },
      ],
      { waitFor: "has the browser" },
    ),
    browserShot(
      "view-other-starting",
      (now) => [
        { type: "browser", state: "starting" },
        { type: "control", phase: "pausing", driver: SAM(iso(now)), you: "viewer", now: iso(now) },
      ],
      { waitFor: "starting the browser" },
    ),

    // --- the driver (this person took over) ---
    browserShot(
      "view-driver-starting",
      (now, me) => [
        { type: "browser", state: "starting" },
        {
          type: "control",
          phase: "pausing",
          driver: { ...me, since: iso(now) },
          you: "driver",
          now: iso(now),
        },
      ],
      { waitFor: "Cancel", after: [{ clock: 12_000 }, { wait: 1200 }] },
    ),
    browserShot(
      "view-driver-pulling",
      (now, me) => [
        { type: "browser", state: "starting", pulling: true },
        {
          type: "control",
          phase: "pausing",
          driver: { ...me, since: iso(now) },
          you: "driver",
          now: iso(now),
        },
      ],
      { waitFor: "Downloading the browser", after: [{ clock: 42_000 }, { wait: 1200 }] },
    ),
    browserShot(
      "view-driver-start-failed",
      (now) => [
        { type: "browser", state: "sleeping" },
        watching(now),
        { type: "error", code: "start_failed" },
      ],
      { waitFor: "Couldn't start" },
    ),
    browserShot(
      "view-driver-unreachable",
      (now, me) => [{ type: "browser", state: "unreachable" }, driving(me, now)],
      {
        waitFor: "Can't reach the browser",
      },
    ),
    browserShot(
      "view-awake-driver-1-tab",
      (now, me) => [...awake(ONE_HTTP_TAB), driving(me, now)],
      {
        waitFor: "Hand back",
      },
    ),
    browserShot(
      "view-awake-driver-12-tabs",
      (now, me) => [
        // A 40-character host on the active tab (t3): the phone's row must wrap it at the dots, never cut it.
        ...awake({
          ...TWELVE_TABS,
          tabs: TWELVE_TABS.tabs.map((t) =>
            t.id === "t3"
              ? {
                  ...t,
                  url: "https://accounts.northwind-portals.example.co.uk/signin?continue=%2Fdashboard",
                }
              : t,
          ),
        }),
        driving(me, now, { viewers: { count: 2, names: ["Sam Rivera", "Noa Levi"] } }),
      ],
      { waitFor: "Hand back" },
    ),
    browserShot(
      "view-awake-driver-title-ja",
      (now, me) => [...awake(TITLE_TABS), driving(me, now)],
      {
        waitFor: "Hand back",
      },
    ),
    // The address row's error popover (desktop) and the phone's tab drawer.
    browserShot("view-driver-address-error", (now, me) => [...awake(ONE_TAB), driving(me, now)], {
      waitFor: "Hand back",
      widths: [1280],
      after: [
        async (page) => {
          await page.getByRole("textbox", { name: "Address" }).click();
          // Not "cats near me": Chromium's URL parser escapes a host's spaces, so the client check lets it through.
          await page.keyboard.type("ftp://files.example.com");
          await page.keyboard.press("Enter");
          await page.getByText("Type a web address").first().waitFor({ timeout: 5000 });
        },
      ],
    }),
    // The phone driver's edit mode: tapping the host turns the row into the 16px field with a ghost Cancel; then
    // the same field's error.
    browserShot(
      "view-driver-phone-address-edit",
      (now, me) => [...awake(ONE_TAB), driving(me, now)],
      {
        waitFor: "Hand back",
        widths: [375],
        after: [
          { click: "button[aria-label^='Edit address']" },
          { waitFor: "input[aria-label='Address']" },
          { wait: 300 },
        ],
      },
    ),
    browserShot(
      "view-driver-phone-address-error",
      (now, me) => [...awake(ONE_TAB), driving(me, now)],
      {
        waitFor: "Hand back",
        widths: [375],
        after: [
          { click: "button[aria-label^='Edit address']" },
          { waitFor: "input[aria-label='Address']" },
          async (page) => {
            await page.keyboard.press("ControlOrMeta+a");
            await page.keyboard.type("ftp://files.example.com");
            await page.keyboard.press("Enter");
            await page.getByText("Type a web address").first().waitFor({ timeout: 5000 });
          },
        ],
      },
    ),
    // The desktop driver's tab row: a pointer on a tab's × (its "Close tab · Del" tooltip), and keyboard focus on a
    // tab (the roving stop, its title tooltip).
    browserShot("view-driver-tab-hover", (now, me) => [...awake(TWELVE_TABS), driving(me, now)], {
      waitFor: "Hand back",
      widths: [1280],
      after: [
        async (page) => {
          await page.getByRole("button", { name: /^Close tab: Pull requests/ }).hover();
          await page.getByRole("tooltip").first().waitFor({ timeout: 5000 });
          await page.waitForTimeout(300);
        },
      ],
    }),
    browserShot("view-driver-tab-focus", (now, me) => [...awake(TWELVE_TABS), driving(me, now)], {
      waitFor: "Hand back",
      widths: [1280],
      after: [
        async (page) => {
          await page.locator("button[data-tab-id='t3']").focus();
          await page.keyboard.press("ArrowRight");
          await page.waitForTimeout(800);
        },
      ],
    }),
    browserShot("view-driver-tab-drawer", (now, me) => [...awake(TWELVE_TABS), driving(me, now)], {
      waitFor: "Hand back",
      widths: [375],
      after: [{ click: "button:has-text('12 tabs')" }, { waitFor: "[role=dialog]" }, { wait: 300 }],
    }),

    // --- the Browser setting off ---
    {
      name: "view-setting-off",
      route: (s) => `/agents/${s.refs.ledger}/browser`,
      waitFor: "text=doesn't have a browser",
    },

    // --- the Browser setting form ---
    {
      name: "config-off",
      // Opened plainly and scrolled here by the shot (the arrival is config-deep-link's).
      route: (s) => `/agents/${s.refs.ledger}/config`,
      waitFor: "#field-browserEnabled",
      setup: [toSection("Browser")],
    },
    {
      // The Browser view's Open configuration, as a person follows it: the page should centre the section.
      name: "config-deep-link",
      route: (s) => `/agents/${s.refs.ledger}/browser`,
      waitFor: "text=Open configuration",
      setup: [
        { click: "text=Open configuration" },
        { waitFor: "#field-browserEnabled" },
        { wait: 800 },
      ],
    },
    {
      name: "config-on",
      route: (s) => `/agents/${s.refs.scout}/config`,
      waitFor: "main",
      setup: [toSection("Browser")],
    },
    {
      name: "config-turning-off",
      route: (s) => `/agents/${s.refs.scout}/config`,
      waitFor: "main",
      setup: [toSection("Browser"), { click: "#field-browserEnabled" }, { wait: 300 }],
    },
    {
      name: "config-add-proxy",
      route: (s) => `/agents/${s.refs.scout}/config`,
      waitFor: "main",
      setup: [
        toSection("Browser"),
        { click: "text=Add a proxy" },
        { waitFor: "#field-proxyServer" },
      ],
    },
    {
      name: "config-proxy",
      route: (s) => `/agents/${s.refs.courier}/config`,
      waitFor: "main",
      setup: [toSection("Browser"), { waitFor: "#field-proxyServer" }],
    },
    {
      name: "config-proxy-error",
      route: (s) => `/agents/${s.refs.courier}/config`,
      waitFor: "main",
      setup: [
        toSection("Browser"),
        { fill: ["#field-proxyServer", "https://proxy.example.com"] },
        { click: "#field-proxyUsername" },
        { fill: ["#field-proxyUsername", "cou rier"] },
        { press: "Tab" },
        { wait: 400 },
      ],
    },
    {
      name: "profile-browser",
      route: "/profiles/researcher",
      waitFor: "main",
      setup: [toSection("Browser"), { waitFor: "#field-proxyServer" }],
    },

    // --- Agent details: the Browser row (on, and off) ---
    ...[
      ["details-browser-on", "scout"],
      ["details-browser-off", "ledger"],
    ].map(([name, agent]) => ({
      name,
      route: (s) => `/agents/${s.refs[agent]}`,
      waitFor: "main",
      setup: [detailsBrowserRow],
    })),
  ],
};
