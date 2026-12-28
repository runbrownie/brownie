import { useEffect, useState } from "react";
import { useDocumentVisible } from "@/hooks/use-document-visible";

/** Whole seconds as m:ss, for an elapsed time and the idle countdown: "0:42", "1:05". */
export function minSec(seconds: number): string {
  const s = Math.max(0, seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** A long operation's elapsed time shows from 10 s (DESIGN: Long operations; design 4). */
export const ELAPSED_FROM_MS = 10_000;

/** The clock, re-read every `every` ms while given (null: read once). */
export function useNow(every: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (every === null) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), every);
    return () => clearInterval(id);
  }, [every]);
  return now;
}

/** The local midnight that starts the day holding `ms`. */
export function startOfLocalDay(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/**
 * Today, as the start of the local day: it changes at local midnight (one timeout, re-armed) and is re-read when the tab
 * becomes visible again, since a sleeping laptop's timer drifts. Within a day it never changes, so nothing re-renders.
 * For labels relative to today (Chat day dividers, #352), which must never go stale.
 */
export function useLocalDay(): number {
  const visible = useDocumentVisible();
  const [day, setDay] = useState(() => startOfLocalDay(Date.now()));
  useEffect(() => {
    if (!visible) return;
    let timer: ReturnType<typeof setTimeout>;
    const arm = () => {
      const today = startOfLocalDay(Date.now());
      setDay(today);
      const d = new Date(today);
      const next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
      timer = setTimeout(arm, next - Date.now());
    };
    arm();
    return () => clearTimeout(timer);
  }, [visible]);
  return day;
}
