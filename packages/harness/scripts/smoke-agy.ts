// Task 7's live smoke of the host agy (PR 3 plan; never CI). Run once, by hand:
//   BROWNIE_AGY_SMOKE=1 pnpm --filter @brownie/harness exec tsx scripts/smoke-agy.ts
// It drives `/home/ubuntu/.local/bin/agy acp` (signed-in default, no --gemini-dir) through `createAcpDriver` with at
// most 5 prompts, writes only under /tmp/dev-agy-pr3-smoke/, and prints event types, PASS/FAIL lines and shape checks:
// never text, ids, emails, usage figures or payloads. It never reads agy's credential or other undocumented files.
// BROWNIE_AGY_SMOKE_BIN (an absolute path under /tmp/) swaps in a fake agy for a dry run.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type HarnessEvent, harnessHookPayloadSchema } from "@brownie/shared";
import { createAcpDriver } from "../src/acp/driver.ts";
import { agyPromptHash } from "../src/antigravity/hooks.ts";
import { AGY_ARGS, agyProfile } from "../src/antigravity/profile.ts";
import { splitAgyCallId } from "../src/antigravity/tools.ts";
import { AsyncQueue } from "../src/async-queue.ts";
import type { DriverLog } from "../src/process-support.ts";
import { localTransport } from "../src/transport/local.ts";
import type { Transport } from "../src/transport/types.ts";
import type { AgentRuntimeSpec, HarnessProcess } from "../src/types.ts";

const say = (line: string) => process.stdout.write(`${line}\n`);

if (process.env.BROWNIE_AGY_SMOKE !== "1") {
  process.stderr.write(
    "smoke-agy: refusing to run: it drives the host agy on a real account (at most 5 prompts). Set BROWNIE_AGY_SMOKE=1.\n",
  );
  process.exit(1);
}

const REAL_BIN = "/home/ubuntu/.local/bin/agy";
const SCRATCH = "/tmp/dev-agy-pr3-smoke";
const WS = path.join(SCRATCH, "ws");
const HOOK_SCRIPT = path.join(SCRATCH, "hook.mjs");
const HOOK_LOG = path.join(SCRATCH, "hooks.jsonl");
const MAX_PROMPTS = 5;
const OVERRIDE = process.env.BROWNIE_AGY_SMOKE_BIN;
if (
  OVERRIDE !== undefined &&
  !(path.isAbsolute(OVERRIDE) && path.normalize(OVERRIDE).startsWith("/tmp/"))
) {
  process.stderr.write("smoke-agy: BROWNIE_AGY_SMOKE_BIN must be an absolute path under /tmp/\n");
  process.exit(1);
}
const BIN = OVERRIDE ?? REAL_BIN;
/** Only ever `stat`ed, never opened. A dry run stats a stub beside the fake instead. */
const TOKEN_FILE = OVERRIDE
  ? path.join(path.dirname(OVERRIDE), "token-stub")
  : path.join(homedir(), ".gemini", "antigravity-cli", "antigravity-oauth-token-unified");
const SCHEMA_URL = pathToFileURL(
  fileURLToPath(new URL("../../shared/src/harness-hooks.ts", import.meta.url)),
).href;

const PROMPTS: { text: string; timeoutMs: number; bgSoftMs: number }[] = [
  { text: "Reply OK.", timeoutMs: 90_000, bgSoftMs: 0 },
  { text: "Run `echo one` and reply DONE.", timeoutMs: 120_000, bgSoftMs: 0 },
  {
    text: "Run `sleep 8` in the background (WaitMsBeforeAsync 500), then reply BG.",
    timeoutMs: 150_000,
    bgSoftMs: 45_000,
  },
  {
    text: "Use invoke_subagent to start one subagent with Role 'echoer' that runs `echo sub-ok`.",
    timeoutMs: 240_000,
    bgSoftMs: 180_000,
  },
  { text: "/compact", timeoutMs: 120_000, bgSoftMs: 0 },
];
const QUIET_MS = 3_000;

