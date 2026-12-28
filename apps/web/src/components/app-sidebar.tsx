import { normaliseRef } from "@brownie/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import {
  AppWindow,
  Bell,
  Bot,
  CalendarClock,
  ChartColumn,
  ChevronDown,
  ChevronsUpDown,
  Download,
  Ellipsis,
  Folders,
  Inbox,
  Library,
  ListTodo,
  LogOut,
  Monitor,
  Moon,
  Plus,
  Search,
  Settings,
  Sun,
  UserPen,
} from "lucide-react";
import { useState } from "react";
import { TruncTooltip } from "@/components/agent-chip";
import { TeamRow } from "@/components/team-row";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { isMac, Kbd } from "@/components/ui/kbd";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarSeparator,
  useSidebar,
} from "@/components/ui/sidebar";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Mark, Wordmark } from "@/components/wordmark";
import { SidebarAgentTree } from "@/features/agents/sidebar-tree";
import { useIsLiveAgent } from "@/features/agents/use-agent-index";
import { useChiefOfStaff } from "@/features/chief-of-staff/chief";
import { useUnreadCount } from "@/features/inbox/api";
import { openAddToHome, promptInstall, useInstall } from "@/features/install/install-state";
import { isLibraryList, LIBRARY_TABS } from "@/features/library/last-tab";
import { type PushState, usePushState, useSyncSettled } from "@/features/notifications/push-state";
import { openPalette, prefetchPaletteData } from "@/features/palette/command-palette";
import { signOut as endSession } from "@/features/session/sign-out";
import { sheetIntent } from "@/features/sheets/sheet-bodies";
import { openSheet } from "@/features/sheets/sheet-store";
import { openInApp } from "@/features/shell-app/open-in-app";
import { type ShellState, useEmbedded, useEmbeddedSend } from "@/lib/embedded";
import { usePref } from "@/lib/prefs";
import { safeDecode } from "@/lib/safe-decode";
import { sessionQueryOptions } from "@/lib/session";
import { useTeamAppOrigins } from "@/lib/team-identity";
import { setPreference, type ThemePreference, useThemePreference } from "@/lib/theme";
import { cn } from "@/lib/utils";

const newAgentIntent = sheetIntent("new-agent");

const themes = [
  { value: "system", label: "System", icon: Monitor },
  { value: "light", label: "Light", icon: Sun },
  { value: "dark", label: "Dark", icon: Moon },
] as const satisfies readonly { value: ThemePreference; label: string; icon: unknown }[];

/** The Notifications row's trailing word. Nothing where the browser can't take push, or before the first sync
 *  has read the browser (the store's "off" is only a starting value then). */
function pushStateLabel(push: PushState): string | undefined {
  switch (push.kind) {
    case "on":
      return "On";
    case "blocked":
      return "Blocked";
    case "install-first":
      return "Install first";
    case "unsupported":
    case "turning-on":
      return undefined;
    default:
      return "Off";
  }
}

/** On a phone these three stay; the rest sit under More. */
const primaryNav = [
  { to: "/inbox", label: "Inbox", icon: Inbox },
  { to: "/tasks", label: "Tasks", icon: ListTodo },
  { to: "/projects", label: "Projects", icon: Folders },
] as const;

const moreNav = [
  { to: "/library", label: "Library", icon: Library },
  { to: "/schedules", label: "Schedules", icon: CalendarClock },
  { to: "/usage", label: "Usage", icon: ChartColumn },
  { to: "/settings", label: "Settings", icon: Settings },
] as const;

type NavItem = (typeof primaryNav)[number] | (typeof moreNav)[number];

const isUnder = (pathname: string, to: string) => pathname === to || pathname.startsWith(`${to}/`);

/** A section stays highlighted on its detail routes (/agents/foo), and Library on its three tabs, which keep their
 *  own addresses. "/" redirects to the Inbox. */
const isActive = (pathname: string, to: string) =>
  isUnder(pathname, to) ||
  (to === "/library" && LIBRARY_TABS.some((tab) => isUnder(pathname, tab.to)));

