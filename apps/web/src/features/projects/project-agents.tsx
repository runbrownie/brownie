import { type Project, type ProjectAgent, shortList } from "@brownie/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, CircleAlert, Plus, X } from "lucide-react";
import { type Ref, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AgentAvatar } from "@/components/agent-avatar";
import { Elapsed } from "@/components/elapsed";
import { InlineOutcome } from "@/components/inline-outcome";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { visibleControls } from "@/components/untrusted-text";
import { FullAccessBadge } from "@/features/agents/sandbox-risk";
import { useAgent, useKnownHandle } from "@/features/agents/use-agent-index";
import { usePrincipal } from "@/features/principals/use-principal";
import { AccessWarning } from "@/features/projects/access-warning";
import {
  changeAgent,
  clearSaid,
  forgetFailures,
  useAgentChanges,
  useAnsweredAgents,
  useChangesOnScreen,
} from "@/features/projects/agent-changes";
import { AgentsPicker, SHOW_TIME_MS, useAssignable } from "@/features/projects/agents-picker";
import { projectOptions } from "@/features/projects/api";
import { agentCount } from "@/features/projects/project-row";
import { sectionId } from "@/features/projects/use-project-panel";
import { IN_BLOCK, OWN_BLOCK, useStickyBlock } from "@/features/projects/use-sticky-block";
import { instantOnKeyboard } from "@/features/session/quiet-line";
import { isCoarsePointer } from "@/lib/send-key";
import { cn } from "@/lib/utils";

const HOST =
  "Some agents with access run on a Host runner. Other agents on that machine can open these files too.";
const NOBODY = "No agents yet. Only people and Chiefs of Staff can open the files.";
const AFTER_RESTORE = "Will have access again when it's restored.";
const HOW_ACCESS_WORKS = [
  "People and Chiefs of Staff can open and edit every project.",
  "An assigned agent's spawned agents and sessions have the same access as it does, and follow it.",
  "An agent's manager can't open the files, unless it is assigned too. It can still read its reports' sessions.",
];
const REMOVES = "Stops its access now. What it wrote stays.";
/** Its access can't be stopped on a Host runner. */
const REMOVES_ON_HOST = "Tells it not to open these files any more. What it wrote stays.";

/**
 * The agents that have access to a project, and the controls that change it. A row comes or goes only once the server has
 * answered. `shown`: the panel is open, so a change that fails is told here. An archived project's can't be changed, and
 * what the section says of access isn't true of it.
 */
