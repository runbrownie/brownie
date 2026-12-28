import type { ReactNode, Ref } from "react";
import { useEffect, useId, useState } from "react";
import { StatusMark } from "@/components/agent-avatar";
import { DelayedSpinner } from "@/components/delayed-spinner";
import { HumanAvatar } from "@/components/human-avatar";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Drawer,
  DrawerBody,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
} from "@/components/ui/drawer";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Spinner } from "@/components/ui/spinner";
import { formatTime } from "@/features/session/format";
import { useIsMobile } from "@/hooks/use-mobile";
import { useMedia } from "@/lib/breakpoints";
import { ELAPSED_FROM_MS, minSec, useNow } from "./clock";
import { handBackId, keysHintId } from "./desktop-input";
import { KeyboardToggle } from "./keyboard-toggle";
import { PasteButton, PasteProvider } from "./paste-button";
import { PasteRow } from "./paste-row";
import { useStartingText } from "./starting";
import { useLiveTasks } from "./stop-confirm";
import {
  agentName,
  isLive,
  onLocalClock,
  useViewport,
  type ViewportState,
} from "./viewport-context";
import { ZoomToggle } from "./zoom-toggle";

/** A takeover held at `pausing` by the agent's background tasks (designer's copy, spec §8.2): the
 *  driver reads "Pausing <agent>… its background work is still running", viewers "<name> is taking over
 *  · <agent>'s background work is still running". */
export const PAUSING_FOR_TASKS = "background work is still running";

/** A Stop and take over is stopping the agent's background work (designer's copy, spec §8.2): the
 *  driver reads "Pausing <agent>… stopping its background work", viewers "<name> is taking over ·
 *  stopping <agent>'s background work". */
export const STOPPING_TASKS = {
  driver: (agent: string) => `Pausing ${agent}… stopping its background work`,
  viewer: (name: string, agent: string) =>
    `${name} is taking over · stopping ${agent}'s background work`,
};

/** What a takeover waits for while `pausing`, after "Pausing <agent>…" (design 4). */
export const PAUSING_REASON: Record<NonNullable<ViewportState["pausingFor"]>, string> = {
  turn: "stopping its turn",
  compaction: "waiting for its compaction to finish",
  start: "waiting for it to start",
  stop: "waiting for it to stop",
  tasks: `its ${PAUSING_FOR_TASKS}`,
};

/** The idle countdown starts 60 s before the hand-back (design 8). */
const COUNTDOWN_MS = 60_000;

/** Take over, held in its slot while someone else has the browser: focusable, `aria-disabled`, and the
 *  line saying why is its description. Pressing it does nothing; there is never a force option. */
function HeldTakeOver({ reason }: { reason: string }) {
  return (
    <Button aria-disabled="true" aria-describedby={reason}>
      Take over
    </Button>
  );
}

/** A status line led by a glyph (the paused bars, the spinner, a person's avatar): the glyph sits in a
 *  box one line tall, beside the first line of the text, never on a line of its own when the text wraps
 *  (as QuietLine). `wide` is the 20px avatar's box; the others are 12px. The text column may hold more
 *  than one line (the driver's watchers and hint), all on the same text edge. */
function Lead({
  glyph,
  wide = false,
  children,
}: {
  glyph: ReactNode;
  wide?: boolean;
  children: ReactNode;
}) {
  return (
    <span className="flex min-w-0 items-start gap-1.5">
      <span
        aria-hidden="true"
        className={`flex h-[1lh] shrink-0 items-center justify-center ${wide ? "w-5" : "w-3"}`}
      >
        {glyph}
      </span>
      <span className="flex min-w-0 flex-col items-start">{children}</span>
    </span>
  );
}

/** The status side of the strip: one line, wrapping on a phone. There its basis is its own width, so a
 *  status that doesn't fit beside the actions takes a row of its own and the actions wrap under it,
 *  never squeezing the text into a column (from 640px it shares the row and wraps inside). */
function Status({ children }: { children?: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 text-sm max-sm:basis-auto">
      {children}
    </div>
  );
}