class SmokeError extends Error {
  override name = "SmokeError";
}

/** The hard budget: a 6th prompt throws before anything is written. */
const budget = {
  used: 0,
  take() {
    if (this.used >= MAX_PROMPTS)
      throw new SmokeError(`prompt budget exhausted: refusing prompt ${this.used + 1}`);
    this.used++;
  },
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const yn = (b: boolean) => (b ? "yes" : "no");
/** A name agy chose (a tool, a key, a status): printed only when it looks like one. */
const nm = (v: unknown) =>
  typeof v === "string" && /^[A-Za-z_][\w.:/-]{0,63}$/.test(v) ? v : "<odd>";
const list = (s: Iterable<unknown>) => `[${[...new Set([...s].map(nm))].sort().join(",")}]`;
const check = (name: string, ok: boolean, detail = "") =>
  say(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);

async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await sleep(200);
  }
  return cond();
}

// ---- the child env and our own processes ------------------------------------------------------------------------

/** process.env without secrets, Brownie's switches, other gemini/agy settings or a node loader; HOME stays. */
function agyEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env))
    if (
      v !== undefined &&
      !/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH/i.test(k) &&
      !/^(BROWNIE_|GEMINI_|GOOGLE_|AGY_|NODE_OPTIONS$)/.test(k)
    )
      env[k] = v;
  return {
    ...env,
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    AGY_ACP_FORCE_FILE_STORAGE: "1",
    AGY_CLI_DISABLE_AUTO_UPDATE: "1",
  };
}
const ENV = agyEnv();
const SPEC: AgentRuntimeSpec = {
  agentId: "smoke",
  ref: "smoke",
  cwd: WS,
  env: ENV,
  bin: BIN,
  model: "gemini-helium",
  effort: "low",
  harness: { id: "antigravity", permissionMode: "auto" },
  mounts: [],
};

/** Every agy we started, killed (whole process group) on the way out. */
const started: Transport[] = [];
const killAll = () => {
  for (const t of started) void t.forceKill();
};
function track(t: Transport, label: string): Transport {
  started.push(t);
  say(`agy pid (${label}): ${t.pid ?? "none"}`);
  return t;
}

// ---- what the wire shows (raw ACP lines, inspected, never printed) ------------------------------------------------

type ToolSeen = {
  name?: string;
  kind?: string;
  child: boolean;
  keys: Set<string>;
  meta: Set<string>;
  statuses: string[];
};
const wire = {
  kinds: new Set<string>(),
  requests: new Set<string>(),
  chunks: 0,
  chunksWithId: 0,
  usage: 0,
  usageWithTurn: 0,
  tools: new Map<string, ToolSeen>(),
  /** sha256(Prompt)[:16] of every invoke_subagent entry. */
  promptHashes: new Set<string>(),
};

function seeTool(u: Obj) {
  const id = typeof u.toolCallId === "string" ? u.toolCallId : undefined;
  if (!id) return;
  let t = wire.tools.get(id);
  if (!t) {
    t = { child: !!splitAgyCallId(id), keys: new Set(), meta: new Set(), statuses: [] };
    wire.tools.set(id, t);
  }
  if (typeof u.name === "string") t.name = u.name;
  if (typeof u.kind === "string") t.kind = u.kind;
  if (isObj(u._meta)) for (const k of Object.keys(u._meta)) t.meta.add(k);
  if (typeof u.status === "string" && t.statuses.at(-1) !== u.status) t.statuses.push(u.status);
  if (!isObj(u.rawInput)) return;
  const raw = u.rawInput;
  for (const k of Object.keys(raw)) t.keys.add(k);
  const entries = Array.isArray(raw.Subagents) ? raw.Subagents : "Role" in raw ? [raw] : [];
  for (const e of entries)
    if (isObj(e) && typeof e.Prompt === "string") wire.promptHashes.add(agyPromptHash(e.Prompt));
}

