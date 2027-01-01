// Capture file for `pnpm shots` (docs/shots.md): the README's screenshots. A small team on a fictional repo, acme-shop:
// Dana and their Chief of Staff, the lead and support triage it set up, and the tech lead, reviewer and developer the
// lead spawned. Every value is fake.
// Run: pnpm shots apps/server/scripts/shots/readme.capture.mjs --out /tmp/readme-shots
//
// Agents are made through the API. History the API can't write (past chat messages, a developer's session) is inserted
// with SQL, and the spawned agents are marked ephemeral the same way (spawning is an MCP tool, not an HTTP route).
// Live status (Working, Waiting, Idle) belongs to a running process, so each shot answers the agent reads with the
// status it should show; nothing else in those responses changes.

// The story's times are written as if it were 10:00 now, and shifted to the real time. The server clock can't be set
// with `epoch` here: the server signs its drive tokens with it, and the drive refuses tokens from another day.
const NOW = Math.floor(Date.now() / 60_000) * 60_000;
const at = (hhmm) => {
  const [h, m] = hhmm.split(":").map(Number);
  return new Date(NOW - ((10 - h) * 60 - m) * 60_000).toISOString();
};
const lit = (v) => (v === null ? "null" : `'${String(v).replaceAll("'", "''")}'`);
const json = (v) => `${lit(JSON.stringify(v))}::jsonb`;

async function idOf(s, handle) {
  const [row] = await s.sql(`select id from principals where handle = ${lit(handle)}`);
  return row.id;
}

/** A chat message, already delivered, at `hhmm`. */
async function message(s, { from, to, body, hhmm, id }) {
  await s.sql(
    `insert into messages (id, kind, from_id, to_id, recipient_ids, body, state, created_at, delivered_at)
     values (${lit(id)}, 'message', ${lit(from)}, ${lit(to)}, array[${lit(to)}], ${lit(body)}, 'delivered',
             ${lit(at(hhmm))}, ${lit(at(hhmm))})`,
  );
}

/** An "agent created" row in the Chief of Staff's chat with its owner, at `hhmm`. */
async function created(s, { chief, owner, handle, hhmm, id }) {
  const action = {
    verb: "agent_created",
    subjectKind: "agent",
    subject: s.refs[handle],
    handle,
    effect: null,
    detail: null,
    change: null,
    object: null,
    target: null,
    count: null,
    failed: false,
    reason: null,
    turnId: null,
  };
  await s.sql(
    `insert into messages (id, kind, notice, from_id, to_id, body, state, action, created_at, delivered_at)
     values (${lit(id)}, 'system', 'chat_action', ${lit(chief)}, ${lit(owner)}, '', 'delivered', ${json(action)},
             ${lit(at(hhmm))}, ${lit(at(hhmm))})`,
  );
}

const CHIEF = "dana-chief-of-staff";
// A spawned agent's handle ends in five random characters, and its display name is its handle.
const DEVELOPER = "developer-k2m9p";
const REVIEWER = "reviewer-t4xw8";
const TECH_LEAD = "tech-lead-b7qn3";
const DASH = "—";
const WT = "/workspace/acme-shop-rate-limit";

