# Screenshots: `pnpm shots`

One command that starts the real app on throwaway state, seeds it through the API, and captures every screen you list in light and dark at 1280 and 375 px. A design-review round is one run plus a look at `index.html`.

```sh
docker run -d --name my-shots-pg -p 5453:5432 -e POSTGRES_PASSWORD=postgres postgres:18   # once; any throwaway Postgres, never the live one
export SHOTS_DATABASE_URL=postgres://postgres:postgres@localhost:5453/postgres           # an admin URL; the runner creates and drops its own database
pnpm shots apps/server/scripts/shots/example.capture.mjs                                  # builds, runs, writes .shots/example/
pnpm shots my.capture.mjs --out /tmp/shots --skip-build                                   # reuse apps/server/dist
```

The app won't boot without a drive, so also set `BROWNIE_DRIVE_URL` (a throwaway mindmount; the runner fails fast without it) and `BROWNIE_SECRET_KEY` (the secret the drive's issuer key comes from, see `pnpm drive-issuer-key`; random when unset, so only a drive that trusts that key needs it). Neither value is printed or defaulted.

Needs Chromium: `pnpm exec playwright-core install chromium` (and `install-deps` on a bare host). Open `<out>/index.html` for the contact sheet (a grid of every shot by variant).

## What the runner does

- Picks free ports, a `mktemp` working folder and a new database `shots_<random>`; refuses a Postgres on port 5432 (the live factory's).
- Uses the test fakes from `packages/harness/testing` as `BROWNIE_CLAUDE_BIN` / `BROWNIE_CODEX_BIN` (scenarios `reply` and `codex-login-ok`; override with `fakes`). `BROWNIE_DEFAULT_IMAGE` points at an image that is never pulled, so Docker "can't say" and the host fakes alone decide a harness is installed: the screens show a normal factory, with no "image missing" or "not installed" state.
- Waits for readiness by polling `/api/me` (401 means up) with a 60 s timeout.
- Signs up the first user (`dana`, no invite needed), runs your `seed`, then captures.
- On any exit or error it stops only its own server PID (SIGTERM, then SIGKILL), drops its database and deletes its home. It never uses `pkill`/`killall`.
- Fails (exit 1, listed in the output and on the contact sheet) when a shot has horizontal overflow, a console or page error, or an HTTP 4xx/5xx response, or when a step fails.

Determinism: absolute times vary between runs unless the capture sets `epoch` (Postgres `now()` defaults stay real); within a run, animations and transitions are off, reduced motion is on, the caret is hidden, the browser clock is pinned (Playwright `clock`) to the server's virtual time at each load and at each screenshot (so "Verified just now" reads the same every run), the pointer is parked at 0,0, the zone is UTC and the locale en-US, the viewport is 1280×900 / 375×800 unless a shot sets `height`, and data comes only from your seed.

## Capture file

An ES module whose default export is:

```js
export default {
  timeScale: 60,                       // optional, default 1; see "Fake time"
  epoch: "2026-03-02T10:00:00Z",       // optional start of the server clock (default: now)
  fakes: { claude: "reply", codex: "codex-login-ok" }, // optional fake scenarios
  async seed(s) {                      // optional; runs once, signed in as the first user
    await s.credential({ name: "claude-main", harness: "claude", kind: "api_key" }); // fake value
    await s.agent({ handle: "scout", harness: "claude", credential: "claude-main" }); // reportsTo defaults to you
    await s.api("POST", "/api/profiles", { name: "writer", harness: "claude" });      // any endpoint
    // s.refs.scout is the agent's ref (URLs use refs); s.sql("...") runs SQL for states the API can't express.
  },
  shots: [
    { name: "credentials", route: "/settings/credentials", waitFor: "main" },
    { name: "agent", route: (s) => `/agents/${s.refs.scout}`, waitFor: "main",
      setup: [{ click: "text=Details" }, { waitFor: "[role=dialog]" }] },
  ],
};
```

A shot has a `name` (file name), a `route` (path, or a function of the seed), an optional `waitFor` selector, an optional `height`, and `setup` steps run in order after the page loads: `{click: sel}`, `{fill: [sel, text]}`, `{press: key}`, `{waitFor: sel}`, `{wait: ms}`, `{clock: ms}` (move this shot's browser clock forward and fire its timers), or `async (page, s) => {}` for anything else. A capture may set `widths: [1440, 390]` to replace the default 1280 and 375. Optional per shot: `widths: [375]` (capture only at those widths) and `allowHttp: [401]` (statuses the state is expected to produce; others still fail the shot). A function step can emulate iOS safe-area insets with a CDP session (`Emulation.setSafeAreaInsetsOverride`), as `pwa-1.capture.mjs` does. A function step can also fake a WebSocket with Playwright's `page.routeWebSocket` and then navigate: `browser.capture.mjs` serves the viewport protocol's messages and a JPEG frame that way, so every Browser view state shows with no browser container. A `{clock}` step moves `Date` at once, but a ticking time redraws on its own timer: follow it with `{wait: 1200}`.

Seed through the API so a schema change elsewhere doesn't break your file. Use only fake values. Shots run one after another on one signed-in user, so a state that is per-user (a sign-in attempt) is safe to capture.

## Fake time

`time-shim.mjs` is a Node preload loaded only by the shots runner (`node --import`), never by `pnpm start`. With `timeScale: N` the server clock runs N times faster and every timer of 30 s or more is N times shorter, so a 5-minute sign-in code expires after 5 s of wall time and the screen shows "expired" without waiting. Short timers are untouched. The shim also answers credential checks to api.openai.com and api.anthropic.com itself, so nothing real is called. Leave `timeScale` at 1 unless a shot needs it: relative times ("3 minutes ago") drift faster when it is on.