export function ProjectAgents({ project: given, shown }: { project: Project; shown: boolean }) {
  const { id } = given;
  // Read here too: a change that lands ends its spinner and moves its row in one render.
  const { data: project = given } = useQuery({ ...projectOptions(id), refetchOnMount: false });
  const agents = useAnsweredAgents(project);
  const archived = project.archived !== null;
  const qc = useQueryClient();
  const heading = useId();
  const addButton = useRef<HTMLButtonElement>(null);
  const { running, failed, said } = useAgentChanges(id);
  useChangesOnScreen(id, shown);
  const { agents: assignable } = useAssignable();
  const [picking, setPicking] = useState(false);
  // The list goes with its button when somebody archives the project.
  if (archived && picking) setPicking(false);
  /** What had failed when the list was opened: the next add takes it away. */
  const old = useRef<string[]>([]);

  const adding = useMemo(
    () => new Map([...running].flatMap(([ref, c]) => (c.kind === "add" ? [[ref, c.since]] : []))),
    [running],
  );
  const failures = useMemo(
    () =>
      [...failed].flatMap(([ref, f]) =>
        f.kind === "add" && !agents.some((a) => a.ref === ref) ? [{ ref, ...f }] : [],
      ),
    [failed, agents],
  );
  const failedAdds = useMemo(() => new Map(failures.map((f) => [f.ref, f.text])), [failures]);
  // Oldest first, so the time is that of the one that has taken longest.
  const pending = [...running].flatMap(([ref, c]) =>
    c.kind === "add" && !agents.some((a) => a.ref === ref) ? [c] : [],
  );
  const picked = agents.map((a) => a.ref).filter((ref) => !adding.has(ref));
  const told = picking ? [] : failures;
  const reasons = told.filter((f) => f.reason !== undefined);

  const block = useRef<HTMLDivElement>(null);
  const covers = useStickyBlock(block, told.length > 0);
  const addingLine = useRef<HTMLDivElement>(null);
  const firstReason = useRef<HTMLParagraphElement>(null);
  const failedLine = useRef<HTMLParagraphElement>(null);
  /** The list was open: what came of it is scrolled to once, when it closes. */
  const wasPicking = useRef(false);
  useLayoutEffect(() => {
    const closed = wasPicking.current && !picking;
    wasPicking.current = picking;
    if (!closed) return;
    const line = addingLine.current ?? firstReason.current ?? failedLine.current;
    line?.scrollIntoView({ block: "nearest" });
  }, [picking]);

  function add(ref: string) {
    const agent = assignable.find((a) => a.ref === ref);
    if (!agent) return;
    forgetFailures(id, old.current);
    old.current = [];
    const name = visibleControls(agent.displayName || agent.handle);
    void changeAgent(qc, id, "add", { ref, handle: agent.handle, name });
  }

  return (
    <section
      id={sectionId("agents")}
      aria-labelledby={heading}
      // A line that comes above the rows pushes them down. With scroll anchoring the browser scrolls by the line's height
      // instead, and the line ends up under the sticky row.
      className={cn(
        "px-4 pb-3 text-[0.8125rem] leading-[1.125rem] [overflow-anchor:none]",
        OWN_BLOCK,
      )}
    >
      {/* It stays in view while the rows scroll under it. */}
      <div
        ref={block}
        className={cn(
          "sticky top-0 z-10 -mx-4 border-b bg-card px-4",
          IN_BLOCK,
          !covers && "border-transparent",
        )}
      >
        <div className="flex min-h-10 items-center justify-between gap-2 py-1">
          <h3 id={heading} tabIndex={-1} className="text-xs font-medium text-muted-foreground">
            Agents · {agents.length}
          </h3>
          {!archived && (
            <AgentsPicker
              picked={picked}
              adding={adding}
              failed={failedAdds}
              onPick={add}
              said={said}
              onOpenChange={(open) => {
                setPicking(open);
                if (!open) return;
                old.current = [...failedAdds.keys()];
                clearSaid(id);
              }}
              label="Add agents"
              trigger={
                <Button
                  ref={addButton}
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="-mr-2.5 shrink-0"
                  aria-label="Add agents"
                >
                  <Plus aria-hidden="true" data-icon="inline-start" />
                  Add
                </Button>
              }
            />
          )}
        </div>
        <FailedLine ref={failedLine} failures={told} />
      </div>
      <AddingLine ref={addingLine} adds={picking ? [] : pending} />
      <div className="grid gap-2">
        {reasons.map(({ ref, handle, reason = "" }, i) => (
          <p
            key={ref}
            ref={i === 0 ? firstReason : undefined}
            data-failed-reason
            className="flex items-start gap-1.5 text-destructive"
          >
            <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
            <span className="min-w-0 [overflow-wrap:anywhere]">
              {told.length > 1 && !reason.startsWith(`@${handle} `) && `@${handle}: `}
              {reason}
            </span>
          </p>
        ))}
        {archived && !project.deletion && agents.length > 0 && (
          <p className="text-muted-foreground">{AFTER_RESTORE}</p>
        )}
        {project.blocked && !archived && (
          <AccessWarning>
            {`The folder shared/${visibleControls(project.folder)} needs repair on the drive. Until then, these agents may not have access.`}
          </AccessWarning>
        )}
        {project.hostAccess && !archived && <AccessWarning>{HOST}</AccessWarning>}
        {agents.length === 0 ? (
          <p className="text-muted-foreground">{archived ? `${agentCount(0)}.` : NOBODY}</p>
        ) : (
          <Rows project={project} agents={agents} focusAdd={() => addButton.current?.focus()} />
        )}
        {!archived && <HowAccessWorks />}
      </div>
    </section>
  );
}

/**
 * The adds that failed. "Try again." shows only where it fits beside the rest, which wraps and is never cut. The
 * picker's live region has said each in full.
 */