/** The developer's session so far: a brief from the lead, then reads, edits, tests and a commit, with a call still open. */
function developerSession(lead) {
  let n = 0;
  const call = (name, input, args) => ({
    type: "tool_call",
    callId: `call-${++n}`,
    name,
    input,
    args,
  });
  const result = (text, detail, isError = false) => ({
    type: "tool_result",
    callId: `call-${n}`,
    isError,
    text,
    ...(detail ? { detail } : {}),
  });
  const shell = (command, description) =>
    call("Bash", { command, description }, { op: "shell", command, description });
  const read = (path) => call("Read", { file_path: path }, { op: "read", path });
  const lines = (start, text) => text.split("\n").map((t, i) => ({ n: start + i, text: t }));
  const brief =
    "Implement step 1 of docs/plans/checkout-rate-limit.md: the rate-limit middleware and its tests. " +
    "Work in a worktree on branch feat/checkout-rate-limit. Limits come from config, not constants. " +
    "Commit when the tests pass and tell me.";
  const middleware = [
    'import type { Request, Response, NextFunction } from "express";',
    'import { limits } from "../../config/limits";',
    'import { takeToken } from "../../lib/token-bucket";',
    "",
    "/** Signed-in requests are limited per account; anonymous ones per IP, with a higher limit. */",
    "export function rateLimit(route: keyof typeof limits) {",
    "  return async (req: Request, res: Response, next: NextFunction) => {",
    '    const key = req.user ? "acct:" + req.user.id : "ip:" + req.ip;',
    "    const limit = req.user ? limits[route].account : limits[route].anonymous;",
    '    const { ok, retryAfter } = await takeToken(route + ":" + key, limit);',
    "    if (ok) return next();",
    '    res.set("Retry-After", String(retryAfter));',
    '    res.status(429).json({ error: "rate_limited" });',
    "  };",
    "}",
  ];
  return [
    { at: at("09:53"), e: { type: "spawned", by: `@${lead}`, profile: "developer" } },
    { at: at("09:53"), e: { type: "process_started", resumed: false, reason: "spawned" } },
    {
      at: at("09:53"),
      e: {
        type: "message_in",
        messages: [
          {
            id: "msg-brief",
            from: `@${lead}`,
            fromKind: "agent",
            kind: "message",
            to: [`@${DEVELOPER}`],
            urgent: false,
            body: brief,
            parts: [{ id: "msg-brief", body: brief, createdAt: at("09:53") }],
          },
        ],
      },
    },
    {
      at: at("09:53"),
      e: {
        type: "session_started",
        sessionId: "5f0c2a7e-3d1b-4c8e-9a61-2b7d4e0f9c35",
        model: "claude-opus-4-5",
        cwd: "/workspace/acme-shop",
        harness: "claude",
        harnessVersion: "2.1.331",
      },
    },
    { at: at("09:53"), turn: true, e: { type: "turn_started" } },
    {
      at: at("09:53"),
      turn: true,
      e: { type: "assistant_text", text: "Starting with a worktree, then the plan." },
    },
    {
      at: at("09:53"),
      turn: true,
      e: shell(
        "git worktree add ../acme-shop-rate-limit -b feat/checkout-rate-limit && cd ../acme-shop-rate-limit",
        "Create a worktree for the change",
      ),
    },
    {
      at: at("09:53"),
      turn: true,
      e: result(
        "Preparing worktree (new branch 'feat/checkout-rate-limit')\nHEAD is now at 4e1c9a2 docs: checkout rate limit plan",
        { op: "shell", exitCode: 0 },
      ),
    },
    { at: at("09:54"), turn: true, e: read(`${WT}/docs/plans/checkout-rate-limit.md`) },
    {
      at: at("09:54"),
      turn: true,
      e: result("(plan)", {
        op: "read",
        lines: lines(
          1,
          [
            "# Checkout rate limit",
            "",
            "1. Middleware: a token bucket per account (signed in) or per IP (anonymous).",
            "2. Apply it to POST /checkout and POST /payments/confirm.",
            "3. Return 429 with Retry-After; log the key, never the card data.",
            "4. Limits in config/limits.ts, tunable without a deploy.",
          ].join("\n"),
        ),
        numLines: 6,
        totalLines: 6,
      }),
    },
    {
      at: at("09:54"),
      turn: true,
      e: call(
        "Grep",
        { pattern: "takeToken", path: "src" },
        { op: "search", pattern: "takeToken", path: "src", mode: "files" },
      ),
    },
    {
      at: at("09:54"),
      turn: true,
      e: result("src/lib/token-bucket.ts", {
        op: "search",
        result: { kind: "files", count: 1, files: ["src/lib/token-bucket.ts"] },
      }),
    },
    {
      at: at("09:55"),
      turn: true,
      e: {
        type: "assistant_text",
        text: "The plan matches the existing token bucket in src/lib, so the middleware only has to pick the key and the limit.",
      },
    },
    {
      at: at("09:55"),
      turn: true,
      e: call(
        "Write",
        { file_path: `${WT}/src/api/middleware/rate-limit.ts` },
        {
          op: "edit",
          files: [{ path: `${WT}/src/api/middleware/rate-limit.ts`, change: "create" }],
        },
      ),
    },
    {
      at: at("09:55"),
      turn: true,
      e: result("File created successfully.", {
        op: "edit",
        files: [
          {
            path: `${WT}/src/api/middleware/rate-limit.ts`,
            change: "create",
            hunks: [
              {
                oldStart: 0,
                oldLines: 0,
                newStart: 1,
                newLines: middleware.length,
                lines: middleware.map((l) => `+${l}`),
              },
            ],
          },
        ],
      }),
    },
    {
      at: at("09:56"),
      turn: true,
      e: {
        type: "assistant_text",
        text: "Middleware and tests are written. Running them, then committing.",
      },
    },
    {
      at: at("09:57"),
      turn: true,
      e: shell("pnpm vitest run src/api/middleware", "Run the middleware tests"),
    },
    {
      at: at("09:57"),
      turn: true,
      e: result(
        [
          ` RUN  v3.2.4 ${WT}`,
          "",
          " ✓ src/api/middleware/rate-limit.test.ts (6 tests) 41ms",
          "",
          " Test Files  1 passed (1)",
          "      Tests  6 passed (6)",
          "   Duration  612ms",
        ].join("\n"),
        { op: "shell", exitCode: 0 },
      ),
    },
    {
      at: at("09:58"),
      turn: true,
      e: shell(
        'git add src/api/middleware src/config/limits.ts && git commit -m "feat(checkout): rate-limit middleware"',
        "Commit step 1",
      ),
    },
    {
      at: at("09:58"),
      turn: true,
      e: result(
        "[feat/checkout-rate-limit 9b3f0d1] feat(checkout): rate-limit middleware\n 3 files changed, 148 insertions(+)\n create mode 100644 src/api/middleware/rate-limit.test.ts\n create mode 100644 src/api/middleware/rate-limit.ts",
        { op: "shell", exitCode: 0 },
      ),
    },
    {
      at: at("09:59"),
      turn: true,
      e: {
        type: "assistant_text",
        text: `Step 1 is committed. Before telling the lead I'll run the whole API suite once ${DASH} the middleware touches every checkout request.`,
      },
    },
    {
      at: at("09:59"),
      turn: true,
      e: shell("pnpm vitest run src/api", "Run the API tests"),
    },
  ];
}