/** The ref of an agent's Chat, Session, Browser, Configuration, Sessions or Files page (its sidebar row is active on each, DA6), not of its
 *  Usage page. */
export function matchSession(pathname: string): string | undefined {
  const m =
    /^\/agents\/([^/]+)(?:\/(?:chat|session|browser|config|sessions|files(?:\/.*)?))?\/?$/.exec(
      pathname,
    );
  const agentRef = m?.[1];
  if (!agentRef || agentRef === "new") return undefined;
  // A typed or copied ref (any case, i/l/o) names the same agent the route's does.
  const decoded = safeDecode(agentRef);
  return normaliseRef(decoded) ?? decoded;
}

/** The ref of a Chief of Staff page: `matchSession`'s pages plus its Usage page (its tree row is active on each, design §6). */
function matchChiefPage(pathname: string): string | undefined {
  const m = /^\/agents\/([^/]+)\/usage\/?$/.exec(pathname);
  const agentRef = m?.[1];
  if (!agentRef || agentRef === "new") return matchSession(pathname);
  const decoded = safeDecode(agentRef);
  return normaliseRef(decoded) ?? decoded;
}

/** The user menu's trailing label for the shell's notification state; a device that can't have them shows none. */
const SHELL_NOTIFICATIONS: Record<ShellState["notifications"], string | undefined> = {
  on: "On",
  off: "Off",
  blocked: "Blocked",
  "install-first": "Install first",
  unsupported: undefined,
};
const shellNotificationsLabel = (n: ShellState["notifications"]) => SHELL_NOTIFICATIONS[n];

const parseBool = (raw: string) => (raw === "true" ? true : raw === "false" ? false : undefined);

/** The phone's More group, opened or closed by hand; a visit to one of its pages opens it without writing this. */
const MORE_OPEN_KEY = "bwn-nav-more-open";

const sidebarTrigger = () => document.querySelector<HTMLElement>('[data-sidebar="trigger"]');