/** The primary slot: it keeps its width across states, so the button never moves (design 10). On a
 *  phone it fills what its row leaves (its own row once the status wrapped), its buttons at the end;
 *  never wider than the row: its buttons wrap instead. */
function Primary({ children }: { children?: ReactNode }) {
  return (
    <div
      data-strip-primary=""
      className="flex max-w-full min-w-28 shrink-0 flex-wrap justify-end gap-2 max-sm:grow"
    >
      {children}
    </div>
  );
}

/** Watching: the browser's state as a word ("Live" with a still 6px signal dot, never pulsing; else the
 *  frame's state, browser spec §8.3), and Take over. Take over is pressable while the browser is awake,
 *  sleeping (it starts it: P11), starting or unreachable; held while the socket hasn't heard, gave up, or
 *  the setup can't run the browser. When the agent's live summary already lists background work, Take
 *  over opens the Stop confirm directly (`onStop`); the server's `background_work` refusal stays the
 *  guard. Right after a `stop_failed` (its notice still showing) it reads Stop and take over…: the stop
 *  can be tried again (designer). */
export function StripWatching({ onStop }: { onStop(): void }) {
  const { state, actions, meta } = useViewport();
  const tasks = useLiveTasks(meta.agent.ref);
  const described = useId();
  const retry = tasks.length > 0 && state.notice?.kind === "stop_failed";
  const label = retry ? "Stop and take over…" : "Take over";
  const why = takeOverNote(state);
  return (
    <>
      <Status>
        <WatchingWord />
        {why && (
          <span id={described} className="sr-only">
            {why.text}
          </span>
        )}
      </Status>
      <Primary>
        {why?.held ? (
          <Button aria-disabled="true" aria-describedby={described}>
            {label}
          </Button>
        ) : (
          <Button
            aria-describedby={why ? described : undefined}
            onClick={() => (tasks.length > 0 ? onStop() : actions.takeOver())}
          >
            {label}
          </Button>
        )}
      </Primary>
    </>
  );
}

/** What describes Take over while watching: why it is held, or (sleeping) that it starts the browser. */
function takeOverNote(state: ViewportState): { text: string; held: boolean } | null {
  if (state.gaveUp) return { text: "The browser isn't connected", held: true };
  switch (state.browser.state) {
    case "connecting":
    case "reconnecting":
      return { text: "The browser isn't connected", held: true };
    case "unsupported":
      return { text: "Can't start the browser on this setup", held: true };
    case "sleeping":
      return { text: "Starts the browser", held: false };
    default:
      return null;
  }
}

/** The watching strip's word: "Live" with the dot, else the browser's state as the frame says it. */
function WatchingWord() {
  const { state } = useViewport();
  if (state.gaveUp) return <span className="text-muted-foreground">Not live</span>;
  if (state.browser.state === "awake")
    return (
      <span className="inline-flex items-center gap-1.5">
        <span aria-hidden="true" className="size-1.5 rounded-full bg-signal" />
        Live
      </span>
    );
  return <span className="text-muted-foreground">{NOT_LIVE[state.browser.state]}</span>;
}

/** The watching strip's muted word for a browser that isn't live. */
const NOT_LIVE: Record<Exclude<ViewportState["browser"]["state"], "awake">, string> = {
  unreachable: "Not live",
  connecting: "Connecting…",
  reconnecting: "Reconnecting…",
  sleeping: "Sleeping",
  starting: "Starting…",
  unsupported: "Unavailable",
};

/** Someone else has the browser: Take over stays in its slot, held. The duration is settled (minutes,
 *  not a ticking clock). */
export function StripOtherDriver({ driver }: { driver: NonNullable<ViewportState["driver"]> }) {
  const id = useId();
  const now = useNow(30_000);
  const minutes = Math.max(1, Math.floor((now - Date.parse(driver.since)) / 60_000));
  return (
    <>
      <Status>
        <Lead glyph={<HumanAvatar name={driver.name} />} wide>
          <span id={id}>{`${driver.name} has the browser · ${minutes} min`}</span>
        </Lead>
      </Status>
      <Primary>
        <HeldTakeOver reason={id} />
      </Primary>
    </>
  );
}