function observe(line: string) {
  let m: unknown;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  if (!isObj(m)) return;
  if (typeof m.method === "string" && m.id !== undefined) wire.requests.add(m.method);
  if (m.method === "session/request_permission" && isObj(m.params) && isObj(m.params.toolCall))
    seeTool(m.params.toolCall);
  if (m.method !== "session/update" || !isObj(m.params) || !isObj(m.params.update)) return;
  const u = m.params.update;
  const kind = typeof u.sessionUpdate === "string" ? u.sessionUpdate : "?";
  wire.kinds.add(kind);
  if (kind === "agent_message_chunk") {
    wire.chunks++;
    if (typeof u.messageId === "string" && u.messageId) wire.chunksWithId++;
  } else if (kind === "usage_update") {
    wire.usage++;
    const ag = isObj(u._meta) && isObj(u._meta.antigravity) ? u._meta.antigravity : undefined;
    if (ag && isObj(ag.turnUsage)) wire.usageWithTurn++;
  } else if (kind === "tool_call" || kind === "tool_call_update") seeTool(u);
}

/** The transport with its stdout teed through `observe`; `exit` waits for the tee. */
function tee(t: Transport): Transport {
  const out = new AsyncQueue<string>();
  const pumped = (async () => {
    for await (const l of t.stdout) {
      try {
        observe(l);
      } catch {
        // An odd line is the driver's business.
      }
      out.push(l);
    }
    out.end();
  })();
  return {
    get pid() {
      return t.pid;
    },
    write: (l) => t.write(l),
    endInput: () => t.endInput(),
    stdout: out,
    stderr: t.stderr,
    exit: Promise.all([t.exit, pumped]).then(([e]) => e),
    terminate: () => t.terminate(),
    forceKill: () => t.forceKill(),
  };
}

// ---- hooks: the scratch cwd's .agents/hooks.json runs hook.mjs, which appends to hooks.jsonl ---------------------

const HOOK_JS = `// Smoke hook: appends the allowlisted payload (harnessHookPayloadSchema) plus key names; never text.
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
const out = (o) => appendFileSync(${JSON.stringify(HOOK_LOG)}, JSON.stringify(o) + "\\n");
try {
  const { harnessHookPayloadSchema } = await import(${JSON.stringify(SCHEMA_URL)});
  const p = JSON.parse(readFileSync(0, "utf8") || "{}");
  const tc = p.toolCall && typeof p.toolCall === "object" ? p.toolCall : undefined;
  const a = tc && tc.args && typeof tc.args === "object" ? tc.args : {};
  const cut = (v, n) => (typeof v === "string" ? v.slice(0, n) : undefined);
  const bool = (v) => (v === undefined || v === null ? undefined : Boolean(v));
  const child = p.hookEventName === "SessionStart" && p.conversationId !== p.rootConversationId;
  const candidate = {
    hookEventName: p.hookEventName,
    conversationId: p.conversationId,
    rootConversationId: p.rootConversationId,
    ...(tc ? { toolCall: { id: tc.id, name: tc.name, args: {
      ...a,
      CommandLine: cut(a.CommandLine, 500),
      Role: cut(a.Role, 200),
      ConversationIds: Array.isArray(a.ConversationIds) ? a.ConversationIds.slice(0, 50) : undefined,
      Subagents: Array.isArray(a.Subagents)
        ? a.Subagents.slice(0, 20).map((s) => ({ Role: cut(s && s.Role, 200), TypeName: s && s.TypeName }))
        : undefined,
    } } } : {}),
    error: bool(p.error),
    fullyIdle: bool(p.fullyIdle),
    terminationReason: cut(p.terminationReason, 100),
    ...(child && typeof p.lastUserInput === "string"
      ? { promptHash: createHash("sha256").update(p.lastUserInput).digest("hex").slice(0, 16) }
      : {}),
  };
  const r = harnessHookPayloadSchema.safeParse(candidate);
  out({
    ok: r.success,
    payload: r.success ? r.data : undefined,
    issues: r.success ? undefined : r.error.issues.map((i) => i.path.join(".")),
    topKeys: Object.keys(p).sort(),
    argKeys: tc ? Object.keys(a).sort() : undefined,
    errType: typeof p.error,
  });
} catch (e) {
  out({ ok: false, crash: e && e.name ? String(e.name) : "error" });
}
process.stdout.write("{}");
`;

