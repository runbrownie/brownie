import { z } from "zod";
import { MSG } from "./messages.ts";

export const NAME_PATTERN = /^[a-z][a-z0-9-]{0,38}[a-z0-9]$/;
export const HOST_SKILL_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;

const lengthRules = (min: number, max: number, msg: string) =>
  z.string().min(min, msg).max(max, msg);
const charRules = (schema: z.ZodString, pattern: RegExp) =>
  schema
    .regex(/^[a-z]/, MSG.startLetter)
    .regex(/^[a-z0-9-]+$/, MSG.nameChars)
    .regex(/[^-]$/, MSG.noTrailingHyphen)
    .regex(pattern, MSG.nameChars);

export const nameSchema = charRules(lengthRules(2, 40, MSG.nameLength), NAME_PATTERN);
/** A secret's permanent key: the same rule as any name, but one constant message for every failure. */
export const secretKeySchema = z.string().regex(NAME_PATTERN, MSG.secretKeySyntax);
/**
 * A git host as git names it to a credential helper: a lowercase DNS name, with a port when it isn't the default.
 * A key of the `git:` map, so it can never carry a path, a scheme or userinfo.
 */
export const hostSchema = z
  .string()
  .max(260)
  .regex(/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?$/, "Not a valid git host.");
export const hostSkillSchema = z
  .string()
  .regex(HOST_SKILL_PATTERN, "Not a valid skill folder name.");

/**
 * Characters that reorder or hide the text around them: C0/C1 controls (line breaks included), the bidi embeddings,
 * overrides and isolates, the direction marks and the line and paragraph separators. Text a principal names a thing
 * with ends up inside sentences other people read ("Granted <name> to @dev"), so it may hold none of them.
 */
const UNSAFE_TEXT = "\\p{Cc}\\u202A-\\u202E\\u2066-\\u2069\\u200E\\u200F\\u061C\\u2028\\u2029";
const UNSAFE_ONE = new RegExp(`[${UNSAFE_TEXT}]`, "u");
const UNSAFE_ALL = new RegExp(`[${UNSAFE_TEXT}]`, "gu");
/** Whether `s` holds a character that could reorder or hide the text around it (`UNSAFE_TEXT`). */
export const hasUnsafeText = (s: string): boolean => UNSAFE_ONE.test(s);
/** `s` without the characters that could reorder or hide the text around it: for a name read from elsewhere. */
export const stripUnsafeText = (s: string): string => s.replace(UNSAFE_ALL, "");
