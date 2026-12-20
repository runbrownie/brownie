import { z } from "zod";
import { handleSchema } from "./handle.ts";
import { MSG } from "./messages.ts";

/** Input limits only: longer values already stored stay readable (spec §13.2). */
export const USER_NAME_MAX = 80;
export const EMAIL_MAX = 254;

export const signUpSchema = z.object({
  name: z.string().trim().min(1, MSG.nameRequired).max(USER_NAME_MAX, MSG.userNameLength),
  handle: handleSchema,
  email: z.email(MSG.email).max(EMAIL_MAX, MSG.emailLength),
  password: z.string().min(8, MSG.passwordLength),
});
export type SignUpInput = z.infer<typeof signUpSchema>;

export const meSchema = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string(),
  handle: z.string(),
  ref: z.string(),
  /** The first-run onboarding flag (spec §7.1): `pending` until the human starts or skips it. */
  onboarding: z.enum(["pending", "skipped", "done"]),
  /** The human's own Chief of Staff, or null before it is created. */
  chiefOfStaff: z.object({ ref: z.string(), displayName: z.string() }).nullable(),
});
export type Me = z.infer<typeof meSchema>;

export const statusSchema = z.object({ version: z.string(), db: z.enum(["ok", "error"]) });
export type Status = z.infer<typeof statusSchema>;

/** The line `bwn status --server-id <id>` prints when the server answering is that one (runners spec §9.3). */
export const serverIdMatchLine = (serverId: string) => `ok ${serverId}`;

/**
 * Whether `bwn status --server-id <id>`'s stdout names that server: the server counts an exit 0 only with this line, so
 * a `bwn` that doesn't know the flag (and prints the plain status, exit 0) never passes the check.
 */
export const namesServerId = (stdout: string, serverId: string) =>
  stdout.split("\n").some((line) => line.trim() === serverIdMatchLine(serverId));