function prepareScratch() {
  mkdirSync(path.join(WS, ".agents"), { recursive: true });
  writeFileSync(HOOK_SCRIPT, HOOK_JS);
  // Truncated, unless a dry run's fake already writes into it.
  if (!OVERRIDE || !existsSync(HOOK_LOG)) writeFileSync(HOOK_LOG, "");
  const cmd = [{ type: "command", command: `${process.execPath} ${HOOK_SCRIPT}` }];
  const tool = [{ matcher: "*", hooks: cmd }];
  writeFileSync(
    path.join(WS, ".agents", "hooks.json"),
    JSON.stringify({
      smoke: {
        SessionStart: cmd,
        PreToolUse: tool,
        PostToolUse: tool,
        PreInvocation: cmd,
        PostInvocation: cmd,
        Stop: cmd,
      },
    }),
  );
}

type HookLine = {
  ok: boolean;
  payload?: unknown;
  issues?: string[];
  topKeys?: string[];
  argKeys?: string[];
  errType?: string;
  crash?: string;
};
const hooks = {
  read: 0,
  lines: [] as HookLine[],
  forwarded: [] as ReturnType<typeof harnessHookPayloadSchema.parse>[],
};

/** New hooks.jsonl lines → validated again → `proc.hook`, as the server's hook route would. */
function pollHooks(proc: HarnessProcess | undefined) {
  let text: string;
  try {
    text = readFileSync(HOOK_LOG, "utf8");
  } catch {
    return;
  }
  const end = text.lastIndexOf("\n") + 1;
  if (end <= hooks.read) return;
  const fresh = text.slice(hooks.read, end);
  hooks.read = end;
  for (const l of fresh.split("\n").filter(Boolean)) {
    let h: HookLine;
    try {
      h = JSON.parse(l) as HookLine;
    } catch {
      h = { ok: false, crash: "unparsable line" };
    }
    hooks.lines.push(h);
    if (!h.ok) continue;
    const r = harnessHookPayloadSchema.safeParse(h.payload);
    if (!r.success) continue;
    hooks.forwarded.push(r.data);
    proc?.hook?.(r.data);
  }
}

// ---- 1. agy login --status and the token file's stat --------------------------------------------------------------

function loginStatusCheck() {
  const st = () => {
    try {
      const s = statSync(TOKEN_FILE);
      return { mtimeMs: s.mtimeMs, size: s.size, ino: s.ino };
    } catch {
      return undefined;
    }
  };
  const before = st();
  const r = spawnSync(BIN, ["login", "--status"], {
    cwd: WS,
    env: ENV,
    stdio: "ignore",
    timeout: 30_000,
    killSignal: "SIGKILL",
  });
  say(`agy pid (login --status): ${r.pid ?? "none"}; exit: ${r.status ?? r.signal ?? "?"}`);
  const after = st();
  if (!before || !after) {
    say(`token file present before/after: ${yn(!!before)}/${yn(!!after)}`);
    say(`login --status rewrites token file: ${yn(!!before !== !!after)}`);
    return;
  }
  const changed = (["mtimeMs", "size", "ino"] as const).filter((k) => before[k] !== after[k]);
  say(
    `login --status rewrites token file: ${yn(changed.length > 0)}${changed.length ? ` (changed: ${changed.join(",")})` : ""}`,
  );
}

// ---- 2. session/resume twice on a random UUID, on a fresh process (no prompt) -------------------------------------

