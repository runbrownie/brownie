import type {
  HarnessId,
  KitYaml,
  ProfileIndexed,
  ProfileIssue,
  TeamSettingsValues,
} from "@brownie/shared";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  customType,
  integer,
  jsonb,
  pgTable,
  real,
  smallint,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { users } from "./auth.ts";
import { principals } from "./principals.ts";

const bytea = customType<{ data: Buffer }>({ dataType: () => "bytea" });
const ts = (n: string) => timestamp(n, { withTimezone: true });

export const profiles = pgTable("profiles", {
  name: text("name").primaryKey(),
  /** The parsed profile.yaml plus `bundledSkills`: the real folder names under `skills/`. Null when it did not parse. */
  config: jsonb("config").$type<ProfileIndexed>(),
  issues: jsonb("issues").$type<ProfileIssue[]>().notNull().default([]),
  valid: boolean("valid").notNull().default(false),
  updatedAt: ts("updated_at")
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export const kits = pgTable("kits", {
  name: text("name").primaryKey(),
  /** The parsed kit.yaml. Null when it did not parse. */
  config: jsonb("config").$type<KitYaml>(),
  issues: jsonb("issues").$type<ProfileIssue[]>().notNull().default([]),
  valid: boolean("valid").notNull().default(false),
  updatedAt: ts("updated_at")
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export const credentials = pgTable(
  "credentials",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull().unique(),
    harness: text("harness").notNull().$type<HarnessId>(),
    kind: text("kind").notNull().$type<"oauth_token" | "api_key" | "chatgpt" | "google">(),
    // Null only for a ChatGPT or Google sign-in: its tokens live in the account's auth.json, never in the database.
    valueEnc: bytea("value_enc"),
    // The ChatGPT or Google account id (the folder name of its sign-in files); null for every other kind.
    accountKey: text("account_key"),
    lastVerifiedAt: ts("last_verified_at"),
    // I3: when a Sign in with Claude token stops working, when the expiry notice went out, when Claude last rejected it.
    expiresAt: ts("expires_at"),
    expiryNotifiedAt: ts("expiry_notified_at"),
    rejectedAt: ts("rejected_at"),
    lastError: text("last_error"),
    // Bumped by every replace: a process stamps the value it launched with, and a rate-limit event from a process
    // on an older generation is ignored (it is about the old value's account).
    generation: integer("generation").notNull().default(0),
    rateLimitedUntil: ts("rate_limited_until"),
    rateLimitExact: boolean("rate_limit_exact").notNull().default(true),
    // Latest rate-limit status Claude reported for this credential; overwritten on each event (no history).
    rlStatus: text("rl_status").$type<"allowed" | "allowed_warning" | "rejected">(),
    rlType: text("rl_type"),
    rlUtilization: real("rl_utilization"),
    rlResetsAt: ts("rl_resets_at"),
    rlObservedAt: ts("rl_observed_at"),
    // The human who added it (the REST route or a sign-in): onboarding preselects their newest. Null when the adder was deleted.
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    check("credentials_rl_status", sql`${t.rlStatus} IN ('allowed','allowed_warning','rejected')`),
    // One clause per harness (spec §17.3): the kinds each harness takes.
    check(
      "credentials_harness_kind",
      sql`(${t.harness} = 'claude' AND ${t.kind} IN ('oauth_token','api_key')) OR (${t.harness} = 'codex' AND ${t.kind} IN ('api_key','chatgpt')) OR (${t.harness} = 'antigravity' AND ${t.kind} IN ('api_key','google'))`,
    ),
    check(
      "credentials_value_enc",
      sql`${t.valueEnc} IS NOT NULL OR ${t.kind} IN ('chatgpt','google')`,
    ),
    // A ChatGPT sign-in is its account's file: it has an account key and never a stored value.
    check(
      "credentials_chatgpt_shape",
      sql`${t.kind} <> 'chatgpt' OR (${t.accountKey} IS NOT NULL AND ${t.valueEnc} IS NULL)`,
    ),
    // A Google sign-in is its account's files: it has an account key and never a stored value.
    check(
      "credentials_google_shape",
      sql`${t.kind} <> 'google' OR (${t.accountKey} IS NOT NULL AND ${t.valueEnc} IS NULL)`,
    ),
    unique("credentials_harness_account_key").on(t.harness, t.accountKey),
  ],
);

export const secrets = pgTable("secrets", {
  id: text("id").primaryKey(),
  key: text("key").notNull().unique(),
  displayName: text("display_name").notNull(),
  valueEnc: bytea("value_enc").notNull(),
  /** Chief of Staff spec §9.2: the human whose form answer created the secret or last replaced its value. */
  providedBy: text("provided_by").references(() => users.id, { onDelete: "set null" }),
  providedAt: ts("provided_at"),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at")
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export type ProfileRow = typeof profiles.$inferSelect;
export type KitRow = typeof kits.$inferSelect;
export type CredentialRow = typeof credentials.$inferSelect;
export type SecretRow = typeof secrets.$inferSelect;

/** Single row (id = 1, enforced by the CHECK below), inserted by the migration. */
export const teamSettings = pgTable(
  "team_settings",
  {
    id: smallint("id").primaryKey(),
    /** The team's values (`teamSettingsValuesSchema`); a missing key reads as its default. */
    settings: jsonb("settings").$type<Partial<TeamSettingsValues>>().notNull().default({}),
    updatedAt: ts("updated_at"),
    /** The principal (a human or an agent) that made the last change. */
    updatedBy: text("updated_by").references(() => principals.id),
    /**
     * The team icon (spec §4.4): a 256×256 PNG and its 512×512 maskable twin, null for the default. Only the icon
     * routes read these; every other read lists its columns and leaves them out.
     */
    iconPng: bytea("icon_png"),
    maskablePng: bytea("maskable_png"),
    /** The first 16 hex characters of sha256(icon ‖ maskable): the icons' URL and ETag. Null for the default. */
    iconHash: text("icon_hash"),
    /** This server's identity (drive paths and the address check). Generated once with the row; never written after. */
    serverId: uuid("server_id").notNull().defaultRandom(),
    /** The drive id of Everyone's folder (projects spec §2.3). */
    everyoneFolderId: uuid("everyone_folder_id"),
  },
  (t) => [check("team_settings_singleton", sql`${t.id} = 1`)],
);

export const invites = pgTable("invites", {
  id: text("id").primaryKey(),
  tokenHash: text("token_hash").notNull().unique(),
  createdBy: text("created_by")
    .notNull()
    .references(() => users.id),
  createdAt: ts("created_at").notNull().defaultNow(),
  expiresAt: ts("expires_at").notNull(),
  usedAt: ts("used_at"),
  usedBy: text("used_by")
    .unique()
    .references(() => users.id),
  revokedAt: ts("revoked_at"),
});
