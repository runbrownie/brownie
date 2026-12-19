/** The most row ids remembered per process; the oldest is forgotten first. */
const MAX_REMEMBERED = 1000;

/** Where `event.unreadable` is logged (a Fastify logger fits). */
export type UnreadableLog = { warn: (obj: object, msg: string) => void };

/**
 * A stored row that no longer parses against the shared schema (a value removed since; there is no data migration)
 * is left out of the page. This logs it once per row id per process, from a bounded in-memory set.
 */
export class UnreadableRows {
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
    this.log?.warn({ table, id, err }, "event.unreadable");
  }
}