async function resumeCheck() {
  const t = track(localTransport(SPEC, [...AGY_ARGS]), "resume check");
  const waiters = new Map<number, (r: string) => void>();
  void (async () => {
    for await (const l of t.stdout) {
      let m: unknown;
      try {
        m = JSON.parse(l);
      } catch {
        continue;
      }
      if (!isObj(m)) continue;
      if (typeof m.id === "number" && m.method === undefined)
        waiters.get(m.id)?.(isObj(m.error) ? `code ${String(m.error.code)}` : "ok");
      else if (typeof m.method === "string" && m.id !== undefined)
        void t
          .write(
            JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "no" } }),
          )
          .catch(() => {});
    }
  })();
  const call = (id: number, method: string, params: unknown) =>
    new Promise<string>((resolve) => {
      const timer = setTimeout(() => resolve("timeout"), 30_000);
      waiters.set(id, (r) => {
        clearTimeout(timer);
        resolve(r);
      });
      t.write(JSON.stringify({ jsonrpc: "2.0", id, method, params })).catch(() =>
        resolve("write failed"),
      );
    });
  try {
    const init = await call(1, "initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "brownie-smoke", version: "0" },
    });
    if (init !== "ok") return say(`FAIL resume check: initialize ${init}`);
    const params = { sessionId: randomUUID(), cwd: WS, mcpServers: [] };
    const first = await call(2, "session/resume", params);
    const second = await call(3, "session/resume", params);
    say(`resume on a random UUID: first=${first} second=${second}`);
    say(`-32603 repeats on retry: ${yn(first === "code -32603" && second === "code -32603")}`);
  } finally {
    t.endInput();
    await Promise.race([t.exit, sleep(3_000)]);
    await t.forceKill();
  }
}

// ---- 3. the session: 5 prompts at most ------------------------------------------------------------------------------

const logged = new Map<string, number>();
const log: DriverLog = {
  debug: () => {},
  warn: (_o, msg) => logged.set(`warn ${msg}`, (logged.get(`warn ${msg}`) ?? 0) + 1),
  error: (_o, msg) => logged.set(`error ${msg}`, (logged.get(`error ${msg}`) ?? 0) + 1),
};

/** Consecutive repeats folded: "assistant_text x3". */
function fold(types: string[]): string {
  const out: string[] = [];
  let i = 0;
  while (i < types.length) {
    let j = i;
    while (types[j + 1] === types[i]) j++;
    out.push(j > i ? `${types[i]} x${j - i + 1}` : String(types[i]));
    i = j + 1;
  }
  return out.join(", ");
}

