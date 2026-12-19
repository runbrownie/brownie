import { ZodError } from "zod";

/** The most row ids remembered per process; the oldest is forgotten first. */
export const MAX_REMEMBERED = 10_000;

/** Where `event.unreadable` is logged (a Fastify logger fits). */
export type UnreadableLog = { warn: (obj: object, msg: string) => void };

/** A short reason for the log: a parse error's first three issues (path and message), else the error's message. */
export const unreadableReason = (err: unknown): string => {
  if (err instanceof ZodError)
    return err.issues
      .slice(0, 3)
      .map((i) => `${i.path.map(String).join(".") || "(root)"}: ${i.message}`)
      .join("; ");
  return err instanceof Error ? err.message : String(err);
};

/**
 * A stored row that no longer parses against the shared schema (a value removed since; there is no data migration)
 * is left out of the page. This logs it once per row id per process, from a bounded in-memory set.
 */
export class UnreadableRows {
  /** Insertion-ordered, so the first entry is the oldest. */
  private readonly seen = new Set<string>();

  constructor(private readonly log?: UnreadableLog) {}

  note(table: "session_events" | "messages", id: string, err: unknown): void {
    const key = `${table}:${id}`;
    if (this.seen.has(key)) return;
    if (this.seen.size >= MAX_REMEMBERED) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    this.seen.add(key);
    this.log?.warn({ table, id, reason: unreadableReason(err) }, "event.unreadable");
  }
}
