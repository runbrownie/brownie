import {
  AGENT_CONFIG_FILES,
  type AgentConfigFile,
  type AgentSummary,
  ApiError,
  agentConfigFilesFor,
  type ConfigureAgentResponse,
  type ProfileIssue,
  type RunnerView,
} from "@brownie/shared";
import type { EditorState } from "@codemirror/state";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useBlocker } from "@tanstack/react-router";
import {
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { AgentAvatar } from "@/components/agent-avatar";
import type { CodeEditorHandle } from "@/components/code-editor/code-editor";
import { focusTextareaLine } from "@/components/code-editor/code-surface";
import { IssueIcon } from "@/components/code-editor/issue-list";
import { ErrorLine } from "@/components/error-line";
import { PageBody, PageHeader } from "@/components/page-header";
import { SaveBar } from "@/components/save-bar";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { visibleControls } from "@/components/untrusted-text";
import { isTerminated } from "@/features/agents/is-terminated";
import { unsandboxed } from "@/features/agents/sandbox-risk";
import { isRunning, useHandle, useRunningReports } from "@/features/agents/use-agent-index";
import { runnersQueryOptions } from "@/features/runners/api";
import { MOVE_COPY, moveConfirms } from "@/features/runners/messages";
import {
  liveSpawnedOf,
  type Move,
  MoveConfirm,
  type MoveTarget,
  UNRESOLVED_MOVE,
} from "@/features/runners/move-confirm";
import { agentDetailQueryOptions, agentsQueryOptions } from "@/features/session/api";
import { SessionConfigState } from "@/features/sessions/session-config-state";
import { harnessesQueryOptions } from "@/features/settings/api";
import { type Session, sessionQueryOptions } from "@/lib/session";
import { agentConfigQueryOptions, cacheConfigured, configureAgent } from "./api";
import type { ChiefLock } from "./chief-lock";
import { AgentConfigForm } from "./config-form";
import { HeaderMenu, SaveAsProfileButton, ViewLinks } from "./config-header-actions";
import { ConfigStatusLine, type RenameStatus, SpawnedNote, TerminatedNote } from "./config-states";
import { setConfigDirty } from "./dirty-store";
import { dockerSaveRecreates, runnerIn } from "./docker-section-state";
import type { IdentityDraft } from "./identity";
import {
  CONFIG_COPY,
  CONFIG_PAGE_COPY,
  CONFIG_PAGE_MSG,
  IDENTITY_COPY,
  projectsNote,
} from "./messages";
import { outcomeLine } from "./outcome";
import {
  clearTransient,
  joinNotices,
  NO_PAGE_OUTCOME,
  toBarOutcome,
  usePageOutcome,
  useReorderLine,
} from "./page-outcome";
import { issueLine, RawFileTab } from "./raw-file-tab";
import {
  runnerNamed,
  runnerNeedsAck,
  SandboxRiskContext,
  useSandboxRiskState,
} from "./sandbox-risk-state";
import type { RawTarget } from "./scope";
import { SectionArrivalContext } from "./section";
import { SectionNav, useSectionJump } from "./section-nav";
import { type SectionId, sectionMarks } from "./sections";
import { type AgentConfigDraft, identityFields, useAgentConfigDraft } from "./use-config-draft";

type Tab = "config" | AgentConfigFile;
/** The files a Chief of Staff has built in (CoS spec §3.4): their raw tabs are read-only. agent.yaml keeps its unlocked keys. */
const CHIEF_BUILT_IN_FILES: ReadonlySet<AgentConfigFile> = new Set([
  "settings.json",
  "codex.toml",
  "antigravity.json",
  "mcp.json",
  "persona.md",
]);
const toChiefRef = (s: Session | null) => s?.user.chiefOfStaff?.ref;
const isFile = (v: unknown): v is AgentConfigFile =>
  (AGENT_CONFIG_FILES as readonly unknown[]).includes(v);
/** The file a field's doc path (`yaml.model`, `settings.permissions…`, `mcp.mcpServers…`) is written in. */
const FILE_OF_PART: Record<string, AgentConfigFile> = {
  yaml: "agent.yaml",
  settings: "settings.json",
  mcp: "mcp.json",
  codex: "codex.toml",
  antigravity: "antigravity.json",
};

/** Where a "Show in file" lands: the issue's file, else the field path's; its line, else where its path is. */
function rawTarget(at: RawTarget, files: Record<AgentConfigFile, string>) {
  const [part, ...rest] = at.path?.split(".") ?? [];
  const fromPath = part ? FILE_OF_PART[part] : undefined;
  const file = isFile(at.file) ? at.file : (fromPath ?? "agent.yaml");
  // A field's path is a doc path (its part first); an issue's is already in its file.
  const path = isFile(at.file) ? at.path : rest.join(".");
  return { file, line: issueLine(file, files[file], { line: at.line, path: path || undefined }) };
}

/**
 * The agent Configure page (spec §13.3): the header, the status line, then the Configuration tab and one raw tab per
 * config file over one draft of the files, and the page footer. A spawned or archived agent's is read-only, its values
 * as text and no footer; a terminated agent's has no configuration, only its line and a link to the session.
 */
export function AgentConfigPage({
  agentRef,
  section,
}: {
  agentRef: string;
  /** The `?section=` the page opens at (validated by the route). */
  section?: SectionId | undefined;
}) {
  const detail = useQuery(agentDetailQueryOptions(agentRef));
  const agent = detail.data?.agent;
  // A terminated agent's configuration is gone: its read would only 404.
  const terminated = agent ? isTerminated(agent) : false;
  // A session uses its parent's settings: it has none to read or edit.
  const sessionParent = agent?.kind === "session" ? agent.session?.parentRef : undefined;
  const config = useQuery({
    ...agentConfigQueryOptions(agentRef),
    enabled: !terminated && sessionParent === undefined,
  });
  let body: ReactNode;
  // Its configuration went with it: the config read isn't waited for (it fails), and nothing is shown to edit.
  if (agent && terminated) body = <TerminatedNote agentRef={agentRef} handle={agent.handle} />;
  else if (sessionParent) body = <SessionConfigState parentRef={sessionParent} />;
  else if (!agent || !config.data)
    body =
      detail.isError || config.isError ? (
        <ErrorLine
          text={CONFIG_PAGE_MSG.couldntLoad}
          onRetry={() => {
            void detail.refetch();
            void config.refetch();
          }}
        />
      ) : (
        <Skeleton className="h-40" />
      );
  else body = <AgentConfigEditor key={agentRef} agent={agent} section={section} />;
  return (
    <>
      <ConfigHeader agentRef={agentRef} agent={agent} />
      <PageBody>
        <div className="grid max-w-[58rem] min-w-0 grid-cols-[minmax(0,1fr)] gap-3">{body}</div>
      </PageBody>
    </>
  );
}

/**
 * The page's header: the agent's avatar, "Configuration", the agent's name and "@ana", Save as profile (an outline
 * button; never a Chief of Staff's) and the way back (DA6): ghost links to its Chat and its Session. Below a 40rem header all three are items
 * of one ⋯, the row's last item (D1).
 */
const ConfigHeader = memo(function ConfigHeader({
  agentRef,
  agent,
}: {
  agentRef: string;
  agent: AgentSummary | undefined;
}) {
  const handle = useHandle(agentRef);
  // A terminated agent's configuration is gone: nothing to save. A profile from a Chief of Staff would carry none of
  // what makes it one (its role and locks are Brownie's, not its files).
  const canSave =
    agent !== undefined && !isTerminated(agent) && !agent.chiefOfStaff && agent.kind !== "session";
  return (
    <PageHeader
      wrap
      title={CONFIG_PAGE_COPY.title}
      documentTitle={`${CONFIG_PAGE_COPY.title} · @${agent?.handle ?? handle}`}
      leading={
        agent ? (
          <AgentAvatar
            agentRef={agentRef}
            avatarVersion={agent.avatarVersion}
            color={agent.color}
            size={24}
          />
        ) : undefined
      }
      meta={
        agent ? (
          <span
            data-slot="config-meta"
            className="min-w-0 text-[0.8125rem] text-muted-foreground [overflow-wrap:anywhere]"
          >
            {agent.displayName} <span className="font-mono">@{agent.handle}</span>
          </span>
        ) : undefined
      }
      actions={
        <>
          {canSave && <SaveAsProfileButton agentRef={agentRef} />}
          <ViewLinks agentRef={agentRef} />
          <HeaderMenu name={agent?.displayName ?? `@${agent?.handle ?? handle}`}>
            <HeaderMenu.ViewItems agentRef={agentRef} />
            {canSave && <HeaderMenu.SaveAsProfileItem agentRef={agentRef} />}
          </HeaderMenu>
        </>
      }
    />
  );
});

function AgentConfigEditor({
  agent,
  section,
}: {
  agent: AgentSummary;
  section: SectionId | undefined;
}) {
  const agentRef = agent.ref;
  const qc = useQueryClient();
  const draft = useAgentConfigDraft(agentRef);
  // A switch to a runner that isn't sandboxed, on a harness with a local risk, needs the human's acknowledgement with
  // the save (spec §17.1a).
  const risk = useSandboxRiskState();
  const harnesses = useQuery(harnessesQueryOptions);
  const runners = useQuery(runnersQueryOptions);
  // A runner name as the server has it: the list's, else the agent's own from its summary.
  const runnerOf = (name: string | undefined, list = runners.data?.runners) =>
    runnerNamed(list, name, agent.runner);
  /** The runner a draft moves the agent to, if it changes the saved one; a yaml naming none takes the team default. */
  // Fails closed: a changed runner line whose runners can't be read (the list didn't load) still moves the agent, so
  // it is named with what is known (the agent's own runner, the name the draft gives), or is `UNRESOLVED_MOVE`.
  const movesTo = (
    saved: string | undefined,
    draft: string,
    list = runners.data,
  ): { from: RunnerView; to: MoveTarget } | typeof UNRESOLVED_MOVE | undefined => {
    if (saved === undefined) return undefined;
    const savedName = runnerIn(saved);
    const draftName = runnerIn(draft);
    if (savedName === draftName) return undefined;
    const from =
      runnerNamed(list?.runners, savedName, agent.runner, list?.defaultRunner) ??
      agent.runner ??
      undefined;
    const to =
      runnerNamed(list?.runners, draftName, agent.runner, list?.defaultRunner) ??
      (draftName === undefined ? undefined : { name: draftName, label: draftName });
    if (!from || !to) return UNRESOLVED_MOVE;
    return from.name !== to.name ? { from, to } : undefined;
  };
  /** The move a draft names, when it can be named (the save bar and the line under Saved.). */
  const knownMove = (saved: string | undefined, draft: string) => {
    const m = movesTo(saved, draft);
    return m === UNRESOLVED_MOVE ? undefined : m;
  };
  // Whether a runner name is sandboxed; undefined while unknown.
  const sandboxedOf = (name: string | undefined) => runnerOf(name)?.capabilities.sandboxed;
  const runningReports = useRunningReports(agentRef);
  // After a save that renamed the agent: "@dev is now @builder · Undo", until the next edit or until you leave.
  const [rename, setRename] = useState<RenameStatus | null>(null);
  // After a successful Undo: "Handle is @dev again.", until the next edit or until you leave.
  const [restored, setRestored] = useState<string | null>(null);
  // Undo's write is in flight: the identity is read-only until it settles, so no edit is based on the version it
  // replaces (a save from it would only be refused as stale).
  const undoPending = Boolean(rename?.pending);
  const { state, meta } = draft;
  // Read-only (spec §13.3a): a spawned agent's settings are fixed, an archived one is unarchived to change it. The
  // server refuses either's writes (409 `ephemeral_agent`, `agent_archived`); here every value is text (DA7) and
  // there's no footer.
  const spawned = agent.kind === "ephemeral";
  const archived = Boolean(agent.archivedAt);
  const readOnly = spawned || archived;
  // A Chief of Staff's page: only its owner opens it (vis §1), and the owner may move it to a sandboxed runner.
  const ownChief = useQuery({ ...sessionQueryOptions, select: toChiefRef }).data;
  const owner = ownChief === agentRef;
  const chief = useMemo(
    (): ChiefLock | null => (agent.chiefOfStaff ? { owner } : null),
    [agent.chiefOfStaff, owner],
  );
  // Its saved runner, as the runner line reads it: the page's note offers the move while it isn't sandboxed.
  const savedRunnerName = runnerIn(state.saved?.["agent.yaml"]);
  const savedUnsandboxed = unsandboxed(runnerOf(savedRunnerName));
  const [tab, setTab] = useState<Tab>("config");
  // The move confirm Save opens (design E1): kept while it closes, so its text holds on the way out.
  const [moving, setMoving] = useState<{
    open: boolean;
    move: Move | null;
    /** The save its Move button runs. */
    run(): Promise<void>;
  }>({ open: false, move: null, run: async () => {} });
  // Set by a successful Undo: its button goes away with the rename line, so focus moves to the handle line's Change.
  const focusChange = useRef(false);
  const pageRoot = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!focusChange.current) return;
    const change = pageRoot.current?.querySelector<HTMLElement>("[data-slot=handle-change]");
    // The line may still show the input for a render (its new original arrives with the cache); a hidden form tab
    // has nothing to focus, and the request lapses rather than taking focus later.
    if (!change && tab === "config") return;
    focusChange.current = false;
    change?.focus();
  });
  // Bumped by Discard and Reload: the form remounts, so an open MCP dialog and its kept drafts go with the dropped
  // edits instead of coming back on Apply.
  const [formEpoch, setFormEpoch] = useState(0);
  const { outcome, outcomeKey, setOutcome } = usePageOutcome();
  const [footerHeight, setFooterHeight] = useState(0);
  // The editor states (doc, selection, undo) of each file, kept across tab switches.
  const states = useState(() => new Map<string, EditorState>())[0];
  const editor = useRef<CodeEditorHandle | null>(null);
  const textarea = useRef<HTMLTextAreaElement | null>(null);
  // A jump into a file waits here until its editor (or the fallback textarea) attaches.
  const pendingLine = useRef<number | undefined>(undefined);
  const tabsId = useId();
  const saveId = useId();
  const labelId = (f: AgentConfigFile) => `${tabsId}-${f}`;
  // The raw tabs: the neutral files and the agent's own harness-owned file (Codex: codex.toml, not settings.json). A
  // Chief of Staff's role is not a file (CoS spec §3.4): its empty, unused persona.md gets no tab.
  const shownFiles = useMemo(
    () =>
      agentConfigFilesFor(agent.harness).filter((f) => !(agent.chiefOfStaff && f === "persona.md")),
    [agent.harness, agent.chiefOfStaff],
  );

  // One draft: the files, the identity (spec §13.3a) and the projects.
  const inProfile = state.dirty.size > 0 || draft.identity.changed.length > 0;
  const dirty = inProfile || draft.projects.changed;
  const running = isRunning(agent);
  // Save as profile (a sheet over this page) says so when the page holds more than the saved files. A
  // profile has no projects, so they don't count.
  useEffect(() => {
    setConfigDirty(agentRef, inProfile);
    return () => setConfigDirty(agentRef, false);
  }, [agentRef, inProfile]);
  // The saved files the marks compare against: what the config query holds.
  const saved = useQuery(agentConfigQueryOptions(agentRef)).data;
  const savedFiles = saved?.files;
  const marks = useMemo(
    () =>
      sectionMarks({
        files: state.files,
        saved: Object.fromEntries(
          AGENT_CONFIG_FILES.map((f) => [f, savedFiles?.[f].content ?? state.files[f]]),
        ) as Record<AgentConfigFile, string>,
        issues: state.issues,
        identityChanged: draft.identity.changed,
        projectsChanged: draft.projects.changed,
      }),
    [state.files, state.issues, savedFiles, draft.identity.changed, draft.projects.changed],
  );
  const jump = useSectionJump(section);
  const errorFiles = useMemo(
    () => new Set(state.issues.filter((i) => i.severity === "error").map((i) => i.file)),
    [state.issues],
  );
  // Per file and stable across keystrokes, so a raw tab's diagnostics memo holds while another file is typed in.
  const fileIssues = useMemo(() => {
    const by = Object.fromEntries(AGENT_CONFIG_FILES.map((f) => [f, [] as ProfileIssue[]]));
    for (const i of state.issues) by[i.file]?.push(i);
    return by as Record<AgentConfigFile, ProfileIssue[]>;
  }, [state.issues]);

  useBlocker({
    shouldBlockFn: () => dirty && !window.confirm(CONFIG_PAGE_COPY.leaveConfirm),
    enableBeforeUnload: () => dirty,
  });

  // Every edit (a field, a raw tab, an identity field) ends a "Saved." or "Discarded.", and the rename line.
  const { actions } = draft;
  const draftIdentity = draft.identity;
  const identity = useMemo(
    (): IdentityDraft => ({
      ...draftIdentity,
      spawned,
      busy: undoPending,
      set: (k, v) => {
        if (undoPending) return;
        setOutcome(clearTransient);
        setRename(null);
        setRestored(null);
        draftIdentity.set(k, v);
      },
    }),
    [draftIdentity, setOutcome, undoPending, spawned],
  );
  // The runner it is on, the saved one and the draft's: other agents there may read its projects before and after a move.
  const onHost = [savedRunnerName, runnerIn(state.files["agent.yaml"])]
    .map((name) =>
      runnerNamed(runners.data?.runners, name, agent.runner, runners.data?.defaultRunner),
    )
    .concat(agent.runner ?? undefined)
    .some(unsandboxed);
  const projects = {
    ...draft.projects,
    host: onHost,
    set: (next: string[]) => {
      setOutcome(clearTransient);
      setRename(null);
      setRestored(null);
      draft.projects.set(next);
    },
  };
  const formActions = useMemo(
    (): AgentConfigDraft["actions"] => ({
      ...actions,
      setFile: (f, next) => {
        setOutcome(clearTransient);
        setRename(null);
        setRestored(null);
        actions.setFile(f, next);
      },
      setYaml: (update) => {
        setOutcome(clearTransient);
        setRename(null);
        setRestored(null);
        actions.setYaml(update);
      },
    }),
    [actions, setOutcome],
  );

  const focusLine = useCallback((line: number) => {
    if (editor.current) return editor.current.focusLine(line);
    if (textarea.current) return focusTextareaLine(textarea.current, line);
    pendingLine.current = line;
  }, []);
  const attachEditor = useCallback((h: CodeEditorHandle | null) => {
    editor.current = h;
    const line = pendingLine.current;
    if (h && line !== undefined) {
      pendingLine.current = undefined;
      h.focusLine(line);
    }
  }, []);
  const attachTextarea = useCallback((el: HTMLTextAreaElement | null) => {
    textarea.current = el;
    const line = pendingLine.current;
    if (el && line !== undefined) {
      pendingLine.current = undefined;
      focusTextareaLine(el, line);
    }
  }, []);

  const { files } = state;
  // Read at click time, so onShowRaw (and the hidden form it feeds) stays the same across keystrokes.
  const filesRef = useRef(files);
  filesRef.current = files;
  const onShowRaw = useCallback((at: RawTarget) => {
    const t = rawTarget(at, filesRef.current);
    pendingLine.current = t.line;
    setTab(t.file);
  }, []);

  async function onSave() {
    if (readOnly || meta.saving || !dirty) return;
    setOutcome(NO_PAGE_OUTCOME);
    const before = draft.identity.saved.handle;
    const moveTo = knownMove(state.saved?.["agent.yaml"], files["agent.yaml"])?.to;
    // What the save is doing once it stands, from the draft as it was sent.
    const doing = ({ agent: { handle, pendingMove }, saved, projects }: ConfigureAgentResponse) => {
      // An empty list: the agent had them all already, and gets no note.
      const projectsChanged = saved.projects && projects?.length !== 0;
      return moveTo
        ? joinNotices(
            // A move waiting on other live sessions says so (CPO clarification 29).
            pendingMove
              ? MOVE_COPY.waitsForSessions(pendingMove.to)
              : MOVE_COPY.movingWhenIdle(handle, moveTo.label),
            projectsChanged ? projectsNote(handle) : undefined,
          )
        : outcomeLine({
            handle,
            running,
            changedIdentity: draft.identity.changed,
            filesChanged: state.dirty.size > 0,
            runningReports,
            dockerChanged: dockerSaveRecreates(
              state.saved?.["agent.yaml"],
              files["agent.yaml"],
              sandboxedOf,
            ),
            projectsChanged,
            tense: "after",
          });
    };
    setRestored(null);
    // The harness's `localRisk` is the server's: a save is not judged until the list is in (an unloaded list reads as no
    // risk). A list that can't be had leaves the judgement to the server, which refuses an unacknowledged switch.
    const list =
      harnesses.data ?? (await qc.fetchQuery(harnessesQueryOptions).catch(() => undefined));
    const localRisk = list?.find((h) => h.id === agent.harness)?.localRisk;
    // The runners the same way: an unloaded list leaves only the agent's own runner known.
    const runnerList =
      runners.data?.runners ??
      (await qc.fetchQuery(runnersQueryOptions).catch(() => undefined))?.runners;
    // Judged on the draft against what is saved, so an agent already on such a runner, or an unrelated save, never asks.
    const needsAck = runnerNeedsAck(
      localRisk,
      runnerOf(runnerIn(state.saved?.["agent.yaml"]), runnerList),
      runnerOf(runnerIn(files["agent.yaml"]), runnerList),
    );
    if (needsAck && !risk.checked) {
      risk.refuse();
      setOutcome({ kind: "error", text: CONFIG_PAGE_MSG.hasErrors });
      return;
    }
    const ack = needsAck && localRisk ? { acknowledgedRisk: localRisk } : undefined;
    // A runner change is a move (runners spec §6.6): it asks first when it deletes a home or a browser profile, after
    // the acknowledgement above (design E1).
    const move = movesTo(
      state.saved?.["agent.yaml"],
      files["agent.yaml"],
      runners.data ?? (await qc.fetchQuery(runnersQueryOptions).catch(() => undefined)),
    );
    // A move that can't be named isn't sent unasked: it could delete a home (fail closed).
    if (move === UNRESOLVED_MOVE) {
      setOutcome({ kind: "error", text: CONFIG_PAGE_MSG.couldntSave });
      return;
    }
    const browserOn = agent.browser != null;
    if (move && moveConfirms(move.from, browserOn)) {
      const list = await qc.ensureQueryData(agentsQueryOptions).catch(() => []);
      setMoving({
        open: true,
        move: {
          handle: draft.identity.saved.handle,
          ...move,
          browserOn,
          spawned: liveSpawnedOf(list, agentRef),
        },
        run: () => commit(ack, doing, before),
      });
      return;
    }
    await commit(ack, doing, before);
  }

  /** The save itself, once nothing more is asked; `ack` is the acknowledgement the draft needs. */
  async function commit(
    ack: { acknowledgedRisk: string } | undefined,
    doing: (r: ConfigureAgentResponse) => string | undefined,
    before: string,
  ) {
    try {
      const r = await actions.save(ack);
      // With the rest not saved, a move is still an edit, and so is its acknowledgement.
      if (r && r.failed !== "rest") risk.reset();
      // A rename says so in the status region (no toast: the page is still here), with its Undo.
      if (r?.saved.identity && r.agent.handle !== before)
        setRename({ from: before, to: r.agent.handle, pending: false });
      // Null: refused (the issues land on their fields and tabs) or stale (the stale line shows, from `meta`). A
      // partial save says so in the server's words; what it didn't save stays dirty.
      setOutcome(
        !r
          ? { kind: "error", text: CONFIG_PAGE_MSG.hasErrors }
          : r.failed
            ? { kind: "error", text: r.message ?? CONFIG_PAGE_MSG.couldntSave }
            : {
                kind: "saved",
                text: CONFIG_PAGE_MSG.saved,
                consequence: doing(r),
              },
      );
    } catch (e) {
      setOutcome({ kind: "error", text: refusalText(e) });
    }
  }

  /**
   * The rename line's Undo (spec §13.3a): only the handle goes back, as its own write at the identity's version now
   * (the save's response put it in the cache). Its restart request coalesces with the save's on the server. A failure
   * ("Handle taken." if the old handle went in the meantime) shows on the line, which stays for another try.
   */
  async function onUndo() {
    if (!rename || rename.pending) return;
    const version = qc.getQueryData(agentConfigQueryOptions(agentRef).queryKey)?.identity.version;
    if (!version) return;
    setRename({ ...rename, pending: true, error: undefined });
    try {
      const r = await configureAgent(agentRef, { identity: { handle: rename.from, version } });
      cacheConfigured(qc, agentRef, r);
      setRename(null);
      setRestored(r.agent.handle);
      focusChange.current = true;
    } catch (e) {
      // An edit since cleared the line: it stays cleared.
      setRename((cur) => cur && { ...cur, pending: false, error: undoError(e) });
    }
  }

  function onDiscard() {
    setFormEpoch((n) => n + 1);
    risk.reset();
    if (!dirty) return;
    actions.discard();
    setOutcome({ kind: "discarded", text: CONFIG_PAGE_MSG.discarded });
  }

  /** The stale line's Reload: the files as they are now, my edits dropped (nothing is merged, spec §8.3). */
  async function onReload() {
    try {
      await actions.reload();
      risk.reset();
      setFormEpoch((n) => n + 1);
      setOutcome(NO_PAGE_OUTCOME);
      // The Reload button went with the stale line: focus moves to Save, the next step.
      document.getElementById(saveId)?.focus();
    } catch {
      setOutcome({ kind: "error", text: CONFIG_PAGE_MSG.couldntReload });
    }
  }

  const reorder = useReorderLine(files["agent.yaml"], state.capabilities);
  const barOutcome = toBarOutcome(outcome, {
    stale: meta.stale,
    onReload: () => void onReload(),
  });
  // What saving will do, before Save (spec §13.0), and what the draft's kit order changes (§13.3).
  // Named by the saved handle (DA2): a rename takes effect at the save.
  // A runner change says where the agent moves instead of the restart (design E1).
  const moveTarget = dirty
    ? knownMove(state.saved?.["agent.yaml"], files["agent.yaml"])?.to
    : undefined;
  const consequence = dirty
    ? joinNotices(
        moveTarget
          ? joinNotices(
              MOVE_COPY.whenIdle(draft.identity.saved.handle, moveTarget.label),
              draft.projects.changed ? projectsNote(draft.identity.saved.handle) : undefined,
            )
          : outcomeLine({
              handle: draft.identity.saved.handle,
              running,
              changedIdentity: draft.identity.changed,
              filesChanged: state.dirty.size > 0,
              runningReports,
              dockerChanged: dockerSaveRecreates(
                state.saved?.["agent.yaml"],
                files["agent.yaml"],
                sandboxedOf,
              ),
              projectsChanged: draft.projects.changed,
            }),
        reorder,
      )
    : undefined;

  return (
    <div
      ref={pageRoot}
      // The save bar hands focus back here when it leaves holding it.
      tabIndex={-1}
      className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-6 outline-none" // ui-contract:allow programmatic focus target, not interactive
    >
      <ConfigStatusLine
        agent={agent}
        status={state.status}
        changes={state.changes}
        rename={rename}
        restored={restored}
        onUndo={() => void onUndo()}
        archived={archived}
        reserve={!readOnly}
      />
      {spawned ? (
        <SpawnedNote spawner={agent.reportsTo} profile={saved?.spawnedFrom ?? null} />
      ) : null}
      <Tabs
        value={tab}
        onValueChange={(v) => setTab(v as Tab)}
        activationMode="manual"
        // A container: the strip turns into the Select by its own width, so 200% text gets it too.
        className="@container min-w-0 gap-4"
      >
        <TabSelect
          tab={tab}
          onTab={setTab}
          files={shownFiles}
          dirty={state.dirty}
          errorFiles={errorFiles}
        />
        <TabsList className="h-9! w-full justify-start gap-1 overflow-x-auto rounded-none border-b p-0 @max-[40rem]:hidden">
          <TabsTrigger value="config" className={TAB}>
            {CONFIG_PAGE_COPY.tabForm}
          </TabsTrigger>
          {/* The form's label is Geist; the file tabs are filenames, mono. A 1px rule sets them apart. */}
          <span aria-hidden="true" className="mx-1 h-4 w-px shrink-0 self-center bg-border" />
          {shownFiles.map((f) => (
            <TabsTrigger key={f} value={f} className={`${TAB} font-mono`}>
              {errorFiles.has(f) ? (
                <>
                  <IssueIcon severity="error" />
                  <span className="sr-only">(has errors)</span>
                </>
              ) : null}
              <span id={labelId(f)}>{f}</span>
              {state.dirty.has(f) ? (
                <>
                  <span aria-hidden="true" className="size-1.5 rounded-full bg-foreground" />
                  <span className="sr-only">(unsaved)</span>
                </>
              ) : null}
            </TabsTrigger>
          ))}
        </TabsList>
        {/* Always mounted, hidden while a file tab shows, so the form's own state (an open MCP editor, Show all)
            survives a visit to a file. Radix lets `hidden` override its own under forceMount. */}
        <TabsContent value="config" forceMount hidden={tab !== "config"} className="min-w-0">
          {/* A Chief of Staff's one note (CoS spec §8), under the tabs: its locked sections carry none of their own. */}
          {chief ? (
            <p className="mb-4 text-[0.8125rem] leading-[1.125rem] text-muted-foreground">
              {CONFIG_COPY.chiefBuiltIn(savedUnsandboxed)}
            </p>
          ) : null}
          <div className="grid min-w-0 gap-4 @min-[40rem]:grid-cols-[11.25rem_minmax(0,1fr)] @min-[40rem]:gap-10">
            <SectionNav marks={marks} selected={jump.selected} onJump={jump.jump} />
            {/* No max width of its own: the form ends where the tab strip does, at the page column's edge. */}
            <div data-slot="config-form-column" className="min-w-0">
              <SectionArrivalContext value={jump.arrival}>
                <SandboxRiskContext value={risk}>
                  <AgentConfigForm
                    key={formEpoch}
                    state={state}
                    actions={formActions}
                    identity={identity}
                    projects={archived ? undefined : projects}
                    avatarVersion={agent.avatarVersion}
                    harness={agent.harness}
                    chief={chief}
                    meta={meta}
                    readOnly={readOnly}
                    onShowRaw={onShowRaw}
                  />
                </SandboxRiskContext>
              </SectionArrivalContext>
            </div>
          </div>
        </TabsContent>
        {shownFiles.map((f) => (
          <TabsContent key={f} value={f} className="min-w-0 max-w-[44rem]">
            <RawFileTab
              agentRef={agentRef}
              file={f}
              note={f === "agent.yaml" ? IDENTITY_COPY.rawNote : undefined}
              labelledBy={labelId(f)}
              text={files[f]}
              onTextChange={(text) => formActions.setFile(f, () => text)}
              issues={fileIssues[f]}
              onJump={focusLine}
              states={states}
              editorRef={attachEditor}
              textareaRef={attachTextarea}
              readOnly={readOnly || (chief !== null && CHIEF_BUILT_IN_FILES.has(f))}
              onSave={() => void onSave()}
              scrollMarginBottom={footerHeight}
            />
          </TabsContent>
        ))}
      </Tabs>
      {readOnly ? null : (
        <SaveBar
          dirty={dirty}
          saving={meta.saving}
          consequence={consequence}
          outcome={barOutcome}
          outcomeKey={outcomeKey}
          canSave={dirty}
          onSave={() => void onSave()}
          onDiscard={onDiscard}
          returnFocus={pageRoot}
          width="max-w-[58rem]"
          onHeight={setFooterHeight}
          saveId={saveId}
        />
      )}
      <MoveConfirm
        move={moving.move}
        open={moving.open}
        onOpenChange={(open) => setMoving((m) => ({ ...m, open }))}
        onConfirm={moving.run}
      />
    </div>
  );
}

