import { createHash } from "node:crypto";
import { type Db, schema } from "@brownie/db";
import {
  type Actor,
  customTeamName,
  patchTeamSettingsSchema,
  readTeamSettingsValues,
  type TeamSettingsValues,
} from "@brownie/shared";
import { and, eq, sql } from "drizzle-orm";
import type { OrgActionsPort } from "../chief-of-staff/org-actions.ts";
import { ApiError } from "../errors.ts";
import { UNKNOWN_RUNNER } from "../runners/registry.ts";

export type { TeamSettingsValues };

type Current = TeamSettingsValues & {
  updatedAt: Date | null;
  /** The principal (a human or an agent) that made the last change. */
  updatedBy: string | null;
  /** The team icon's hash (spec §4.4), null for the default. The icon bytes are never held here. */
  iconHash: string | null;
};
type Listener = (prev: TeamSettingsValues, next: TeamSettingsValues) => void;
type Log = { error: (obj: object, msg: string) => void };

const ROW_ID = 1;
/**
 * The columns every read and write of the row returns: never the icon bytes (spec §4.4, A18), which only the icon
 * routes read (`iconBytes`). Never `select()` the whole row.
 */
const COLUMNS = {
  settings: schema.teamSettings.settings,
  updatedAt: schema.teamSettings.updatedAt,
  updatedBy: schema.teamSettings.updatedBy,
  iconHash: schema.teamSettings.iconHash,
  serverId: schema.teamSettings.serverId,
};
type Row = {
  settings: Partial<TeamSettingsValues>;
  updatedAt: Date | null;
  updatedBy: string | null;
  iconHash: string | null;
  serverId: string;
};
/** The stored object read per key: a missing or invalid key reads as its default. */
const fromRow = (r: Row): Current => ({
  ...readTeamSettingsValues(r.settings),
  updatedAt: r.updatedAt,
  updatedBy: r.updatedBy,
  iconHash: r.iconHash,
});
const values = ({
  updatedAt: _at,
  updatedBy: _by,
  iconHash: _icon,
  ...v
}: Current): TeamSettingsValues => v;

/** The first six hex characters of a server id: its short form in container and folder names. */
export const sid6 = (id: string): string => id.replaceAll("-", "").slice(0, 6);

/** The icons' hash: the first 16 hex characters of sha256(icon ‖ maskable), their URL and ETag (spec §4.4). */
export const iconHashOf = (icon: Buffer, maskable: Buffer): string =>
  createHash("sha256").update(icon).update(maskable).digest("hex").slice(0, 16);

/**
 * A settings body as a patch, for the Settings page and the Chief of Staff's tool alike: every rejection is
 * `invalid_settings` (strict: a key is never ignored), with the first issue's sentence as its message. An absent key is
 * left alone.
 */
export function parseTeamSettingsPatch(body: unknown): Partial<TeamSettingsValues> {
  const r = patchTeamSettingsSchema.safeParse(body ?? {});
  if (!r.success) {
    const fields: Record<string, string> = {};
    for (const issue of r.error.issues) {
      const field = issue.path[0] ?? (issue.code === "unrecognized_keys" ? issue.keys[0] : "");
      if (field !== undefined && field !== "" && !(String(field) in fields)) {
        fields[String(field)] = issue.message;
      }
    }
    throw new ApiError(400, "invalid_settings", r.error.issues[0]?.message ?? "Invalid settings.", {
      fields,
    });
  }
  return Object.fromEntries(
    Object.entries(r.data).filter(([, v]) => v !== undefined),
  ) as Partial<TeamSettingsValues>;
}

/**
 * The runner new agents start on must exist on this server (runners spec §6.3): an unknown `defaultRunner` is
 * `invalid_settings`, for the Settings page and the Chief of Staff's tool alike.
 */
export function assertKnownDefaultRunner(
  patch: Partial<TeamSettingsValues>,
  runners: { get(name: string): unknown },
): void {
  if (patch.defaultRunner === undefined || runners.get(patch.defaultRunner)) return;
  const message = UNKNOWN_RUNNER(patch.defaultRunner);
  throw new ApiError(400, "invalid_settings", message, { fields: { defaultRunner: message } });
}

/**
 * S10 §8.1–8.2: the single `team_settings` row, loaded at boot with an in-memory copy (one process, ADR 0013).
 * Consumers take the getters, never a value, so an update reaches them on their next read.
 */
export class TeamSettings {
  private listeners: Listener[] = [];

  private constructor(
    private readonly db: Db,
    private current: Current,
    private readonly id: string,
    private readonly log: Log,
    private readonly actions?: () => OrgActionsPort,
  ) {}

  /** `actions`: records an actor's change (spec §6.2); lazy, as it is built after the settings load. */
  static async load(
    db: Db,
    log: Log = console,
    actions?: () => OrgActionsPort,
  ): Promise<TeamSettings> {
    const [row] = await db
      .select(COLUMNS)
      .from(schema.teamSettings)
      .where(eq(schema.teamSettings.id, ROW_ID));
    if (!row) throw new Error("team_settings has no row; run the migrations");
    return new TeamSettings(db, fromRow(row), row.serverId, log, actions);
  }

