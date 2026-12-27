import { type AgentDetail, type AgentSummary, treeOrder } from "@brownie/shared";
import {
  keepPreviousData,
  type QueryClient,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useNavigate, useRouter, useRouterState } from "@tanstack/react-router";
import { Command } from "cmdk";
import { SearchIcon } from "lucide-react";
import { Dialog } from "radix-ui";
import { type RefObject, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AgentChip } from "@/components/agent-chip";
import { isMac } from "@/components/ui/kbd";
import { visibleControls } from "@/components/untrusted-text";
import {
  CHIEF_LABEL,
  goToChief,
  MEET_CHIEF,
  useChiefOfStaff,
} from "@/features/chief-of-staff/chief";
import { isLibraryList } from "@/features/library/last-tab";
import {
  agentDetailQueryOptions,
  agentsListQueryOptions,
  endedMoreQueryKey,
} from "@/features/session/api";
import { openAgentDetails, requestComposerFocus } from "@/features/session/session-commands";
import { openSheet, type SheetSpec } from "@/features/sheets/sheet-store";
import { openShortcutsSheet } from "@/features/shortcuts/sheet-store";
import { skillGroupLabel } from "@/features/skills/format";
import { skillHref } from "@/features/skills/skill-link";
import { newTask } from "@/features/tasks/actions";
import { lookupTasks, tasksSearchOptions } from "@/features/tasks/api";
import { StatusLabel } from "@/features/tasks/status-label";
import { libraryQueryOptions } from "@/lib/library";
import { safeDecode } from "@/lib/safe-decode";
import { setPreference } from "@/lib/theme";
import { isTerminated } from "../agents/is-terminated";
import {
  ACTIONS,
  type ActionItem,
  GO_TO,
  isTaskKey,
  type RankedAgent,
  rankAgents,
  rankSkills,
} from "./rank";
import { readRecentAgents } from "./recent";

// --- Open state: a module-level store, so the sidebar's Search row and ⌘K open the one palette. ---
let isOpen = false;
/** Focused when it opened: a plain close (Esc, a click outside) returns focus there. Radix's modal
 *  Dialog only returns focus to its own Trigger, and the palette has none. */
let opener: HTMLElement | null = null;
/** Replaces the opener as the return target when the opener won't be there (the phone's nav drawer
 *  closes as the palette opens). */
let returnTarget: (() => HTMLElement | null) | null = null;
const listeners = new Set<() => void>();
function setPaletteOpen(next: boolean, returnFocus?: () => HTMLElement | null) {
  if (next === isOpen) return;
  isOpen = next;
  if (next) {
    opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    returnTarget = returnFocus ?? null;
  }
  for (const l of listeners) l();
}
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};
const getOpen = () => isOpen;

/** `returnFocus` names where a plain close returns focus, instead of the element focused at opening. */
export function openPalette(returnFocus?: () => HTMLElement | null) {
  setPaletteOpen(true, returnFocus);
}

/** Warms the ended agents list (hover or focus on the Search row, the ⌘K keydown). Respects the
 *  cache's staleTime, so repeated hovers fetch nothing. */
export function prefetchPaletteData(qc: QueryClient) {
  void qc.prefetchQuery(agentsListQueryOptions("only"));
  void qc.prefetchQuery(libraryQueryOptions);
}

/** ⌘K on Apple platforms, Ctrl+K elsewhere (Ctrl+K is a text-field chord on macOS). */
function isPaletteKey(e: KeyboardEvent) {
  const mod = isMac() ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  return mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k";
}

const NOTHING = () => {};
const SEARCH_DEBOUNCE_MS = 150;
const MIN_SEARCH = 2;
const SKILL_ROWS = 5;
const AGENT_PAGE = /^\/agents\/(?!new\/)([^/]+)\/(chat|session|config|usage|files)(?:\/.*)?$/;
type PageView = "chat" | "session" | "config" | "usage" | "files";

