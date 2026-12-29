import { useEffect, useState } from "react";
import { Spinner } from "@/components/ui/spinner";

const AFTER_MS = 200;

/** The spinner beside a pending word, only once the wait has taken 200 ms, so a quick one never flashes it (each mount
 *  starts its own wait). */
export function DelayedSpinner({ className }: { className?: string }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setSlow(true), AFTER_MS);
    return () => clearTimeout(t);
  }, []);
  return slow ? <Spinner size="text" className={className} /> : null;
}