function FailedLine({
  ref,
  failures,
}: {
  ref: Ref<HTMLParagraphElement>;
  failures: { handle: string; text: string; reason?: string }[];
}) {
  const [first, ...more] = failures;
  if (!first) return null;
  const rest = more.length > 0 ? ` and ${more.length} more` : "";
  const again = failures.every((f) => f.reason === undefined);
  return (
    <p
      ref={ref}
      data-failed-add
      title={failures.map((f) => f.text).join(" ")}
      className="flex items-start gap-1.5 pb-2 text-destructive"
    >
      <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
      <span className="flex min-w-0 flex-wrap overflow-clip">
        <span className="min-w-0 [overflow-wrap:anywhere]">{`Couldn't add @${first.handle}${rest}.`}</span>
        {again && (
          <>
            {" "}
            {/* It has no height, so on a second line it is outside the box, which clips it. */}
            <span className="ml-[0.25em] h-0 whitespace-nowrap">Try again.</span>
          </>
        )}
      </span>
    </p>
  );
}

/** The agents still being added. Always mounted, so its words are announced; the time beside them isn't. */
function AddingLine({
  ref,
  adds,
}: {
  /** Set only while it says something. */
  ref: Ref<HTMLDivElement>;
  adds: { handle: string; since: string }[];
}) {
  const [oldest] = adds;
  return (
    <div
      ref={oldest && ref}
      className={`flex items-start gap-1.5 text-muted-foreground ${oldest ? "pb-2" : ""}`}
    >
      {oldest && <Spinner size="text" className="mt-0.5 shrink-0" />}
      <span role="status" className="min-w-0 [overflow-wrap:anywhere]">
        {oldest && `Adding ${shortList(adds.map((a) => `@${a.handle}`))}…`}
      </span>
      {oldest && <Elapsed since={oldest.since} hideUnderMs={SHOW_TIME_MS} />}
    </div>
  );
}