/** The agent and the view of an agent page's path (the Chat, Session, Configure, Usage or Files page), else undefined. */
export function agentPageOf(pathname: string): { agentRef: string; view: PageView } | undefined {
  const m = AGENT_PAGE.exec(pathname);
  return m ? { agentRef: safeDecode(m[1] as string), view: m[2] as PageView } : undefined;
}

/** An action with no `on` is offered everywhere; `agent` on the Chat or the Session; `chat` or `session` on that one;
 *  `agent-page` on those two and the Configure page; `not-files` on every agent page but the Files page. */
const offeredOn = (a: ActionItem, view: PageView | undefined) =>
  a.on === undefined ||
  (a.on === "agent-page"
    ? view === "chat" || view === "session" || view === "config"
    : a.on === "not-files"
      ? view !== undefined && view !== "files"
      : a.on === "agent"
        ? view === "chat" || view === "session"
        : a.on === view);

const isLive = (a: AgentSummary) => !a.archivedAt && !a.terminatedAt;
/** ⌘K lists no sessions, live or ended (design §7): the sidebar and the Sessions page are where they are. */
const notSession = (a: AgentSummary) => a.kind !== "session";

/** The sidebar tree's order (depth-first under each manager) for each live list, computed once. */
const treeOrders = new WeakMap<AgentSummary[], string[]>();
function treeOrderOf(live: AgentSummary[]): string[] {
  let order = treeOrders.get(live);
  if (!order) {
    order = treeOrder(live.map((a) => ({ ...a, startedAt: a.session?.startedAt }))).map(
      (r) => r.ref,
    );
    treeOrders.set(live, order);
  }
  return order;
}

/** At most this many agent rows render; exact, prefix and recent matches are never cut. */
const AGENT_ROWS = 50;
type AgentRows = { rows: RankedAgent[]; cut: boolean };

/** Reads the cached lists once (no subscription: a status frame never re-renders or reorders the
 *  palette) and ranks them for `query`. `recent` is read once per opening by the caller. */
function rankFromCache(qc: QueryClient, query: string, recent: string[]): AgentRows {
  const cached = qc.getQueryData<AgentSummary[]>(agentsListQueryOptions("exclude").queryKey) ?? [];
  const live = cached.filter((a) => isLive(a) && notSession(a));
  const ended = (
    qc.getQueryData<AgentSummary[]>(agentsListQueryOptions("only").queryKey) ?? []
  ).filter(notSession);
  const ranked = rankAgents(query, live, ended, recent, treeOrderOf(cached));
  if (ranked.length <= AGENT_ROWS) return { rows: ranked, cut: false };
  let room = AGENT_ROWS - ranked.filter((r) => r.strong).length;
  const rows = ranked.filter((r) => r.strong || room-- > 0);
  return { rows, cut: true };
}

const matches = (label: string, q: string) => q === "" || label.toLowerCase().includes(q);

const groupClass =
  "[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:pt-2 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:text-muted-foreground";
const itemClass =
  "flex min-h-8 pointer-coarse:min-h-9 cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-sm select-none data-[selected=true]:bg-accent data-[disabled=true]:text-muted-foreground";

/**
 * ⌘K: jump to any agent, task or page (spec §10.2). A modal Radix Dialog around a cmdk list that
 * never animates; mounted once in the app shell and loaded eagerly.
 */