/** Someone else is taking over. Waiting on the agent's background work, or stopping it (the server's
 *  `stopping`), there is nothing to press (designer); otherwise Take over stays in its slot, held. */
export function StripOtherPausing({
  driver,
  pausingFor,
}: {
  driver: NonNullable<ViewportState["driver"]>;
  pausingFor: ViewportState["pausingFor"];
}) {
  const { state, meta } = useViewport();
  const id = useId();
  const name = agentName(meta.agent);
  const tasks = pausingFor === "tasks";
  const stopping = state.stopping === true;
  return (
    <>
      <Status>
        <Lead glyph={<HumanAvatar name={driver.name} />} wide>
          <span id={id}>
            {stopping
              ? STOPPING_TASKS.viewer(driver.name, name)
              : tasks
                ? `${driver.name} is taking over · ${name}'s ${PAUSING_FOR_TASKS}`
                : `${driver.name} is taking over · pausing ${name}…`}
          </span>
        </Lead>
      </Status>
      <Primary>{!tasks && !stopping && <HeldTakeOver reason={id} />}</Primary>
    </>
  );
}

/** Someone else's Take over is starting the browser (browser spec §8.3): their avatar, "<name> is taking
 *  over · starting the browser", and Take over held in its slot. */
export function StripOtherStarting({ driver }: { driver: NonNullable<ViewportState["driver"]> }) {
  const id = useId();
  return (
    <>
      <Status>
        <Lead glyph={<HumanAvatar name={driver.name} />} wide>
          <span id={id}>{`${driver.name} is taking over · starting the browser`}</span>
        </Lead>
      </Status>
      <Primary>
        <HeldTakeOver reason={id} />
      </Primary>
    </>
  );
}

/** This window's Take over is starting the browser (browser spec §8.3, P11), in the pausing state's slot:
 *  "Starting the browser…" (or the image's download) with its elapsed time, and Cancel, which hands back
 *  (→ `cancelled`): a start held by an image pull must never trap the person. */
export function StripStarting({ since, onCancel }: { since?: string; onCancel(): void }) {
  const { words, time } = useStartingText(since);
  return (
    <>
      <Status>
        <Lead glyph={<DelayedSpinner className="size-3" />}>
          <span>{`${words}${time}`}</span>
        </Lead>
      </Status>
      <Primary>
        <Button variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </Primary>
    </>
  );
}

/** This person drives in another window: Drive here moves the drive to this one (design 5). */
export function StripDriveHere() {
  const { actions } = useViewport();
  return (
    <>
      <Status>
        <span>You have the browser in another window</span>
      </Status>
      <Primary>
        <Button onClick={() => actions.takeOver()}>Drive here</Button>
      </Primary>
    </>
  );
}

/** Pausing: what the takeover waits for, the elapsed time after 10 s, and Cancel (design 4). Held by
 *  the agent's background work (`tasks`), the primary slot offers Stop and take over… (designer) while
 *  the live summary lists a task; it opens the Stop confirm (`onStop`). While the stop is under way
 *  (`stopping`: the server's flag, or this window's confirm before it arrives) the line says so, and
 *  the button's place stays, empty, so Cancel doesn't move. */
export function StripPausing({
  since,
  stopping,
  onStop,
  onCancel,
}: {
  /** When the takeover began (the first Take over), for the elapsed time. */
  since: string;
  stopping: boolean;
  onStop(): void;
  onCancel(): void;
}) {
  const { state, meta } = useViewport();
  const tasks = useLiveTasks(meta.agent.ref);
  const stoppable = state.pausingFor === "tasks" && !stopping && tasks.length > 0;
  const now = useNow(1_000);
  const elapsed = now - Date.parse(since);
  const name = agentName(meta.agent);
  const reason = state.pausingFor ? ` ${PAUSING_REASON[state.pausingFor]}` : "";
  const time = elapsed >= ELAPSED_FROM_MS ? ` · ${minSec(Math.floor(elapsed / 1000))}` : "";
  const line = stopping ? STOPPING_TASKS.driver(name) : `Pausing ${name}…${reason}`;
  return (
    <>
      <Status>
        <Lead glyph={<Spinner size="text" className="size-3" />}>
          <span>{`${line}${time}`}</span>
        </Lead>
      </Status>
      <Primary>
        {stoppable && <Button onClick={onStop}>Stop and take over…</Button>}
        {stopping && (
          <span
            aria-hidden="true"
            data-strip-placeholder=""
            // On a phone the actions have their own row, end-aligned: Cancel stays put without it.
            className={buttonVariants({ className: "invisible max-sm:hidden" })}
          >
            Stop and take over…
          </span>
        )}
        <Button variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </Primary>
    </>
  );
}

