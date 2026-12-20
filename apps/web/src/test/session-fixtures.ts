import type {
  AgentDetail,
  AgentSummary,
  AnyEvent,
  Envelope,
  EventsPage,
  HarnessCapabilities,
  RunnerDetail,
  RunnerList,
  RunnerListItem,
  RunnerView,
  SessionEvent,
} from "@brownie/shared";
import { HARNESSES } from "@brownie/shared";
import { refFor } from "@/test/refs";

/** This machine (Host) as the payloads carry it: ready, not sandboxed, no image. */
export const hostRunner: RunnerView = {
  name: "this-machine-host",
  label: "This machine (Host)",
  status: "ready",
  capabilities: {
    sandboxed: false,
    image: false,
    dockerInside: false,
    browser: true,
    clock: "host",
    home: "user",
  },
};
/** An SSH Host runner as the payloads carry it: ready, not sandboxed, the agent's home a folder Brownie owns. */
export const sshHostRunner: RunnerView = {
  name: "gpu-box",
  label: "gpu-box",
  status: "ready",
  sshUser: "ubuntu",
  capabilities: {
    sandboxed: false,
    image: false,
    dockerInside: false,
    browser: false,
    clock: "host",
    home: "owned",
  },
};
/** This machine (Docker) as the payloads carry it: ready, sandboxed, with an image and Docker inside. */
export const dockerRunner: RunnerView = {
  name: "this-machine-docker",
  label: "This machine (Docker)",
  status: "ready",
  capabilities: {
    sandboxed: true,
    image: true,
    dockerInside: true,
    browser: true,
    clock: "utc",
    home: "owned",
  },
};
/** A text matcher for a line whose words are split across elements (runner names keep their hyphens
 *  in a no-break span): the innermost element whose whole text is `text`. */
export const wholeText =
  (text: string) =>
  (_: string, el: Element | null): boolean =>
    el?.textContent === text && !Array.from(el.children).some((c) => c.textContent === text);
/** A row of `GET /api/runners` for a runner view: this machine's by default, with no warnings or agents. */
export const runnerRow = (r: RunnerView, o: Partial<RunnerListItem> = {}): RunnerListItem => ({
  ...r,
  kind: "this_machine",
  isolation: r.capabilities.sandboxed ? "docker" : "host",
  failed: 0,
  warnings: 0,
  lastCheckedAt: null,
  agents: 0,
  ...o,
});
/** `GET /api/runners`: both this-machine runners (each overridable), This machine (Docker) the default. */
export const runnersBody = (
  o: {
    docker?: Partial<RunnerView>;
    host?: Partial<RunnerView>;
    /** More rows after this machine's two (an SSH runner's). */
    more?: RunnerListItem[];
    defaultRunner?: string;
  } = {},
): RunnerList => ({
  runners: [
    runnerRow({ ...dockerRunner, ...o.docker }),
    runnerRow({ ...hostRunner, ...o.host }),
    ...(o.more ?? []),
  ],
  defaultRunner: o.defaultRunner ?? dockerRunner.name,
});

/** `GET /api/runners/:name` for an SSH runner on Docker, ready, nothing naming it and no check run yet. */
export const runnerDetail = (o: Partial<RunnerDetail> = {}): RunnerDetail => ({
  ...dockerRunner,
  name: "gpu-box",
  label: "gpu-box",
  failed: 0,
  warnings: 0,
  lastCheckedAt: null,
  checks: [],
  checking: false,
  connection: {
    kind: "ssh",
    isolation: "docker",
    host: "gpu-box.lan",
    port: 22,
    user: "ubuntu",
    publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample brownie@gpu-box",
    hostKey: "SHA256:k3yN0wPinnedHostKeyFingerprintExample",
    serverAddress: { mode: "tunnel" },
  },
  agents: { total: 0, offset: 0, items: [] },
  profiles: [],
  kits: [],
  ...o,
});

let seq = 0;
const at = "2026-11-18T10:00:00.000Z";
/** An envelope as the server sends it: one part per row, so a single row's part is its own body. */
export const envelope = (e: Omit<Envelope, "parts"> & { parts?: Envelope["parts"] }): Envelope => ({
  ...e,
  parts: e.parts ?? [{ id: e.id, body: e.body, createdAt: at }],
});
export const se = (event: AnyEvent, turnId: string | null = "t1"): SessionEvent => ({
  seq: ++seq,
  agentRef: refFor("dev"),
  turnId,
  at,
  event,
});
type CallEv = Extract<AnyEvent, { type: "tool_call" }>;
/** A `tool_call` event with neutral `args` (required: the web reads `args`, never the tool name). */
export const toolCallEv = (c: CallEv): CallEv => c;
export const resetSeq = () => {
  seq = 0;
};

/** Claude Code's real capabilities (the shared table), so a change there reaches every golden that shows a control. */
export const allCapabilities: HarnessCapabilities = HARNESSES.claude.capabilities;

/** A complete AgentSummary: a root, local, active agent. */
export const agentSummary = (over: Partial<AgentSummary> = {}): AgentSummary => ({
  ref: refFor(over.handle ?? "dev"),
  handle: "dev",
  displayName: "Dev agent",
  description: "",
  status: "idle",
  turnOpen: false,
  runner: hostRunner,
  harness: "claude",
  harnessCapabilities: allCapabilities,
  kind: "persistent",
  chiefOfStaff: false,
  reportsTo: { kind: "human", ref: refFor("or"), handle: "or" },
  reports: 0,
  sessionCount: 0,
  canStartFromMain: false,
  openTasks: 0,
  credential: "work",
  depth: 0,
  archivedAt: null,
  restartPending: false,
  restartWaitingOn: 0,
  restartChanges: [],
  background: { tasks: [], crons: 0 },
  crons: [],
  cronZone: "UTC",
  stopCronsPending: false,
  scheduleCount: 0,
  model: null,
  effort: null,
  avatarVersion: null,
  color: null,
  ...over,
});

export const detail = (
  over: Partial<AgentSummary> = {},
  queue: AgentDetail["queue"] = [],
  lastSeq = 10,
): AgentDetail => ({
  agent: agentSummary(over),
  queue,
  lastSeq,
});

export function conversation(): EventsPage {
  resetSeq();
  return {
    hasMore: { before: false, after: false },
    events: [
      se({ type: "process_started", resumed: false }, null),
      se(
        {
          type: "message_in",
          messages: [
            envelope({
              id: "m1",
              from: "@or",
              fromKind: "human",
              kind: "message",
              urgent: true,
              body: "Please **list** files",
            }),
          ],
        },
        null,
      ),
      se(
        {
          type: "session_started",
          sessionId: "s",
          model: "claude-haiku-5-5",
          cwd: "/w",
          harness: "claude",
          harnessVersion: "2.1.327",
        },
        null,
      ),
      se({ type: "turn_started" }),
      se({
        type: "tool_call",
        callId: "tu1",
        name: "Bash",
        input: { command: "ls -la" },
        args: { op: "shell", command: "ls -la" },
      }),
      se({ type: "tool_result", callId: "tu1", text: "README.md\nsrc", isError: false }),
      se({ type: "assistant_text", text: "Two entries." }),
      se({
        type: "usage",
        model: "m",
        inputTokens: 1,
        outputTokens: 1,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        durationMs: 1,
        numTurns: 1,
      }),
      se({ type: "turn_end", isError: false, terminalReason: "completed", numTurns: 1 }),
      se(
        {
          type: "compacted",
          trigger: "manual",
          preTokens: 27545,
          postTokens: 15259,
          summary: "This session is being continued…",
        },
        "t2",
      ),
    ],
  };
}