export function CommandPalette() {
  const open = useSyncExternalStore(subscribe, getOpen, getOpen);
  const qc = useQueryClient();
  // Work to run once the dialog has closed and its focus return is skipped (⇧Enter's composer).
  const afterClose = useRef<(() => void) | null>(null);

  useEffect(() => {
    // Capture phase on window, before the shortcut layer's editable-target rules: ⌘K works in a field.
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat || e.isComposing || !isPaletteKey(e)) return;
      e.preventDefault();
      if (!isOpen) prefetchPaletteData(qc);
      setPaletteOpen(!isOpen);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      // Leaving the app shell (sign-out) closes it, so the next shell doesn't open with it.
      setPaletteOpen(false);
    };
  }, [qc]);

  return (
    <Dialog.Root open={open} onOpenChange={setPaletteOpen}>
      <Dialog.Portal>
        {/* Never animates, however it opened (DESIGN.md → Motion): no enter/exit classes at all. */}
        <Dialog.Overlay
          data-instant=""
          data-slot="palette-overlay"
          className="fixed inset-0 z-50 bg-black/20 dark:bg-black/40"
        />
        <Dialog.Content
          data-instant=""
          data-slot="palette"
          aria-describedby={undefined}
          onCloseAutoFocus={(e) => {
            const run = afterClose.current;
            const back = returnTarget ? returnTarget() : opener;
            afterClose.current = null;
            opener = null;
            returnTarget = null;
            e.preventDefault();
            if (run) run();
            else if (back?.isConnected) back.focus();
          }}
          className="fixed top-[15vh] left-1/2 z-50 flex w-[min(40rem,calc(100%-2rem))] -translate-x-1/2 flex-col overflow-hidden rounded-lg border border-float-edge bg-popover text-popover-foreground outline-hidden max-md:top-2" // ui-contract:allow the surface takes focus only programmatically; the field inside opens focused
        >
          <Dialog.Title className="sr-only">Search</Dialog.Title>
          <PaletteBody afterClose={afterClose} />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** Mounted per opening (the Content unmounts on close), so each opening starts from an empty query. */
function PaletteBody({ afterClose }: { afterClose: RefObject<(() => void) | null> }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const router = useRouter();
  // The view of the agent page this opened on, as a string so the selector stays equal until it changes.
  const view = useRouterState({ select: (s) => agentPageOf(s.location.pathname)?.view });
  const pageRef = useRouterState({ select: (s) => agentPageOf(s.location.pathname)?.agentRef });
  // The page's agent, from the caches its view filled: "Configure @dev" names it.
  const pageAgent = pageRef
    ? (qc.getQueryData<AgentDetail>(agentDetailQueryOptions(pageRef).queryKey)?.agent ??
      qc
        .getQueryData<AgentSummary[]>(agentsListQueryOptions("exclude").queryKey)
        ?.find((a) => a.ref === pageRef))
    : undefined;
  // A session has no Configure of its own: the action is its parent's (N8), named for it.
  const parentRef = pageAgent?.session?.parentRef;
  // The live list, else the ended one (an archived parent), as SessionTag does.
  const parentAgent = parentRef
    ? (qc
        .getQueryData<AgentSummary[]>(agentsListQueryOptions("exclude").queryKey)
        ?.find((a) => a.ref === parentRef) ??
      qc
        .getQueryData<AgentSummary[]>(agentsListQueryOptions("only").queryKey)
        ?.find((a) => a.ref === parentRef))
    : undefined;
  const configurable =
    pageAgent !== undefined &&
    !isTerminated(pageAgent) &&
    (pageAgent.kind !== "session" || parentAgent !== undefined);
  const canStartSession =
    pageAgent?.sessions === "offered" &&
    pageAgent.archivedAt === null &&
    (pageAgent.kind !== "session" || parentAgent !== undefined);
  // A Chief of Staff's role is built in: it can't be saved as a profile (the server refuses it with 409).
  const savable = configurable && !pageAgent.chiefOfStaff && pageAgent.kind !== "session";
  const labelOf = (a: ActionItem) =>
    pageAgent && a.kind === "configure"
      ? `Configure @${(parentAgent ?? pageAgent).handle}`
      : pageAgent && a.kind === "session"
        ? `New session for @${(parentAgent ?? pageAgent).handle}…`
        : pageAgent && a.kind === "save-as-profile"
          ? `Save @${pageAgent.handle} as profile`
          : a.label;
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  // localStorage is parsed once per opening, not on each keystroke.
  const [recent] = useState(readRecentAgents);
  const [{ rows: agents, cut }, setAgents] = useState(() => rankFromCache(qc, "", recent));
  const latestQuery = useRef("");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // ⇧ on the committing Enter or click: open the session and focus its composer.
  const shift = useRef(false);

  useEffect(() => () => clearTimeout(timer.current), []);
  // The ended list is usually warm (prefetched on ⌘K or the Search row); if it wasn't, rank again once when it lands.
  useEffect(() => {
    let live = true;
    const opts = agentsListQueryOptions("only");
    if (!qc.getQueryData(opts.queryKey)) {
      qc.ensureQueryData(opts).then(
        () => live && setAgents(rankFromCache(qc, latestQuery.current, recent)),
        () => {},
      );
    }
    return () => {
      live = false;
    };
  }, [qc, recent]);

  const onQuery = (value: string) => {
    setQuery(value);
    latestQuery.current = value;
    setAgents(rankFromCache(qc, value, recent));
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setDebounced(value.trim()), SEARCH_DEBOUNCE_MS);
  };

  const q = query.trim();
  const lower = q.toLowerCase();
  const taskKey = isTaskKey(q) ? q.toUpperCase() : null;
  const debouncedKey = isTaskKey(debounced) ? debounced.toUpperCase() : null;
  const keyLookup = useQuery({
    queryKey: ["tasks", "key", debouncedKey] as const,
    queryFn: () =>
      lookupTasks([debouncedKey as string]).then(
        (t) => t.find((x) => x.key === debouncedKey) ?? null,
      ),
    enabled: debouncedKey !== null,
  });
  const keyTitle = taskKey !== null && taskKey === debouncedKey ? keyLookup.data?.title : undefined;

  const tasks = useQuery({
    ...tasksSearchOptions(debounced),
    enabled: debounced.length >= MIN_SEARCH,
    placeholderData: keepPreviousData,
  });
  // Rows from an earlier query (still debouncing, or the new answer not in yet) are muted and inert.
  const staleTasks = tasks.isPlaceholderData || debounced !== q;
  const taskRows = q.length >= MIN_SEARCH ? (tasks.data ?? []) : [];

  // Skills: only for a typed query, and only once the Library has loaded (the group is simply absent till then).
  const library = useQuery(libraryQueryOptions).data;
  const skillRows = useMemo(
    () =>
      library
        ? rankSkills(
            q,
            library.groups.flatMap((g) =>
              g.kind === "unknown"
                ? []
                : g.skills.map((s) => ({ ...s, group: g.group, label: skillGroupLabel(g) })),
            ),
          ).slice(0, SKILL_ROWS)
        : [],
    [library, q],
  );

  const endedMore = agents.some((a) => a.ended) && qc.getQueryData<boolean>(endedMoreQueryKey);
  const goTo = GO_TO.filter((g) => matches(g.label, lower));
  // The human's own Chief of Staff heads Go to, as its row heads the Agents tree; with none it offers step 2.
  const chief = useChiefOfStaff();
  const chiefLabel = chief ? CHIEF_LABEL : MEET_CHIEF;
  const offerChief = chief !== undefined && matches(chiefLabel, lower);
  const actions = ACTIONS.filter(
    (a) =>
      offeredOn(a, view) &&
      (a.kind !== "configure" || configurable) &&
      (a.kind !== "session" || canStartSession) &&
      (a.kind !== "save-as-profile" || savable) &&
      matches(labelOf(a), lower),
  );

  /** Closes the palette, then runs `go`. `after` runs once the dialog has let go of focus (in its
   *  close hand-off, so nothing it focuses is taken back); null returns focus to where ⌘K was
   *  pressed. */
  const commit = (go: () => void, after: (() => void) | null) => {
    afterClose.current = after;
    setPaletteOpen(false);
    go();
  };
  /** A new page: focus is not sent back to the page being left. */
  const leave = (go: () => void) => commit(go, NOTHING);
  const openAgent = (agentRef: string) => {
    // ⇧Enter opens the session and focuses its composer.
    commit(
      () =>
        void navigate({
          to: shift.current ? "/agents/$ref/session" : "/agents/$ref/chat",
          params: { ref: agentRef },
        }),
      shift.current ? () => requestComposerFocus(agentRef) : NOTHING,
    );
  };
  const runAction = (a: ActionItem) => {
    switch (a.kind) {
      case "navigate":
        return leave(() => void navigate({ to: a.to as string }));
      case "open-sheet":
        // Opened after the close hand-off, like the other sheets: the palette dialog traps focus until then.
        return commit(NOTHING, () => {
          if (a.sheet === "new-task") newTask(router);
          else openSheet({ kind: a.sheet } as SheetSpec);
        });
      case "agent-details":
        // Opened after the close hand-off: a peek sheet doesn't trap focus, so the dialog's focus
        // return would otherwise pull focus back out of it.
        return commit(NOTHING, openAgentDetails);
      case "configure":
        if (!pageRef) return;
        return leave(
          () =>
            void navigate({
              to: "/agents/$ref/config",
              params: { ref: parentRef ?? pageRef },
            }),
        );
      case "session":
        if (!pageAgent) return;
        // Opened after the close hand-off, like the other sheets: the palette dialog traps focus until then.
        return commit(NOTHING, () =>
          openSheet({
            kind: "new-session",
            sourceRef: pageAgent.ref,
            sourceHandle: pageAgent.handle,
            parentRef: parentRef ?? pageAgent.ref,
            parentHandle: (parentAgent ?? pageAgent).handle,
          }),
        );
      case "files":
        if (!pageRef) return;
        return leave(
          () => void navigate({ to: "/agents/$ref/files/$", params: { ref: pageRef, _splat: "" } }),
        );
      case "save-as-profile":
        if (!pageRef) return;
        // Opened after the close hand-off, like the other sheets: the palette dialog traps focus until then.
        return commit(NOTHING, () => openSheet({ kind: "save-as-profile", agentRef: pageRef }));
      case "switch-view": {
        const page = agentPageOf(router.state.location.pathname);
        if (!page) return;
        return leave(
          () =>
            void navigate({
              to: page.view === "chat" ? "/agents/$ref/session" : "/agents/$ref/chat",
              params: { ref: page.agentRef },
            }),
        );
      }
      case "theme-system":
        return commit(() => setPreference("system"), null);
      case "theme-light":
        return commit(() => setPreference("light"), null);
      case "theme-dark":
        return commit(() => setPreference("dark"), null);
      case "shortcuts":
        return commit(NOTHING, openShortcutsSheet);
    }
  };

  return (
    <Command
      label="Search"
      shouldFilter={false}
      loop
      onKeyDown={(e) => {
        if (e.key === "Enter") shift.current = e.shiftKey;
      }}
      onClickCapture={(e) => {
        shift.current = e.shiftKey;
      }}
      className="flex min-h-0 flex-col"
    >
      <div className="flex h-11 items-center gap-2 border-b border-border px-3">
        <SearchIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        <Command.Input
          value={query}
          onValueChange={onQuery}
          placeholder="Search agents, tasks and pages…"
          className="h-full min-w-0 flex-1 bg-transparent text-sm outline-hidden placeholder:text-muted-foreground" // ui-contract:allow the palette's only field opens focused; its caret marks it
        />
      </div>
      <Command.List className="max-h-[min(24rem,60vh)] overflow-y-auto overscroll-contain scroll-py-1 p-1 max-md:max-h-[40dvh]">
        <Command.Empty className="py-6 text-center text-sm text-muted-foreground">
          No results.
        </Command.Empty>
        {agents.length > 0 && (
          <Command.Group heading="Agents" className={groupClass}>
            {agents.map(({ agent, ended }) => (
              <Command.Item
                key={agent.ref}
                value={`agent:${agent.ref}`}
                onSelect={() => openAgent(agent.ref)}
                className={itemClass}
              >
                <AgentChip agent={agent} size={16} showHandle className="min-w-0 flex-1" />
                {ended && <span className="shrink-0 text-xs text-muted-foreground">Ended</span>}
              </Command.Item>
            ))}
          </Command.Group>
        )}
        {taskKey && (
          <Command.Group className={groupClass}>
            <Command.Item
              value={`key:${taskKey}`}
              onSelect={() =>
                leave(() => void navigate({ to: "/tasks/$key", params: { key: taskKey } }))
              }
              className={itemClass}
            >
              <span className="shrink-0">Open {taskKey}</span>
              {keyTitle && (
                <span className="min-w-0 truncate text-muted-foreground">{keyTitle}</span>
              )}
            </Command.Item>
          </Command.Group>
        )}
        {(offerChief || goTo.length > 0) && (
          <Command.Group heading="Go to" className={groupClass}>
            {offerChief && (
              <Command.Item
                value="go:chief-of-staff"
                onSelect={() => leave(() => void goToChief(navigate, chief))}
                className={itemClass}
              >
                {chiefLabel}
              </Command.Item>
            )}
            {goTo.map((g) => (
              <Command.Item
                key={g.id}
                value={`go:${g.id}`}
                onSelect={() =>
                  leave(
                    () =>
                      void navigate({
                        to: g.to,
                        replace:
                          g.to === "/library" && isLibraryList(router.state.location.pathname),
                      }),
                  )
                }
                className={itemClass}
              >
                {g.label}
              </Command.Item>
            ))}
          </Command.Group>
        )}
        {actions.length > 0 && (
          <Command.Group heading="Actions" className={groupClass}>
            {actions.map((a) => (
              <Command.Item
                key={a.id}
                value={`action:${a.id}`}
                onSelect={() => runAction(a)}
                className={itemClass}
              >
                {labelOf(a)}
              </Command.Item>
            ))}
          </Command.Group>
        )}
        {skillRows.length > 0 && (
          <Command.Group heading="Skills" className={groupClass}>
            {skillRows.map((s) => (
              <Command.Item
                key={`${s.group}\0${s.name}`}
                value={`skill:${s.group}\0${s.name}`}
                onSelect={() => leave(() => void navigate(skillHref(s.group, s.name)))}
                className={itemClass}
              >
                <span className="min-w-0 truncate font-mono">{visibleControls(s.name)}</span>
                <span className="ml-auto min-w-0 shrink truncate text-xs text-muted-foreground">
                  {visibleControls(s.label)}
                </span>
              </Command.Item>
            ))}
          </Command.Group>
        )}
        {taskRows.length > 0 && (
          // Fresh rows mount anew, so cmdk highlights the first one if nothing is highlighted.
          <Command.Group
            key={staleTasks ? "stale" : `q:${debounced}`}
            heading="Tasks"
            className={groupClass}
          >
            {taskRows.map((t) => (
              <Command.Item
                key={t.key}
                value={`task:${t.key}`}
                disabled={staleTasks}
                onSelect={() => {
                  if (staleTasks) return;
                  leave(() => void navigate({ to: "/tasks/$key", params: { key: t.key } }));
                }}
                className={itemClass}
              >
                <span className="shrink-0 font-mono text-xs text-muted-foreground">{t.key}</span>
                <span className="min-w-0 flex-1 truncate">{t.title}</span>
                <StatusLabel status={t.status} className="shrink-0 text-xs" />
              </Command.Item>
            ))}
          </Command.Group>
        )}
      </Command.List>
      {/* Notes about the agent rows, outside the list box (a list box holds only options). */}
      {(cut || endedMore) && (
        <div className="border-t border-border px-3 py-1.5 text-xs text-muted-foreground">
          {cut && <p>Keep typing to narrow the agents.</p>}
          {endedMore && <p>Showing the 200 most recently ended</p>}
        </div>
      )}
    </Command>
  );
}