/** The refusals whose message already says that nothing was saved, and those it goes in front of. */
const WHOLE_REFUSALS = new Set(["project_blocked", "project_drive_failed"]);
const REFUSALS = new Set(["project_not_found", "project_agent_kind", "agent_archived"]);
/** Why a save failed, in the server's words when they are for people. */
function refusalText(e: unknown): string {
  if (!(e instanceof ApiError)) return CONFIG_PAGE_MSG.couldntSave;
  if (WHOLE_REFUSALS.has(e.code)) return visibleControls(e.message);
  return REFUSALS.has(e.code)
    ? `Couldn't save. ${visibleControls(e.message)}`
    : CONFIG_PAGE_MSG.couldntSave;
}

/** Undo's failure, for the rename line: a field message ("Handle taken."), the stale copy, else Couldn't save. */
function undoError(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.code === "config_stale") return CONFIG_PAGE_COPY.stale;
    const fields = identityFields(e.body);
    const m = fields?.handle ?? (fields && Object.values(fields)[0]);
    if (m) return m;
  }
  return CONFIG_PAGE_MSG.couldntSave;
}

const TAB =
  "h-full flex-none rounded-none px-2 text-[0.8125rem] font-normal text-muted-foreground data-[state=active]:text-foreground group-data-horizontal/tabs:after:bottom-0";

/** Below 40rem the tab strip is this Select: every tab, with its unsaved and error marks in the item's text. */
function TabSelect({
  tab,
  onTab,
  files,
  dirty,
  errorFiles,
}: {
  tab: Tab;
  onTab(t: Tab): void;
  files: readonly AgentConfigFile[];
  dirty: ReadonlySet<AgentConfigFile>;
  errorFiles: ReadonlySet<string>;
}) {
  const label = (f: AgentConfigFile) => {
    const marks = [
      errorFiles.has(f) && CONFIG_PAGE_COPY.hasErrors,
      dirty.has(f) && CONFIG_PAGE_COPY.unsaved,
    ]
      .filter(Boolean)
      .join(", ");
    return marks ? `${f} (${marks})` : f;
  };
  return (
    <div className="@min-[40rem]:hidden">
      <Select value={tab} onValueChange={(v) => onTab(v as Tab)}>
        <SelectTrigger aria-label={CONFIG_PAGE_COPY.tabPicker} className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="config">{CONFIG_PAGE_COPY.tabForm}</SelectItem>
          {files.map((f) => (
            <SelectItem key={f} value={f} className="font-mono">
              {label(f)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