function Rows({
  project,
  agents,
  focusAdd,
}: {
  project: Project;
  agents: ProjectAgent[];
  focusAdd: () => void;
}) {
  const list = useRef<HTMLUListElement>(null);
  /** The agent whose row has the focus, by ref. */
  const focused = useRef<string | undefined>(undefined);
  /** The rows as they were, in order. */
  const before = useRef<string[]>([]);
  const add = useRef(focusAdd);
  add.current = focusAdd;
  /** The focus is being moved to a ✕ here, not by the person: its tooltip stays closed. */
  const moving = useRef(false);
  /** The last press was in a toast: the toaster gives the focus back when that toast goes. */
  const inToast = useRef(false);
  useEffect(() => {
    const note = (e: Event) => {
      inToast.current = e.target instanceof Element && !!e.target.closest("[data-sonner-toast]");
    };
    const events = ["keydown", "pointerdown"];
    for (const type of events) document.addEventListener(type, note, true);
    return () => {
      for (const type of events) document.removeEventListener(type, note, true);
    };
  }, []);
  const byApp = () => moving.current || inToast.current;
  useLayoutEffect(() => {
    const rows = before.current;
    const now = agents.map((a) => a.ref);
    before.current = now;
    const was = focused.current;
    if (was === undefined || now.includes(was)) return;
    focused.current = undefined;
    // Its row left with the focus: the next one's ✕, else the previous one's.
    const at = rows.indexOf(was);
    const next = [...rows.slice(at + 1), ...rows.slice(0, at).reverse()].find((r) =>
      now.includes(r),
    );
    if (next === undefined) return;
    moving.current = true;
    list.current?.querySelectorAll("button")[now.indexOf(next)]?.focus();
    moving.current = false;
  }, [agents]);
  // The last row left with the focus, and this list with it.
  useLayoutEffect(
    () => () => {
      if (focused.current !== undefined) add.current();
    },
    [],
  );
  return (
    <ul
      ref={list}
      aria-label="Agents"
      onFocus={(e) => {
        focused.current = e.target.closest("li")?.dataset.agent;
      }}
      onBlur={() => {
        focused.current = undefined;
      }}
    >
      {agents.map((a) => (
        <AgentRow key={a.ref} project={project} agent={a} focusByApp={byApp} />
      ))}
    </ul>
  );
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
/** " · with 2 sessions and 1 spawned agent", or nothing. */
function along({ sessions, spawned }: ProjectAgent): string {
  const parts = [
    ...(sessions > 0 ? [count(sessions, "session")] : []),
    ...(spawned > 0 ? [count(spawned, "spawned agent")] : []),
  ];
  return parts.length > 0 ? ` · with ${parts.join(" and ")}` : "";
}

function AgentRow({
  project,
  agent,
  focusByApp,
}: {
  project: Project;
  agent: ProjectAgent;
  /** Whether the focus a ✕ gets now was moved there by the app, not by the person. */
  focusByApp: () => boolean;
}) {
  const { ref } = agent;
  const qc = useQueryClient();
  const { running, failed } = useAgentChanges(project.id);
  const live = useAgent(ref);
  const { principal } = usePrincipal(ref);
  const known = useKnownHandle(ref);
  const handle = known ?? "…";
  const name = visibleControls(live?.displayName || principal?.name || `@${handle}`);
  const change = running.get(ref);
  const failure = failed.get(ref);
  const removing = change?.kind === "remove" ? change : undefined;
  return (
    <li data-agent={ref} className="py-1.5">
      <div className="flex min-w-0 items-start gap-2">
        <span className="flex h-7 shrink-0 items-center">
          <AgentAvatar
            agentRef={ref}
            avatarVersion={live?.avatarVersion}
            color={live?.color ?? null}
            size={24}
            status={live?.status}
          />
        </span>
        <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          <p dir="auto" className="font-medium">
            {name}
          </p>
          <p className="text-muted-foreground">
            <span>@{handle}</span>
            {along(agent)}
          </p>
          {agent.host && <FullAccessBadge />}
        </div>
        {removing && (
          <span className="flex h-7 shrink-0 items-center text-xs text-muted-foreground">
            <Elapsed since={removing.since} hideUnderMs={SHOW_TIME_MS} />
          </span>
        )}
        {!project.archived && (
          <Tooltip>
            <TooltipTrigger
              asChild
              onFocus={(e) => {
                // Prevented, the focus doesn't open the tooltip.
                if (focusByApp() || isCoarsePointer()) e.preventDefault();
              }}
            >
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="-mr-1.5 shrink-0 text-muted-foreground"
                aria-label={`Remove @${handle} from ${visibleControls(project.name)}`}
                // It keeps the focus while its change runs, so it is never `disabled`. The toast carries the handle, so
                // it waits for that too.
                aria-disabled={change !== undefined || known === undefined}
                aria-busy={removing !== undefined}
                onClick={() => {
                  if (change || known === undefined) return;
                  void changeAgent(qc, project.id, "remove", { ref, handle: known, name });
                }}
              >
                {removing ? <Spinner /> : <X aria-hidden="true" />}
              </Button>
            </TooltipTrigger>
            <TooltipContent>{agent.host ? REMOVES_ON_HOST : REMOVES}</TooltipContent>
          </Tooltip>
        )}
      </div>
      <div className="[overflow-wrap:anywhere]">
        <InlineOutcome tone={failure?.kind === "remove" ? "error" : undefined} multiline>
          {failure?.kind === "remove" ? failure.text : null}
        </InlineOutcome>
      </div>
    </li>
  );
}

function HowAccessWorks() {
  return (
    <details className="group text-muted-foreground">
      {/* biome-ignore lint/a11y/noStaticElementInteractions: a <summary> is the native disclosure button. */}
      <summary
        onClick={instantOnKeyboard}
        className="inline-flex w-fit cursor-pointer list-none items-center gap-1 rounded-md pointer-coarse:min-h-10 [&::-webkit-details-marker]:hidden"
      >
        <ChevronRight
          aria-hidden="true"
          className="size-4 shrink-0 transition-transform duration-150 ease-(--ease-out) group-open:rotate-90 motion-reduce:transition-none"
        />
        How access works
      </summary>
      <div className="mt-1 grid gap-1">
        {HOW_ACCESS_WORKS.map((line) => (
          <p key={line}>{line}</p>
        ))}
      </div>
    </details>
  );
}
