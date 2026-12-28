import type { AgentDetail, ServerMessage } from "@brownie/shared";
import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Outlet, redirect, useNavigate, useRouter } from "@tanstack/react-router";
import { type CSSProperties, useEffect, useMemo, useRef, useState } from "react";
import { AppSidebar } from "@/components/app-sidebar";
import { EmbeddedUnread } from "@/components/embedded-bridge";
import { SaveBarSlot } from "@/components/save-bar";
import { ShellContext } from "@/components/shell-context";
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar";
import { Toaster, notify as toast } from "@/components/ui/toaster";
import { onRestartFrame, resetRestartLatch } from "@/features/agents/lifecycle";
import { RestartConfirmHost } from "@/features/agents/restart-confirm";
import { enqueueStatusFrame, installStatusFrameFlush } from "@/features/agents/status-frames";
import { onChatChanged } from "@/features/chat/use-chat";
import { agentConfigQueryOptions } from "@/features/config/api";
import { readAgain } from "@/features/files/history-api";
import { useInboxNotifier } from "@/features/inbox/notifications";
import { AddToHomeDrawer } from "@/features/install/add-to-home-drawer";
import { bindPushDevices, startPushWatch } from "@/features/notifications/push-state";
import { createOrgToasts } from "@/features/org/org-toasts";
import { CommandPalette } from "@/features/palette/command-palette";
import {
  applyPrincipalUpdated,
  lookupPrincipals,
  type PrincipalsCache,
  principalsQueryOptions,
  requestPrincipal,
} from "@/features/principals/api";
import { profilesQueryOptions } from "@/features/profiles/api";
import { projectFilesKey, projectsKey } from "@/features/projects/api";
import { DeleteProjectHost } from "@/features/projects/delete-project-dialog";
import { DeleteWatch } from "@/features/projects/delete-watch";
import { summaryFromAgentsList } from "@/features/session/api";
import { invalidateCommands } from "@/features/session/commands";
import { dropUploadsExcept } from "@/features/session/uploads";
import { ArchiveConfirmHost } from "@/features/sessions/archive-confirm";
import { DeleteConfirmHost } from "@/features/sessions/delete-confirm";
import { preloadAllSheets } from "@/features/sheets/sheet-bodies";
import { SheetHost } from "@/features/sheets/sheet-host";
import { GlobalShortcuts } from "@/features/shortcuts/global-shortcuts";
import { useConnectionLost } from "@/lib/connection";
import { embeddedState, subscribeEmbedded } from "@/lib/embedded";
import { installFileDropGuard } from "@/lib/file-drop";
import { invalidateLibrary, onLibraryChanged } from "@/lib/library";
import { onWorkerOpen, sameOriginPath } from "@/lib/service-worker";
import { SESSION_GUARD_RETRIES, sessionQueryOptions } from "@/lib/session";
import { installShortcuts } from "@/lib/shortcuts";
import { teamIdentityQueryOptions } from "@/lib/team-identity";
import { defaultVisible, reportVisibility, viewOfPath } from "@/lib/visibility-report";
import { connectWs, type WsConnection, type WsStatus } from "@/lib/ws";
import { WsContext, type WsHub } from "@/lib/ws-context";

export const Route = createFileRoute("/_app")({
  beforeLoad: async ({ context, location }) => {
    // A cached session is returned as is (a later failed check keeps it); only an empty cache fetches.
    const session = await context.queryClient.ensureQueryData({
      ...sessionQueryOptions,
      retry: SESSION_GUARD_RETRIES,
    });
    if (!session) throw redirect({ to: "/sign-in" });
    // The onboarding gate (spec §7.2) reads the same session, so it costs no request per navigation. /onboarding sits
    // outside this layout, so the redirect can't loop.
    if (session.user.onboarding === "pending")
      throw redirect({ to: "/onboarding", search: { next: location.href }, replace: true });
    return { session };
  },
  component: AppLayout,
});

const USAGE_DEBOUNCE_MS = 5000;

/** `turnOpen` for an agent as the cached agent lists or detail last saw it; undefined when uncached. */
function cachedTurnOpen(qc: QueryClient, agentRef: string): boolean | undefined {
  return (
    summaryFromAgentsList(qc, agentRef)?.turnOpen ??
    qc.getQueryData<AgentDetail>(["agent", agentRef])?.agent.turnOpen
  );
}