/** Statuses the shots show; a running process would report them live. */
const LIVE = {
  [CHIEF]: { status: "idle", turnOpen: false },
  lead: {
    status: "waiting",
    turnOpen: false,
    background: {
      tasks: [
        {
          taskId: "bg-ci",
          kind: "monitor",
          description: "CI on feat/checkout-rate-limit",
          startedAt: at("09:54"),
        },
      ],
      crons: 0,
    },
  },
  [TECH_LEAD]: { status: "idle", turnOpen: false },
  [REVIEWER]: { status: "idle", turnOpen: false },
  [DEVELOPER]: { status: "working", turnOpen: true },
  "support-triage": { status: "idle", turnOpen: false },
};
const patch = (a) => (a && LIVE[a.handle] ? { ...a, ...LIVE[a.handle] } : a);

/** Answers the agent list and detail reads with the statuses above. */
async function liveStatus(page, s) {
  const handles = Object.fromEntries(Object.entries(s.refs).map(([h, r]) => [r, h]));
  await page.route(/\/api\/agents(\?.*)?$|\/api\/agents\/[^/?]+(\?.*)?$/, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const res = await route.fetch();
    const body = await res.json();
    if (Array.isArray(body.agents)) body.agents = body.agents.map(patch);
    else if (body.agent) body.agent = patch(body.agent);
    await route.fulfill({ response: res, json: body });
  });
  // The socket's status frames say the same (a subscribe sends the agent's live status first).
  await page.routeWebSocket(/\/ws/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => server.send(m));
    server.onMessage((m) => {
      if (typeof m !== "string") return ws.send(m);
      const frame = JSON.parse(m);
      const live = frame.type === "agent_status" && LIVE[handles[frame.agent]];
      ws.send(live ? JSON.stringify({ ...frame, ...live }) : m);
    });
  });
  // The first load read the agents before the routes existed.
  await page.reload({ waitUntil: "load" });
  await page.locator("main").first().waitFor();
}