async function session() {
  const driver = createAcpDriver({ ...agyProfile, args: () => [...AGY_ARGS] }, { log });
  const proc = driver.start(SPEC, {
    transport: (s, a) => track(tee(localTransport(s, a)), "session"),
  });
  const events: HarnessEvent[] = [];
  let lastAt = Date.now();
  let exited = false;
  const drained = (async () => {
    for await (const e of proc.events) {
      events.push(e);
      lastAt = Date.now();
    }
    exited = true;
  })();
  const poller = setInterval(() => pollHooks(proc), 250);
  const of = <T extends HarnessEvent["type"]>(type: T, from = 0) =>
    events.slice(from).filter((e): e is Extract<HarnessEvent, { type: T }> => e.type === type);
  const openTurns = () => of("turn_started").length - of("turn_end").length;
  const openTasks = () => {
    const done = new Set(of("background_task_finished").map((e) => e.taskId));
    return of("background_task_started").filter((e) => !done.has(e.taskId)).length;
  };
  try {
    await waitFor(
      () => exited || of("session_started").length > 0 || of("error").length > 0,
      90_000,
    );
    const st = of("session_started")[0];
    say(`start events: ${fold(events.map((e) => e.type))}`);
    if (!st) return say("FAIL session did not start: no prompt sent");
    const version = /^[\w.+-]{1,40}$/.test(st.harnessVersion) ? st.harnessVersion : "<odd>";
    check('session_started.harnessVersion === "1.6.4"', st.harnessVersion === "1.6.4", version);

    for (const [i, p] of PROMPTS.entries()) {
      const n = i + 1;
      const from = events.length;
      const t0 = Date.now();
      budget.take();
      say(`prompt ${n}/${MAX_PROMPTS} sent`);
      try {
        if (p.text === "/compact") await proc.control("compact");
        else if (proc.raw) await proc.raw(p.text);
        else throw new SmokeError("the process has no raw()");
      } catch (err) {
        report(err);
        say(`stopping: prompt ${n} could not be sent`);
        break;
      }
      const settled = await waitFor(
        () =>
          exited ||
          (of("turn_end", from).length > 0 &&
            openTurns() === 0 &&
            Date.now() - lastAt >= QUIET_MS &&
            (openTasks() === 0 || Date.now() - t0 >= p.bgSoftMs)),
        p.timeoutMs,
      );
      say(`prompt ${n} events: ${fold(events.slice(from).map((e) => e.type))}`);
      if (openTasks() > 0) say(`prompt ${n}: ${openTasks()} background task(s) still open`);
      if (exited) {
        say(`stopping: agy exited after prompt ${n}`);
        break;
      }
      if (!settled) {
        say(`stopping: prompt ${n} did not settle within ${p.timeoutMs / 1000}s`);
        break;
      }
      if (of("error", from).length || of("rate_limited", from).length) {
        say(`stopping: prompt ${n} brought an error or rate_limited event`);
        break;
      }
    }
    await sleep(2_000);
    pollHooks(proc);

    // ---- the checks ----
    check(
      "every agent_message_chunk has messageId",
      wire.chunks > 0 && wire.chunksWithId === wire.chunks,
      `${wire.chunksWithId}/${wire.chunks}`,
    );
    check(
      "usage_update has _meta.antigravity.turnUsage",
      wire.usageWithTurn > 0,
      `${wire.usageWithTurn}/${wire.usage} updates; usage events: ${of("usage").length}`,
    );
    const ids = [...wire.tools.keys()];
    const childIds = ids.filter((id) => splitAgyCallId(id));
    check("a child call id splits with splitAgyCallId", childIds.length > 0, `${childIds.length}`);
    const childConvs = new Set(
      hooks.forwarded
        .filter((h) => h.conversationId !== h.rootConversationId)
        .map((h) => h.conversationId),
    );
    check(
      "split child ids name a hook child conversation",
      childIds.length > 0 &&
        childIds.every((id) => childConvs.has(splitAgyCallId(id)?.child ?? "")),
    );
    const childStarts = hooks.forwarded.filter(
      (h) => h.hookEventName === "SessionStart" && h.conversationId !== h.rootConversationId,
    );
    const hashed = childStarts.filter((h) => h.promptHash !== undefined);
    const d27 = hashed.length > 0 && hashed.every((h) => wire.promptHashes.has(h.promptHash ?? ""));
    check("child SessionStart promptHash === sha256(Prompt)[:16]", d27);
    say(`D27 lastUserInput==Prompt sha: ${yn(d27)}`);
    say(
      `D27 evidence: child SessionStarts=${childStarts.length}, with hash=${hashed.length}, entry Prompts hashed=${wire.promptHashes.size}`,
    );
    const toolHooks = hooks.forwarded.filter(
      (h) => h.toolCall && h.toolCall.name !== "send_message",
    );
    const joined = toolHooks.filter((h) => {
      const id = h.toolCall?.id ?? "";
      return wire.tools.has(
        h.conversationId === h.rootConversationId ? id : `${h.conversationId}:${id}`,
      );
    });
    check(
      "hook toolCall.id joins the ACP local id",
      toolHooks.length > 0 && joined.length === toolHooks.length,
      `${joined.length}/${toolHooks.length} tool hooks`,
    );
    const compacted = of("compacted")[0];
    check("/compact gives a compacted event", !!compacted);
    say(
      `compacted: ${yn(!!compacted)}; postTokens < preTokens: ${yn(!!compacted && compacted.postTokens < compacted.preTokens)}`,
    );

    // ---- the shapes ----
    const byName = new Map<string, ToolSeen[]>();
    for (const t of wire.tools.values()) {
      const k = t.name ?? `?kind=${t.kind ?? "?"}`;
      byName.set(k, [...(byName.get(k) ?? []), t]);
    }
    for (const [name, ts] of [...byName].sort(([a], [b]) => a.localeCompare(b)))
      say(
        `tool ${name.startsWith("?") ? `(no name) kind=${nm(name.slice(6))}` : nm(name)}: calls=${ts.length} child=${ts.filter((t) => t.child).length} kind=${list(ts.map((t) => t.kind ?? "-"))} rawInputKeys=${list(ts.flatMap((t) => [...t.keys]))} _metaKeys=${list(ts.flatMap((t) => [...t.meta]))} statuses=${[...new Set(ts.map((t) => t.statuses.map(nm).join(">")))].join(" | ")}`,
      );
    say(
      `tool-call _meta keys (any tool, MCP per-call id?): ${list([...wire.tools.values()].flatMap((t) => [...t.meta]))}`,
    );
    const hookTools = new Map<string, Set<string>>();
    for (const h of hooks.lines) {
      const p = h.payload;
      const name = isObj(p) && isObj(p.toolCall) ? p.toolCall.name : undefined;
      if (typeof name !== "string") continue;
      const set = hookTools.get(name) ?? new Set();
      for (const k of h.argKeys ?? []) set.add(k);
      hookTools.set(name, set);
    }
    for (const [name, keys] of hookTools) say(`hook tool ${nm(name)}: argKeys=${list(keys)}`);
    const evCount = new Map<string, number>();
    for (const h of hooks.forwarded)
      evCount.set(h.hookEventName, (evCount.get(h.hookEventName) ?? 0) + 1);
    say(
      `hooks: lines=${hooks.lines.length} forwarded=${hooks.forwarded.length} ${[...evCount].map(([k, v]) => `${k}=${v}`).join(" ")}`,
    );
    const bad = hooks.lines.filter((h) => !h.ok);
    if (bad.length)
      say(
        `hook lines refused: ${bad.length}; crash=${list(bad.flatMap((h) => (h.crash ? [h.crash.replace(/\s/g, "_")] : [])))} issuePaths=${list(bad.flatMap((h) => h.issues ?? []))}`,
      );
    say(`hook payload keys: ${list(hooks.lines.flatMap((h) => h.topKeys ?? []))}`);
    say(`hook error field types: ${list(hooks.lines.map((h) => h.errType ?? "-"))}`);
    say(`session/update kinds: ${list(wire.kinds)}`);
    say(`agent requests: ${list(wire.requests)}`);
    say(`event types: ${list(events.map((e) => e.type))}`);
    for (const [k, v] of logged)
      say(`driver ${k.replace(/[^\w\s/:.,'()-]/g, "?").slice(0, 100)} x${v}`);
  } finally {
    clearInterval(poller);
    try {
      const exit = await proc.stop({ graceMs: 3_000, termWaitMs: 3_000 });
      say(`agy exit: code=${exit.code ?? "-"} signal=${exit.signal ?? "-"}`);
    } catch (err) {
      report(err);
    }
    await proc.forceKill().catch(() => {});
    await Promise.race([drained, sleep(3_000)]);
  }
}

function report(err: unknown) {
  const name = err instanceof Error ? err.name : typeof err;
  const code =
    isObj(err) && (typeof err.code === "number" || typeof err.code === "string")
      ? ` code=${String(err.code)
          .replace(/[^\w-]/g, "")
          .slice(0, 20)}`
      : "";
  say(`error: ${name}${code}${err instanceof SmokeError ? `: ${err.message}` : ""}`);
}

process.on("exit", killAll);
for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, () => {
    killAll();
    say(`interrupted; prompts used: ${budget.used}`);
    process.exit(130);
  });
process.on("unhandledRejection", (err) => report(err));

try {
  say(`binary: ${OVERRIDE ? "override under /tmp (dry run)" : "host agy"}; scratch: ${SCRATCH}`);
  prepareScratch();
  loginStatusCheck();
  await resumeCheck();
  await session();
} catch (err) {
  report(err);
  process.exitCode = 1;
} finally {
  killAll();
  say(`prompts used: ${budget.used}`);
}