  /** This server's id: generated with the row, never changed, so it is read once. */
  async serverId(): Promise<string> {
    return this.id;
  }

  get(): Current {
    return { ...this.current };
  }

  readonly warmWindowMinutes = (): number => this.current.warmWindowMinutes;

  /** The team's name when it isn't the default, else null. */
  readonly customName = (): string | null => customTeamName(this.current.name);

  /** Loop guard (I8 §6.1): the per-direction message count that trips a hold. */
  readonly loopGuardMessages = (): number => this.current.loopGuardMessages;
  /** Loop guard window; stored in minutes, read in milliseconds. */
  readonly loopGuardWindowMs = (): number => this.current.loopGuardWindowMinutes * 60_000;

  /**
   * Merges the patch into the stored object (one statement, so concurrent patches of different keys both land); a key
   * given as `undefined` is removed. Then swaps the copy (from what the row now holds), then calls the listeners. A
   * listener that throws is logged and never fails the update: the row and the copy have already changed. Returns the
   * keys whose value changed, with the values before and after this statement.
   */
  async update(
    patch: Partial<TeamSettingsValues>,
    /** The editor's principal id: a human's user id, or the agent's id. */
    principalId: string,
    /** The editor as an actor, for the action record (spec §6.2; a human's records nothing). */
    actor: Actor,
  ): Promise<{
    changed: (keyof TeamSettingsValues)[];
    before: TeamSettingsValues;
    after: TeamSettingsValues;
  }> {
    const cleared = Object.keys(patch).filter(
      (k) => patch[k as keyof TeamSettingsValues] === undefined,
    );
    const base = cleared.length
      ? sql`(${schema.teamSettings.settings} - array[${sql.join(
          cleared.map((k) => sql`${k}`),
          sql`, `,
        )}]::text[])`
      : sql`${schema.teamSettings.settings}`;
    const [row] = await this.db
      .update(schema.teamSettings)
      .set({
        settings: sql`${base} || ${JSON.stringify(patch)}::jsonb`,
        updatedAt: new Date(),
        updatedBy: principalId,
      })
      .where(eq(schema.teamSettings.id, ROW_ID))
      .returning(COLUMNS);
    const { prev, next } = this.swap(row);
    const keys = new Set([...Object.keys(prev), ...Object.keys(next)]) as Set<
      keyof TeamSettingsValues
    >;
    const changed = [...keys].filter((k) => prev[k] !== next[k]);
    if (changed.length)
      await this.actions?.().emit(actor, {
        verb: "settings_changed",
        subjectKind: "settings",
        subject: "team",
      });
    return { changed, before: prev, after: next };
  }

  /**
   * Stores the team icon pair and its hash (spec §4.4), then swaps the copy and tells the listeners like `update`. The
   * caller has checked the images. Returns the hash.
   */
  async setIcon(
    icon: Buffer,
    maskable: Buffer,
    principalId: string,
    actor: Actor,
  ): Promise<string> {
    const iconHash = iconHashOf(icon, maskable);
    await this.writeIcon({ iconPng: icon, maskablePng: maskable, iconHash }, principalId, actor);
    return iconHash;
  }

  /** Resets the team icon to the default (spec §4.4), like `setIcon`. */
  async clearIcon(principalId: string, actor: Actor): Promise<void> {
    await this.writeIcon({ iconPng: null, maskablePng: null, iconHash: null }, principalId, actor);
  }

  /**
   * One stored image of the current icon, when `hash` is still the current one; null for a stale or unknown hash or
   * no icon. The only read of the bytes.
   */
  async iconBytes(kind: "icon" | "maskable", hash: string): Promise<Buffer | null> {
    const col = kind === "icon" ? schema.teamSettings.iconPng : schema.teamSettings.maskablePng;
    const [row] = await this.db
      .select({ png: col })
      .from(schema.teamSettings)
      .where(and(eq(schema.teamSettings.id, ROW_ID), eq(schema.teamSettings.iconHash, hash)));
    return row?.png ?? null;
  }

  private async writeIcon(
    icon: { iconPng: Buffer | null; maskablePng: Buffer | null; iconHash: string | null },
    principalId: string,
    actor: Actor,
  ): Promise<void> {
    const [row] = await this.db
      .update(schema.teamSettings)
      .set({ ...icon, updatedAt: new Date(), updatedBy: principalId })
      .where(eq(schema.teamSettings.id, ROW_ID))
      .returning(COLUMNS);
    this.swap(row);
    await this.actions?.().emit(actor, {
      verb: "settings_changed",
      subjectKind: "settings",
      subject: "team",
    });
  }

  /** Swaps the copy for what the row now holds, then calls the listeners (one that throws is logged, never fatal). */
  private swap(row: Row | undefined): { prev: TeamSettingsValues; next: TeamSettingsValues } {
    if (!row) throw new Error("team_settings has no row; run the migrations");
    const prev = values(this.current);
    this.current = fromRow(row);
    const next = values(this.current);
    for (const fn of this.listeners) {
      try {
        fn(prev, next);
      } catch (err) {
        this.log.error({ err }, "a team settings listener failed");
      }
    }
    return { prev, next };
  }

  onChange(fn: Listener): void {
    this.listeners.push(fn);
  }
}