/** Closes the Agent details panel: the shots are about the conversation. */
async function noDetails(page) {
  const toggle = page.getByRole("button", { name: "Agent details", expanded: true });
  if (await toggle.count()) await toggle.click();
}

export default {
  async seed(s) {
    // A new user is sent to onboarding until it is done or skipped; skip it so every route shows the app.
    await s.api("POST", "/api/onboarding/skip", {});
    await s.credential({ name: "claude-main", harness: "claude", kind: "api_key" });
    // A Chief of Staff starts on the team's default runner, which must be ready: the host, as no Docker answers here.
    await s.api("PATCH", "/api/settings/team", { defaultRunner: "this-machine-host" });
    const { agent: chief } = (
      await s.api("POST", "/api/me/chief-of-staff", {
        displayName: "Chief of Staff",
        credential: "claude-main",
        acknowledgedRisk: "host",
      })
    ).json;
    s.refs[CHIEF] = chief.ref;
    await s.agent({
      handle: "lead",
      harness: "claude",
      credential: "claude-main",
      displayName: "Lead",
      description:
        "Runs work on acme-shop: plans with a tech lead and reviewer, then hands off to developers.",
    });
    await s.agent({
      handle: "support-triage",
      harness: "claude",
      credential: "claude-main",
      displayName: "Support triage",
      description: "Sorts incoming support tickets for acme-shop.",
    });
    for (const [handle, description] of [
      [TECH_LEAD, "Writes the plan for checkout rate limiting."],
      [REVIEWER, "Reviews the checkout rate limit plan."],
      [DEVELOPER, "Implements step 1 of the checkout rate limit plan."],
    ]) {
      await s.agent({
        reportsTo: s.refs.lead,
        handle,
        harness: "claude",
        credential: "claude-main",
        displayName: handle,
        description,
      });
      await s.sql(
        `update agents set kind = 'ephemeral' where id = (select id from principals where handle = ${lit(handle)})`,
      );
    }

    // Fixed identity colours (1..12), so every run draws the team the same way (Auto is seeded from the random ref).
    for (const [handle, color] of Object.entries({
      lead: 3,
      [DEVELOPER]: 8,
      [REVIEWER]: 11,
      [TECH_LEAD]: 6,
      "support-triage": 1,
      [CHIEF]: 10,
    }))
      await s.sql(`update agents set color = ${color} where id = ${lit(await idOf(s, handle))}`);

    const dana = await idOf(s, "dana");
    const lead = await idOf(s, "lead");
    const thread = [
      [
        dana,
        lead,
        "09:31",
        "Add rate limiting to the checkout API. Card attempts first: last week we had bursts of failed payments from a handful of IPs. I'd like a plan before anyone writes code.",
      ],
      [
        lead,
        dana,
        "09:32",
        "Understood. I'm spawning a tech lead to write the plan and a reviewer to check it. I'll come back when they agree.",
      ],
      [
        lead,
        dana,
        "09:41",
        "The tech lead's plan is in `docs/plans/checkout-rate-limit.md`: a token bucket in Redis, applied as middleware to `POST /checkout` and `POST /payments/confirm`, returning 429 with `Retry-After`.\n\nThe reviewer has one concern: limiting by IP alone would block customers who share an office network.",
      ],
      [
        lead,
        dana,
        "09:47",
        "Resolved: signed-in requests are now limited per account, and anonymous ones per IP with a higher limit. The reviewer approved the revised plan.\n\nThe plan is ready: four steps, about a day of work. Reply go and I'll spawn a developer for step 1.",
      ],
      [dana, lead, "09:52", "Go. Keep the limits in config so we can tune them without a deploy."],
      [
        lead,
        dana,
        "09:53",
        "A developer is on step 1 in its own worktree, with the limits in `config/limits.ts`. I'll tell you when the pull request is open.",
      ],
    ];
    let i = 0;
    for (const [from, to, hhmm, body] of thread)
      await message(s, { id: `msg-lead-${++i}`, from, to, hhmm, body });

    const chiefId = await idOf(s, CHIEF);
    // The welcome is written at creation, so it would sit below the story; the shot starts with Dana's first message.
    await s.sql(`delete from messages where from_id = ${lit(chiefId)}`);
    const staffing = [
      [
        dana,
        chiefId,
        "09:24",
        "I run acme-shop, a small online store. Support tickets pile up, and my code changes never get a proper review. Who should I have on the team?",
      ],
      [
        chiefId,
        dana,
        "09:25",
        "I'd start with two agents:\n\n- **Lead** takes a feature, gets a plan written and reviewed, then hands it to a developer.\n- **Support triage** sorts new tickets and flags the urgent ones.\n\nReply go and I'll create both.",
      ],
      [dana, chiefId, "09:27", "Go."],
      [
        chiefId,
        dana,
        "09:29",
        "Both are ready. Lead is waiting for its first feature: message it directly, or tell me and I'll pass it on.",
      ],
      [dana, chiefId, "09:54", "How is checkout rate limiting going?"],
      [
        chiefId,
        dana,
        "09:55",
        "I asked Lead: the plan passed review and a developer is on step 1. Lead will tell you when the pull request is open.",
      ],
    ];
    for (const [from, to, hhmm, body] of staffing)
      await message(s, { id: `msg-chief-${++i}`, from, to, hhmm, body });
    for (const handle of ["lead", "support-triage"])
      await created(s, {
        chief: chiefId,
        owner: dana,
        handle,
        hhmm: "09:28",
        id: `msg-created-${handle}`,
      });

    const dev = await idOf(s, DEVELOPER);
    await s.sql(
      `insert into turns (id, agent_id, started_at, origin_kind) values ('turn-dev-1', ${lit(dev)}, ${lit(at("09:53"))}, 'message')`,
    );
    let seq = 0;
    for (const { at: when, turn, e } of developerSession("lead")) {
      await s.sql(
        `insert into session_events (agent_id, seq, turn_id, type, payload, at)
         values (${lit(dev)}, ${++seq}, ${turn ? "'turn-dev-1'" : "null"}, ${lit(e.type)}, ${json(e)}, ${lit(when)})`,
      );
    }
  },

  shots: [
    {
      name: "hero",
      route: (s) => `/agents/${s.refs[CHIEF]}/chat`,
      waitFor: "main",
      height: 875,
      setup: [liveStatus, noDetails],
    },
    {
      name: "lead",
      route: (s) => `/agents/${s.refs.lead}/chat`,
      waitFor: "main",
      height: 830,
      setup: [liveStatus, noDetails],
    },
    {
      name: "session",
      route: (s) => `/agents/${s.refs[DEVELOPER]}/session`,
      waitFor: "main",
      height: 1100,
      setup: [
        liveStatus,
        noDetails,
        { waitFor: "text=Run the API tests" },
        // Open the folded runs of calls so the reads, edits, tests and commit show.
        async (page) => {
          const groups = page.locator("main button[aria-expanded=false]", {
            hasText: /^(Ran|Read|Edited) .*·/,
          });
          for (let n = await groups.count(); n > 0; n--) await groups.first().click();
          await page
            .getByRole("button", { name: /Run the middleware tests/ })
            .first()
            .click();
        },
        { wait: 300 },
      ],
    },
    { name: "team", route: "/agents", waitFor: "main", height: 640, setup: [liveStatus] },
  ],
};