/** Driving: the paused banner (of-cpo), who else watches, the idle countdown when it runs, and Hand back.
 *  On a touch screen Zoom, Keyboard and Paste sit before Hand back (spec §8.3, amendment E; browser spec
 *  §8.6), and Paste's fallback row expands the strip under them; Keep the browser joins the buttons
 *  while the countdown runs. */
export function StripDriving({
  onHandBack,
  handBackRef,
}: {
  onHandBack(): void;
  handBackRef: Ref<HTMLButtonElement>;
}) {
  const { state, actions, meta } = useViewport();
  const name = agentName(meta.agent);
  const touch = useMedia("(pointer: coarse)");
  const countdown = useIdleCountdown(state.idleAt && onLocalClock(state.idleAt, state.skew));
  const watchers = state.viewers.count > 0;
  const live = isLive(state);
  return (
    <PasteProvider>
      <Status>
        <Lead glyph={<StatusMark status="paused" size={12} />}>
          <span>{`${name} is paused while you have the browser. Messages to it wait until you hand back.`}</span>
          {(watchers || countdown.left !== null || live) && (
            <span className="flex flex-wrap items-center gap-x-2">
              {watchers && <Watchers names={state.viewers.names} count={state.viewers.count} />}
              {countdown.left !== null && (
                <span className="tabular-nums">{`Handing back in ${minSec(Math.ceil(countdown.left / 1000))} without input`}</span>
              )}
              {/* Desktop only: a phone types through the Keyboard toggle. With no source there is
                  nothing to type into. */}
              {live && <KeysHint />}
            </span>
          )}
        </Lead>
        {/* The frame's description: what its keys do, whatever the hint shows. */}
        <span id={keysHintId(meta.agent.ref)} className="sr-only">
          {KEYS_HINT}
        </span>
        {/* Mounted (empty) once the server sets an idle time, so the line is announced even when it
            arrives inside the last minute. */}
        {state.idleAt && (
          <span role="status" className="sr-only">
            {countdown.started ? "Handing back in 1 minute without input" : ""}
          </span>
        )}
      </Status>
      <Primary>
        {/* Two groups, so on a phone that can't fit them in one row Keep the browser wraps with Hand
            back, never Hand back alone. With no source the group's buttons go (Hand back stays the action);
            the group stays mounted, empty, so the Keyboard toggle can put the keyboard away. */}
        {touch && (
          <span className="flex gap-2 empty:hidden">
            <ZoomToggle />
            <KeyboardToggle />
            <PasteButton />
          </span>
        )}
        <span className="flex gap-2">
          {countdown.left !== null && (
            <Button variant="ghost" onClick={() => actions.keepalive()}>
              Keep the browser
            </Button>
          )}
          <Button id={handBackId(meta.agent.ref)} ref={handBackRef} onClick={onHandBack}>
            Hand back
          </Button>
        </span>
      </Primary>
      {touch && <PasteRow />}
    </PasteProvider>
  );
}

const KEYS_HINT = "Typing goes to the browser · F6 to leave";

/** Whether focus is inside the frame's box right now, following focus as it moves. */
function useFrameFocused(): boolean {
  const { meta } = useViewport();
  const { boxRef } = meta;
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    const read = () => setFocused(boxRef.current?.contains(document.activeElement) === true);
    read();
    document.addEventListener("focusin", read);
    document.addEventListener("focusout", read);
    return () => {
      document.removeEventListener("focusin", read);
      document.removeEventListener("focusout", read);
    };
  }, [boxRef]);
  return focused;
}

