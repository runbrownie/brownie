import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { claudeProjectDirName } from "@brownie/harness";
import type { HarnessEvent } from "@brownie/shared";
import { vi } from "vitest";
import { ev, type FakeDriver } from "../agents/testing/fake-driver.ts";
import type { DriveClient } from "../drive/client.ts";
import { type makeTestApp, runtimeOf } from "../test/helpers.ts";

type TestApp = Awaited<ReturnType<typeof makeTestApp>>;

/** A Claude session JSONL: a user prompt and one finished assistant entry `anchor` whose prompt was `contextTokens` long. */
export function claudeSession(anchor: string, contextTokens = 1200): string {
  return [
    { type: "user", uuid: "u-1", message: { role: "user", content: "hello" } },
    {
      type: "assistant",
      uuid: anchor,
      message: {
        role: "assistant",
        content: [{ type: "text", text: "hi" }],
        stop_reason: "end_turn",
        usage: {
          input_tokens: contextTokens - 200,
          cache_read_input_tokens: 150,
          cache_creation_input_tokens: 50,
          output_tokens: 3,
        },
      },
    },
    { type: "last-prompt", lastPrompt: "hello" },
  ]
    .map((l) => `${JSON.stringify(l)}\n`)
    .join("");
}

/** A Claude session JSONL with no clean point to cut at: its only turn is still in a tool call. */
export function unfinishedSession(): string {
  return [
    { type: "user", uuid: "u-1", message: { role: "user", content: "hello" } },
    {
      type: "assistant",
      uuid: "a-open",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "tu-open", name: "Bash", input: {} }],
        stop_reason: "tool_use",
      },
    },
  ]
    .map((l) => `${JSON.stringify(l)}\n`)
    .join("");
}

/**
 * A Claude session JSONL right after a manual `/compact`, reduced to the lines the cut reads (the real file also has
 * the command's meta and echo lines after the summary): a finished turn `anchor`, the compaction's boundary and its
 * summary `summary` (`postTokens` after it), then the agent's next turn, still running in a tool call.
 */
export function compactedSession(anchor: string, summary: string, postTokens = 3058): string {
  return `${[
    ...claudeSession(anchor).split("\n").slice(0, 2),
    JSON.stringify({ type: "last-prompt", lastPrompt: "hello" }),
    JSON.stringify({
      type: "system",
      subtype: "compact_boundary",
      uuid: "boundary-1",
      parentUuid: null,
      logicalParentUuid: anchor,
      compactMetadata: { trigger: "manual", preTokens: 19065, postTokens },
    }),
    JSON.stringify({
      type: "user",
      uuid: summary,
      parentUuid: "boundary-1",
      isCompactSummary: true,
      message: { role: "user", content: "[summary]" },
    }),
    JSON.stringify({ type: "user", uuid: "p-next", message: { role: "user", content: "next" } }),
    JSON.stringify({
      type: "assistant",
      uuid: "p-next-call",
      message: {
        content: [{ type: "tool_use", id: "tu-next", name: "Bash", input: {} }],
        stop_reason: "tool_use",
      },
    }),
  ].join("\n")}\n`;
}

/**
 * A session's own session JSONL after its first turn: the copy of `claudeSession(anchor)` up to the anchor, then the
 * session's own prompt and reply in `sessionId`. `foreign` puts the source's in-flight prompt (session `sess-p`) right
 * after the anchor, as a fork that carried it would; `"rewritten"` gives that line the session's own `sessionId` (D61).
 */
export function sessionTranscript(
  anchor: string,
  sessionId: string,
  o: { foreign?: boolean | "rewritten" } = {},
) {
  const copy = claudeSession(anchor).split("\n").slice(0, 2);
  const line = (x: object) => JSON.stringify(x);
  const carriedIn = o.foreign === "rewritten" ? sessionId : "sess-p";
  return `${[
    ...copy,
    ...(o.foreign
      ? [line({ type: "user", uuid: "p-2", sessionId: carriedIn, message: { content: "next" } })]
      : []),
    line({ type: "user", uuid: "b-u1", sessionId, message: { content: "brief" } }),
    line({ type: "assistant", uuid: "b-a1", sessionId, message: { content: [] } }),
  ].join("\n")}\n`;
}

/** A Codex rollout whose last completed turn is `turnId`, `contextTokens` long. */
export function codexRollout(turnId: string, contextTokens = 1200): string {
  return [
    { type: "session_meta", payload: { id: "thread" } },
    { type: "event_msg", payload: { type: "task_started", turn_id: turnId } },
    {
      type: "event_msg",
      payload: {
        type: "token_count",
        info: { last_token_usage: { total_tokens: contextTokens } },
      },
    },
    { type: "event_msg", payload: { type: "task_complete", turn_id: turnId } },
  ]
    .map((l) => `${JSON.stringify(l)}\n`)
    .join("");
}

/** `<config dir>/projects/<encoded cwd>`: where Claude Code keeps a session started in `cwd`. */
export const claudeProjectDir = (configDir: string, cwd: string) =>
  path.posix.join(configDir, "projects", claudeProjectDirName(cwd));

/** The drive path of one of an agent's config folders (`.claude-config[-<session>]`, `.codex-home[-<session>]`). */
export const driveConfigOf = (ownerRef: string, dir = ".claude-config") =>
  `/agents/${ownerRef}/${dir}`;

/** Writes `content` to the drive at `file`, as a harness writes it through the mount. */
export async function putDriveFile(drive: DriveClient, file: string, content: string) {
  await drive.write(file, Buffer.from(content));
}

/**
 * Every entry under the drive folder `dir`, by relative path: a file's bytes (base64), a folder, or a link and its
 * target (never followed).
 */
export async function driveTree(drive: DriveClient, dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (folder: string) => {
    for (const e of await drive.list(folder)) {
      const rel = path.posix.relative(dir, e.path);
      if (e.kind === "dir") {
        out[rel] = "<dir>";
        await walk(e.path);
      } else if (e.kind === "link") out[rel] = `<link ${e.linkTarget}>`;
      else out[rel] = (await drive.read(e.path))?.body.toString("base64") ?? "<gone>";
    }
  };
  await walk(dir);
  return out;
}

export function writeFile(file: string, content: string) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

/**
 * Starts `handle` with a human message and runs one cleanly completed turn on session `sessionId` (the end-of-loop
 * reminder that follows ends by itself). Returns the process.
 */
export async function completeTurn(
  t: TestApp,
  driver: FakeDriver,
  o: {
    handle: string;
    ref: string;
    cookie: string;
    sessionId: string;
    /** The turn_end's extra fields (an ACP turn's `cutId` and `context`). */
    end?: Partial<Extract<HarnessEvent, { type: "turn_end" }>>;
  },
) {
  const before = driver.startsOf(o.handle).length;
  await t.app.inject({
    method: "POST",
    url: "/api/messages",
    headers: { cookie: o.cookie },
    payload: { to: [o.ref], body: "work", urgent: false },
  });
  await vi.waitFor(() => {
    if (driver.startsOf(o.handle).length <= before) throw new Error(`${o.handle} not started`);
  });
  const p = driver.startsOf(o.handle).at(-1);
  if (!p) throw new Error("no process");
  p.emit(ev.session(o.sessionId), ev.turn(), ev.usage(), ev.end(o.end));
  await (await runtimeOf(t.app, o.handle))?.settled();
  return p;
}