/** shadcn writes this cookie on every toggle; reading it keeps the collapsed state across reloads. */
const sidebarOpenFromCookie = () => !document.cookie.split("; ").includes("sidebar_state=false");

function AppLayout() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const router = useRouter();
  // A notification click in the installed app: the worker hands over a same-origin path to route.
  useEffect(
    () => onWorkerOpen((href) => void router.navigate({ href: sameOriginPath(href) })),
    [router],
  );
  // Uploads belong to the signed-in user (U3 §13.5): composers read their store by user id, and a user
  // change here drops every other user's (aborting what is in flight).
  const userId = useQuery(sessionQueryOptions).data?.user.id;
  useEffect(() => {
    if (userId !== undefined) dropUploadsExcept(userId);
  }, [userId]);
  const [status, setStatus] = useState<WsStatus>("connecting");
  const [openCount, setOpenCount] = useState(0);
  const listeners = useRef(new Set<(m: ServerMessage) => void>());
  const conn = useRef<WsConnection | null>(null);
  const notify = useInboxNotifier();
  useEffect(() => bindPushDevices(qc), [qc]);
  useEffect(() => startPushWatch(), []);
  // Last `turnOpen` per agent: a true to false edge is a finished turn, whose cost the usage views refetch.
  const turnOpen = useRef(new Map<string, boolean>());
  // The open turn's start per agent from the last agent_status frame (null when none is open), read as the frame
  // arrives: the cache only folds it on a later animation frame, and an org_action can come before that.
  const turnKeys = useRef(new Map<string, string | null>());
  const usageTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const opened = useRef(false);
  const stopVisibility = useRef<(() => void) | undefined>(undefined);
  useEffect(() => installShortcuts(), []);
  // A file dropped outside the composer never navigates away from the app (U3 §13.5).
  useEffect(() => installFileDropGuard(), []);
  useEffect(() => {
    const orgToasts = createOrgToasts({
      notify: toast,
      navigate: (to) => navigate({ to }),
      // The frame names the actor and the agent by ref; their handles come from the principals cache.
      handleOf: (ref) =>
        qc.getQueryData<PrincipalsCache>(principalsQueryOptions.queryKey)?.byRef.get(ref)?.handle,
      // Spec §6.3: only its owner sees a Chief of Staff in the agents lists; the turn it runs keys its one toast.
      ownChief: (ref) => {
        const a =
          summaryFromAgentsList(qc, ref) ?? qc.getQueryData<AgentDetail>(["agent", ref])?.agent;
        if (!a?.chiefOfStaff) return undefined;
        const live = turnKeys.current.get(ref);
        return {
          displayName: a.displayName,
          turnKey: live !== undefined ? live : a.turnOpen ? (a.turnStartedAt ?? null) : null,
        };
      },
      ownerLabelOf: (ref) =>
        qc.getQueryData<PrincipalsCache>(principalsQueryOptions.queryKey)?.ownerLabels?.get(ref),
      chatOpen: (ref) => router.state.location.pathname === `/agents/${ref}/chat`,
      // A cold cache (the owner on /agents): a due toast asks for the names it lacks, at most 300 ms.
      lookup: (refs) => lookupPrincipals(qc, refs),
    });
    const connection = connectWs({
      // A failed check (5xx, network) rejects; connectWs then keeps retrying instead of signing out.
      hasSession: async () => {
        await qc.invalidateQueries({ queryKey: ["session"] });
        return Boolean(await qc.fetchQuery(sessionQueryOptions));
      },
      onUnauthenticated: () => navigate({ to: "/sign-in" }),
      onStatus: (s) => {
        setStatus(s);
        if (s !== "open") {
          stopVisibility.current?.();
          stopVisibility.current = undefined;
        }
      },
      onMessage: (m) => {
        // agent_status and supervisor frames are folded into the caches once per animation frame.
        enqueueStatusFrame(qc, m);
        // Restart now's pending latch ends on the next status frame or an error event.
        onRestartFrame(m);
        // A message reached the humans: refetch the Inbox (only a mounted list actually fetches).
        if (m.type === "inbox_changed") {
          void qc.invalidateQueries({ queryKey: ["inbox"] });
          void qc.invalidateQueries({ queryKey: ["inbox-unread"] });
          notify();
        }
        // I1: a chat on screen refreshes its newest page (one request in flight, one trailing).
        onChatChanged(qc, m);
        // I1: an agent started, so its `/` list is stale (an open menu fetches it again).
        invalidateCommands(qc, m);
        // S8: the list, an open detail page and the agents' open-task counts refetch (only mounted ones fetch).
        if (m.type === "tasks_changed") {
          void qc.invalidateQueries({ queryKey: ["tasks"] });
          void qc.invalidateQueries({ queryKey: ["agents"] });
          void qc.invalidateQueries({ queryKey: ["agent"] });
        }
        // The list, an open page and its files, which may be reachable again, refetch (only mounted ones fetch).
        if (m.type === "projects_changed") {
          void qc.invalidateQueries({ queryKey: projectsKey });
          for (const id of m.ids) void readAgain(qc, projectFilesKey(id)).looked;
        }
        // I5: the Skills views refetch once per 250 ms window (only mounted ones fetch).
        if (m.type === "library_changed") onLibraryChanged(qc, m);
        // S9: the Schedules page, an open edit page and the agents' schedule counts refetch (only mounted ones fetch).
        if (m.type === "schedules_changed") {
          void qc.invalidateQueries({ queryKey: ["schedules"] });
          void qc.invalidateQueries({ queryKey: ["agents"] });
          void qc.invalidateQueries({ queryKey: ["agent"] });
        }
        // S10: admin screens and usage views (only mounted ones fetch).
        if (m.type === "settings_changed") {
          void qc.invalidateQueries({ queryKey: ["team-settings"] });
          void qc.invalidateQueries({ queryKey: teamIdentityQueryOptions.queryKey });
        }
        // A rename, a new agent or person, or a state change: patch the cache and refetch what shows handles.
        if (m.type === "principal_updated") applyPrincipalUpdated(qc, m.principal);
        if (m.type === "users_changed") {
          void qc.invalidateQueries({ queryKey: ["users"] });
          void qc.invalidateQueries({ queryKey: ["invites"] });
        }
        // I2 §12.4: an open Configuration page refetches; nothing else reads these keys. A profile is copied, never
        // live under an agent, so a profile save sends no frame.
        if (m.type === "config_changed") {
          // I5 §9.5: an agent change moves the Skills lists and used-by counts.
          invalidateLibrary(qc);
          if (m.agent)
            void qc.invalidateQueries({
              queryKey: agentConfigQueryOptions(m.agent).queryKey,
              exact: true,
            });
        }
        // I7: an agent changed the org: one merged toast per actor window; the lists it touched refetch.
        if (m.type === "org_action") {
          // The toast shows up 2 s from now: by then the cache knows who these are.
          requestPrincipal(qc, m.by);
          if (m.subjectKind === "agent") requestPrincipal(qc, m.subject);
          orgToasts.onOrgAction(m);
          if (m.action === "profile_created")
            void qc.invalidateQueries(
              { queryKey: profilesQueryOptions.queryKey, exact: true },
              { cancelRefetch: false },
            );
          else if (m.subjectKind === "agent") {
            void qc.invalidateQueries({ queryKey: ["agents"] });
            void qc.invalidateQueries({ queryKey: ["sessions"] });
            void qc.invalidateQueries({ queryKey: ["agent", m.subject] });
          }
        }
        if (m.type === "agent_status") {
          // Before the first frame for an agent, the cached list or detail (fetched over REST) tells
          // whether a turn was already open when the socket connected. The queued frame lands on a
          // later animation frame, so the cache still holds the state from before it.
          const was = turnOpen.current.get(m.agent) ?? cachedTurnOpen(qc, m.agent);
          turnOpen.current.set(m.agent, m.turnOpen);
          turnKeys.current.set(m.agent, m.turnOpen ? (m.turnStartedAt ?? null) : null);
          // A Chief of Staff's turn ended: its next frames make a new toast.
          if (!m.turnOpen) orgToasts.onTurnEnd(m.agent);
          // A 5 s window that further edges don't extend: a busy server still refreshes.
          if (was === true && !m.turnOpen && usageTimer.current === undefined) {
            usageTimer.current = setTimeout(() => {
              usageTimer.current = undefined;
              void qc.invalidateQueries({ queryKey: ["usage"] });
            }, USAGE_DEBOUNCE_MS);
          }
        }
        for (const fn of listeners.current) fn(m);
      },
      onOpen: () => {
        // Every (re)connect reports again; the reporter of the previous socket stops first.
        stopVisibility.current?.();
        stopVisibility.current = reportVisibility(
          { send: (m) => connection.send(m) },
          {
            // What is rendered, not a navigation still loading.
            current: () => {
              const at = router.state.resolvedLocation ?? router.state.location;
              return viewOfPath(at.pathname, at.search);
            },
            subscribe: (fn) => router.subscribe("onResolved", fn),
          },
          // A frame the shell hides isn't visible, whatever its document says (spec §7.2).
          () => defaultVisible() && (embeddedState()?.visible ?? true),
          subscribeEmbedded,
        );
        setOpenCount((n) => n + 1);
        // A status frame dropped while the socket was down would leave "Restarting…" until reload.
        resetRestartLatch();
        // The first open follows the loaders' fetches; a reconnect may have missed turn ends and
        // supervisor frames while the socket was down.
        if (!opened.current) {
          opened.current = true;
          return;
        }
        // Only mounted queries refetch; the rest are marked stale.
        // Chats refresh their newest page themselves (the union), never wholesale.
        void readAgain(qc, [], (q) => q.queryKey[0] !== "chat").looked;
      },
    });
    conn.current = connection;
    setStatus(connection.status());
    const removeFlush = installStatusFrameFlush();
    return () => {
      removeFlush();
      stopVisibility.current?.();
      stopVisibility.current = undefined;
      orgToasts.dispose();
      connection.close();
      conn.current = null;
      clearTimeout(usageTimer.current);
      usageTimer.current = undefined;
    };
  }, [qc, navigate, notify, router]);
  const hub = useMemo<WsHub>(
    () => ({
      send: (m) => conn.current?.send(m) ?? false,
      listen: (fn) => {
        listeners.current.add(fn);
        return () => {
          listeners.current.delete(fn);
        };
      },
      status,
      openCount,
    }),
    [status, openCount],
  );
  const connectionLost = useConnectionLost(status);
  const shell = useMemo(() => ({ connectionLost }), [connectionLost]);
  const [defaultOpen] = useState(sidebarOpenFromCookie);

  // After first paint, fetch every sheet body's chunk so the skeleton is rare.
  useEffect(() => {
    if (typeof requestIdleCallback === "function") {
      const id = requestIdleCallback(() => preloadAllSheets());
      return () => cancelIdleCallback(id);
    }
    const id = setTimeout(preloadAllSheets, 1000);
    return () => clearTimeout(id);
  }, []);

  return (
    <WsContext.Provider value={hub}>
      <ShellContext.Provider value={shell}>
        <SidebarProvider
          defaultOpen={defaultOpen}
          style={{ "--sidebar-width": "15rem" } as CSSProperties}
        >
          {/* biome-ignore lint/a11y/useValidAnchor: a skip link is in-page navigation; href keeps it a
            real link (works without JS, announced as a link), onClick only bypasses router hash handling. */}
          <a
            href="#content"
            // Move focus directly; leaving the hash to the router would navigate instead.
            onClick={(e) => {
              e.preventDefault();
              document.getElementById("content")?.focus();
            }}
            className="sr-only rounded-md bg-background px-3 py-2 text-sm font-medium focus:not-sr-only focus:absolute focus:top-3 focus:left-3 focus:z-50"
          >
            Skip to content
          </a>
          <AppSidebar />
          {/* SidebarInset renders the single <main> landmark; each screen renders its PageHeader. */}
          <SidebarInset
            id="content"
            tabIndex={-1}
            className="relative min-w-0 outline-none" // ui-contract:allow skip-link target, not interactive
          >
            {/* A page's save bar renders in the slot at the pane's end, outside the page body. */}
            <SaveBarSlot>
              <Outlet />
            </SaveBarSlot>
          </SidebarInset>
          <Toaster />
          <CommandPalette />
          <GlobalShortcuts />
          <SheetHost />
          <RestartConfirmHost />
          <ArchiveConfirmHost />
          <DeleteConfirmHost />
          <DeleteProjectHost />
          <DeleteWatch />
          <AddToHomeDrawer />
          <EmbeddedUnread />
        </SidebarProvider>
      </ShellContext.Provider>
    </WsContext.Provider>
  );
}