/** The desktop typing hint: what the keys do while the frame has focus, how to give it focus while it
 *  hasn't (design: the focus ring is the only "keys go here" cue, so the hint never claims it). */
function KeysHint() {
  const focused = useFrameFocused();
  return (
    <span className="text-[0.8125rem] text-muted-foreground pointer-coarse:hidden">
      {focused ? KEYS_HINT : "Click the page to type"}
    </span>
  );
}

/** "N others watching" (distinct humans other than the driver), nothing at 0; the names on press: a
 *  popover from md, a bottom drawer below (DESIGN.md → Overlays). Its text lines up with the banner's. */
function Watchers({ count, names }: { count: number; names: string[] }) {
  const mobile = useIsMobile();
  const [open, setOpen] = useState(false);
  const label = count === 1 ? "1 other watching" : `${count} others watching`;
  const list = (
    <ul className="grid gap-2">
      {names.map((n) => (
        <li key={n} className="flex min-w-0 items-center gap-2">
          <HumanAvatar name={n} size={16} />
          <span className="min-w-0 [overflow-wrap:anywhere]">{n}</span>
        </li>
      ))}
    </ul>
  );
  const trigger = (
    <Button
      variant="ghost"
      size="sm"
      aria-haspopup="dialog"
      aria-expanded={open}
      onClick={mobile ? () => setOpen(true) : undefined}
      className="-ml-2.5 font-normal text-muted-foreground"
    >
      {label}
    </Button>
  );
  if (mobile)
    return (
      <>
        {trigger}
        <Drawer open={open} onOpenChange={setOpen}>
          <DrawerContent aria-describedby={undefined}>
            <DrawerHeader>
              <DrawerTitle>{label}</DrawerTitle>
            </DrawerHeader>
            <DrawerBody>{list}</DrawerBody>
          </DrawerContent>
        </Drawer>
      </>
    );
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent aria-label={label} className="w-auto text-sm">
        {list}
      </PopoverContent>
    </Popover>
  );
}

/** The idle hand-back's countdown (design 8, amendment F): `started` from 60 s before `idleAt` (one
 *  timeout waits for the mark; only then does the clock tick), and `left` (ms) while it runs. */
function useIdleCountdown(idleAt: string | undefined): {
  started: boolean;
  left: number | null;
} {
  const end = idleAt ? Date.parse(idleAt) : null;
  const [startedFor, setStartedFor] = useState<number | null>(null);
  useEffect(() => {
    if (end === null) return;
    const wait = end - COUNTDOWN_MS - Date.now();
    if (wait <= 0) {
      setStartedFor(end);
      return;
    }
    const t = setTimeout(() => setStartedFor(end), wait);
    return () => clearTimeout(t);
  }, [end]);
  const started = end !== null && startedFor === end;
  const now = useNow(started ? 1_000 : null);
  const left = end !== null && started ? end - now : 0;
  return { started, left: left > 0 ? left : null };
}

/** Grace: the driver's connection dropped, and the browser is theirs until the server's clock time
 *  (design 11). `holder` "you" is this window's own dropped drive: until the server's `graceUntil`
 *  arrives it says only that it reconnects, never a guessed time. */
export function StripGrace({
  holder,
  until,
}: {
  holder: "you" | { name: string };
  until?: string;
}) {
  const id = useId();
  const time = until ? formatTime(until) : null;
  return (
    <>
      <Status>
        {holder !== "you" ? (
          <Lead glyph={<HumanAvatar name={holder.name} />} wide>
            <span id={id}>
              {`${holder.name}'s connection dropped. ${time ? `Handing back at ${time} unless they return.` : "Handing back unless they return."}`}
            </span>
          </Lead>
        ) : (
          // The clock time only once the server's `graceUntil` arrives: never a time guessed here.
          <span id={id}>
            {time
              ? `Connection lost. Reconnecting… You keep the browser until ${time}.`
              : "Connection lost. Reconnecting…"}
          </span>
        )}
      </Status>
      {/* The slot stays: Take over held for a viewer; empty while this window reconnects. */}
      <Primary>{holder !== "you" && <HeldTakeOver reason={id} />}</Primary>
    </>
  );
}