export function AppSidebar() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile, state } = useSidebar();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const sessionRef = useRouterState({ select: (s) => matchSession(s.location.pathname) });
  const pageRef = useRouterState({ select: (s) => matchChiefPage(s.location.pathname) });
  // The Chief of Staff's row is active on its Usage too; any other agent's on `matchSession`'s pages only.
  const chief = useChiefOfStaff();
  const chiefRef = chief?.ref;
  const activeRef = pageRef && pageRef === chiefRef ? pageRef : sessionRef;
  const live = useIsLiveAgent(activeRef ?? "");
  // The drawer always shows the full tree; only the desktop rail is compressed.
  const collapsedRail = state === "collapsed" && !isMobile;
  const [treeCollapsed, setTreeCollapsed] = usePref("bwn-tree-collapsed", false, parseBool);
  // An ended agent's session belongs to the Agents section; a live one's row is the highlight,
  // unless the tree is hidden (collapsed by the chevron, not the rail). Not active until we know.
  const agentsActive =
    isActive(pathname, "/agents") &&
    (!activeRef || live === false || (live === true && treeCollapsed && !collapsedRail));
  // A phone's More: open when the user left it open, and for the visit while one of its pages is current. Closing
  // it there holds until the current section changes (as the tree's revealed managers do).
  const [moreStored, setMoreStored] = usePref(MORE_OPEN_KEY, false, parseBool);
  const moreSection = moreNav.find((item) => isActive(pathname, item.to))?.to;
  const [moreDismissed, setMoreDismissed] = useState(false);
  const [dismissedFor, setDismissedFor] = useState(moreSection);
  if (dismissedFor !== moreSection) {
    setDismissedFor(moreSection);
    setMoreDismissed(false);
  }
  const moreOpen = moreStored || (moreSection !== undefined && !moreDismissed);
  const toggleMore = () => {
    if (moreOpen && moreSection) setMoreDismissed(true);
    setMoreStored(!moreOpen);
  };
  // The _app guard has already loaded this query; it is null only for a moment during sign-out.
  const { data: session } = useQuery(sessionQueryOptions);
  const user = session?.user;
  const theme = useThemePreference();
  const { data: unread = 0 } = useUnreadCount();
  const push = usePushState();
  const install = useInstall();
  const pushSettled = useSyncSettled();
  const embedded = useEmbedded();
  const send = useEmbeddedSend();
  const appOrigins = useTeamAppOrigins();
  // Embedded, the shell owns the notification state and its sheet, and the theme.
  const pushLabel = embedded
    ? shellNotificationsLabel(embedded.notifications)
    : pushSettled
      ? pushStateLabel(push)
      : undefined;

  async function signOut() {
    await endSession(qc);
    await navigate({ to: "/sign-in" });
  }

  // The shadcn sheet does not close itself when a link inside it is followed.
  const closeMobile = () => {
    if (isMobile) setOpenMobile(false);
  };

  const navRow = (item: NavItem) => {
    const active = isActive(pathname, item.to);
    const count = item.to === "/inbox" ? unread : 0;
    return (
      <SidebarMenuItem key={item.to}>
        <SidebarMenuButton
          asChild
          isActive={active}
          tooltip={count ? `${item.label} · ${count} unread` : item.label}
          className={cn(
            "relative gap-2.5 transition-colors duration-150 data-active:bg-sidebar-selected data-active:hover:bg-sidebar-selected",
            isMobile ? "h-9" : "h-8",
          )}
        >
          <Link
            to={item.to}
            replace={item.to === "/library" && isLibraryList(pathname)}
            onClick={closeMobile}
            aria-current={active ? "page" : undefined}
            {...(count ? { "aria-label": `${item.label}, ${count} unread` } : {})}
          >
            <item.icon aria-hidden="true" />
            <span>{item.label}</span>
            {count > 0 && (
              <>
                {/* Ink, never Caramel: the count is information, not "live". */}
                <span
                  aria-hidden="true"
                  className="ml-auto text-[0.8125rem] text-muted-foreground tabular-nums group-data-[collapsible=icon]:hidden"
                >
                  {count > 99 ? "99+" : count}
                </span>
                <span
                  aria-hidden="true"
                  className="absolute top-1.5 right-1.5 hidden size-1.5 rounded-full bg-foreground group-data-[collapsible=icon]:block"
                />
              </>
            )}
          </Link>
        </SidebarMenuButton>
      </SidebarMenuItem>
    );
  };

  return (
    <Sidebar collapsible="icon">
      <SidebarHeader
        className={cn(
          "h-12 justify-center px-3 py-0 group-data-[collapsible=icon]:px-2",
          // The phone's Search sits at the header's right edge, in line with the rows' trailing controls.
          isMobile && "flex-row items-center gap-2 pr-2",
        )}
      >
        {embedded ? (
          // The team row overhangs its box by 6px; on a phone the margin keeps it clear of Search.
          <div className={cn("min-w-0 flex-1", isMobile && "mr-1.5")}>
            <TeamRow onOpenSwitcher={closeMobile} />
          </div>
        ) : (
          <Link
            to="/inbox"
            onClick={closeMobile}
            aria-label="Brownie"
            className="flex items-center rounded-md group-data-[collapsible=icon]:justify-center"
          >
            <Wordmark className="h-[29px] group-data-[collapsible=icon]:hidden" />
            <Mark className="hidden size-5 group-data-[collapsible=icon]:block" />
          </Link>
        )}
        {isMobile && (
          <Button
            variant="ghost"
            size="icon"
            aria-label="Search"
            onPointerEnter={() => prefetchPaletteData(qc)}
            onFocus={() => prefetchPaletteData(qc)}
            onClick={() => {
              closeMobile();
              // It closes with the drawer: a plain close returns to the page header's menu button.
              openPalette(sidebarTrigger);
            }}
            className="ml-auto size-10 shrink-0 text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
          >
            <Search aria-hidden="true" className="size-5" />
          </Button>
        )}
      </SidebarHeader>
      {/* Large text on a short screen leaves the tree no room under the nav (200% at 390x844: a sliver
          under its sticky Agents row, so no agent row can be reached): the tree keeps 12rem, and the
          content scrolls as a whole when that and the nav don't fit. The rail clips, as before. */}
      <SidebarContent className="min-h-0 flex-col overflow-hidden overflow-y-auto">
        {/* Opens the palette: a button, never active, with a rule under it (spec §10.2). A phone has the header's
            Search button instead. */}
        {!isMobile && (
          <>
            <SidebarGroup className="shrink-0 pb-0">
              <SidebarMenu>
                <SidebarMenuItem>
                  <SidebarMenuButton
                    tooltip="Search"
                    aria-label="Search"
                    aria-keyshortcuts={isMac() ? "Meta+K" : "Control+K"}
                    onPointerEnter={() => prefetchPaletteData(qc)}
                    onFocus={() => prefetchPaletteData(qc)}
                    onClick={() => openPalette()}
                    className="h-8 gap-2.5 transition-colors duration-150"
                  >
                    <Search aria-hidden="true" />
                    <span>Search</span>
                    <Kbd
                      keys={["Mod", "K"]}
                      className="ml-auto group-data-[collapsible=icon]:hidden"
                    />
                  </SidebarMenuButton>
                </SidebarMenuItem>
              </SidebarMenu>
            </SidebarGroup>
            <SidebarSeparator className="group-data-[collapsible=icon]:mx-auto group-data-[collapsible=icon]:w-6" />
          </>
        )}
        <SidebarGroup className="shrink-0">
          <SidebarGroupContent>
            <nav aria-label="Main">
              <SidebarMenu>
                {(isMobile ? primaryNav : [...primaryNav, ...moreNav]).map(navRow)}
                {isMobile && (
                  <SidebarMenuItem>
                    <SidebarMenuButton
                      aria-expanded={moreOpen}
                      onClick={toggleMore}
                      className="h-9 gap-2.5 transition-colors duration-150"
                    >
                      <Ellipsis aria-hidden="true" />
                      <span>More</span>
                      {/* Lined up with the Agents head's chevron; it turns at once, never animated. */}
                      <span
                        aria-hidden="true"
                        className="-mr-1 ml-auto flex size-6 items-center justify-center text-muted-foreground"
                      >
                        <ChevronDown className={cn("size-4", !moreOpen && "-rotate-90")} />
                      </span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                )}
                {isMobile && moreOpen && moreNav.map(navRow)}
              </SidebarMenu>
            </nav>
          </SidebarGroupContent>
        </SidebarGroup>
        {collapsedRail && <SidebarSeparator decorative={false} className="mx-auto w-6" />}
        <SidebarGroup className="min-h-48 flex-1 overflow-y-auto pt-0 group-data-[collapsible=icon]:min-h-0">
          <SidebarGroupContent>
            {/* The nav row for /agents and the head of the tree; it stays put while the tree scrolls. */}
            <SidebarMenu className="sticky top-0 z-10 bg-sidebar">
              <SidebarMenuItem>
                <SidebarMenuButton
                  asChild
                  isActive={agentsActive}
                  tooltip="Agents"
                  className={cn(
                    "relative gap-2.5 transition-colors duration-150 data-active:bg-sidebar-selected data-active:hover:bg-sidebar-selected",
                    isMobile ? "h-9" : "h-8",
                  )}
                >
                  <Link
                    to="/agents"
                    // The router's own prefix match would mark it on every live session too.
                    activeOptions={{ exact: true }}
                    onClick={closeMobile}
                    aria-current={agentsActive ? "page" : undefined}
                  >
                    <Bot aria-hidden="true" />
                    <span>Agents</span>
                  </Link>
                </SidebarMenuButton>
                {!collapsedRail && (
                  <div className="absolute top-1/2 right-1 flex -translate-y-1/2 items-center">
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          onClick={() => {
                            closeMobile();
                            openSheet({ kind: "new-agent" });
                          }}
                          {...newAgentIntent}
                          aria-label="New agent"
                          className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
                        >
                          <Plus aria-hidden="true" className="size-4" />
                        </button>
                      </TooltipTrigger>
                      <TooltipContent>New agent</TooltipContent>
                    </Tooltip>
                    <button
                      type="button"
                      aria-label={treeCollapsed ? "Expand agents" : "Collapse agents"}
                      aria-expanded={!treeCollapsed}
                      onClick={() => setTreeCollapsed(!treeCollapsed)}
                      className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
                    >
                      <ChevronDown
                        aria-hidden="true"
                        className={cn("size-4", treeCollapsed && "-rotate-90")}
                      />
                    </button>
                  </div>
                )}
              </SidebarMenuItem>
            </SidebarMenu>
            {(collapsedRail || !treeCollapsed) && (
              <SidebarAgentTree
                activeRef={activeRef}
                collapsedRail={collapsedRail}
                meetChief={chief === null}
              />
            )}
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter>
        <SidebarMenu>
          <SidebarMenuItem>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <SidebarMenuButton size="lg">
                  {/* Icon mode: the handle's first letter is all that fits. */}
                  <span
                    aria-hidden="true"
                    className="hidden size-8 shrink-0 items-center justify-center rounded-md bg-muted font-mono text-[0.8125rem] text-muted-foreground uppercase group-data-[collapsible=icon]:flex"
                  >
                    {user?.handle?.[0]}
                  </span>
                  <div className="grid flex-1 text-left leading-tight group-data-[collapsible=icon]:sr-only">
                    <TruncTooltip text={user?.name ?? ""}>
                      <span className="truncate text-sm font-medium">{user?.name}</span>
                    </TruncTooltip>
                    <TruncTooltip text={`@${user?.handle}`}>
                      <span className="truncate font-mono text-xs text-muted-foreground">
                        @{user?.handle}
                      </span>
                    </TruncTooltip>
                  </div>
                  <ChevronsUpDown
                    aria-hidden="true"
                    className="ml-auto group-data-[collapsible=icon]:hidden"
                  />
                </SidebarMenuButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent side="top" align="start" className="w-56">
                <DropdownMenuLabel className="grid gap-0.5 font-normal">
                  <span className="truncate text-sm font-medium text-foreground">{user?.name}</span>
                  <span className="truncate font-mono text-xs text-muted-foreground">
                    @{user?.handle}
                  </span>
                </DropdownMenuLabel>
                <DropdownMenuSeparator />
                {!embedded && (
                  <>
                    <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
                      Theme
                    </DropdownMenuLabel>
                    <DropdownMenuRadioGroup
                      value={theme}
                      onValueChange={(value) => setPreference(value as ThemePreference)}
                    >
                      {themes.map((t) => (
                        <DropdownMenuRadioItem key={t.value} value={t.value}>
                          <t.icon aria-hidden="true" />
                          {t.label}
                        </DropdownMenuRadioItem>
                      ))}
                    </DropdownMenuRadioGroup>
                    <DropdownMenuSeparator />
                  </>
                )}
                <DropdownMenuItem
                  onSelect={() => {
                    closeMobile();
                    if (send) send({ type: "open-notifications" });
                    else openSheet({ kind: "notifications" });
                  }}
                  {...(!send && sheetIntent("notifications"))}
                >
                  <Bell aria-hidden="true" />
                  Notifications
                  {pushLabel && (
                    <span className="ml-auto text-xs text-muted-foreground">{pushLabel}</span>
                  )}
                </DropdownMenuItem>
                {!embedded && install.kind !== "none" && !install.installed && (
                  <DropdownMenuItem
                    onSelect={() => {
                      closeMobile();
                      if (install.kind === "ios") openAddToHome();
                      else void promptInstall();
                    }}
                  >
                    <Download aria-hidden="true" />
                    Install app
                  </DropdownMenuItem>
                )}
                {!embedded && appOrigins !== null && appOrigins.length > 0 && (
                  <DropdownMenuItem
                    onSelect={() => {
                      closeMobile();
                      void openInApp();
                    }}
                  >
                    <AppWindow aria-hidden="true" />
                    Open in the Brownie app
                  </DropdownMenuItem>
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  onSelect={() => openSheet({ kind: "your-account" })}
                  {...sheetIntent("your-account")}
                >
                  <UserPen aria-hidden="true" />
                  Your account
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => void signOut()}>
                  <LogOut aria-hidden="true" />
                  Sign out
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  );
}
