/**
 * The rules for project names and their folders (projects spec §3.1), for REST, the tools and the app. The drive
 * compares names byte by byte, so these functions own the one stored and compared form.
 */

export const PROJECT_NAME_MAX = 40;
/** A part of a path holds 255 bytes on the drive and on Linux; this leaves room for a suffix. */
export const PROJECT_FOLDER_MAX_BYTES = 200;

export type ProjectNameProblem =
  | "empty"
  | "long"
  | "invisible"
  | "unlistable"
  | "no_letters"
  | "everyone";

/** What each problem says, in the server's answer and in a form alike. */
export const PROJECT_NAME_MESSAGES: Record<ProjectNameProblem, string> = {
  empty: "Give the project a name.",
  no_letters: "Use letters or numbers in the name.",
  long: `Use ${PROJECT_NAME_MAX} characters or fewer.`,
  invisible: "The name has a character that can't be seen. Remove it.",
  unlistable: "The name can't contain < or >.",
  everyone: "Everyone is the folder every agent already shares.",
};

const IGNORABLE = /\p{Default_Ignorable_Code_Point}/gu;
/** Persian, Indic and emoji text need the joiners, and emoji the variation selectors. */
const ALLOWED_INVISIBLE = /\u200c|\u200d|\ufe0e|\ufe0f/g;
/** U+2800, the empty Braille cell, is a symbol to Unicode, but it looks like a space. */
const INVISIBLE = /[\u2800\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

/** Anything but white space and what `INVISIBLE` has, which includes the joiners and the variation selectors. */
const VISIBLE =
  /[^\u2800\p{White_Space}\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

/** Nothing in the text can be seen. */
export const nothingVisible = (text: string): boolean => !VISIBLE.test(text);

/** Unicode's white space, not `\s` or `trim`, which also have U+FEFF: that one is invisible, and refused. */
const WHITE_SPACE = /\p{White_Space}+/gu;

/** The name as it is stored: NFC, any run of white space one ordinary space, trimmed. Every rule reads this form. */
export function cleanProjectName(raw: string): string {
  return raw.normalize("NFC").replace(WHITE_SPACE, " ").replace(/^ | $/g, "");
}

/** The comparison form: two names with the same key are one name. */
export function projectNameKey(raw: string): string {
  return cleanProjectName(raw)
    .replace(IGNORABLE, "")
    .normalize("NFKC")
    .toLowerCase()
    .normalize("NFKC")
    .replace(/\s+/g, " ")
    .trim();
}

export function projectNameProblem(raw: string): ProjectNameProblem | undefined {
  const name = cleanProjectName(raw);
  if (name === "") return "empty";
  if ([...name].length > PROJECT_NAME_MAX) return "long";
  if (INVISIBLE.test(name.replace(ALLOWED_INVISIBLE, ""))) return "invisible";
  // Agents pass back the name they were given, so it must survive the server's cleaning (`inline`). Its white space
  // already does, so that leaves the angle brackets.
  if (/[<>]/.test(name)) return "unlistable";
  const key = projectNameKey(name);
  if (!/[\p{L}\p{N}]/u.test(key)) return "no_letters";
  // "Everyone!" is another name, but it would get Everyone's folder.
  if (key === "everyone" || projectFolderOf(name) === "everyone") return "everyone";
  return undefined;
}

const hyphenEnds = /^-|-$/g;

/**
 * The longest run of whole graphemes that fits in `max` bytes of UTF-8. A first grapheme that is too big on
 * its own is cut between code points instead, so that the result is never empty.
 */
function cutToBytes(text: string, max: number): string {
  const encoder = new TextEncoder();
  let kept = "";
  let size = 0;
  for (const { segment } of new Intl.Segmenter().segment(text)) {
    const length = encoder.encode(segment).length;
    if (size + length > max) {
      // No code point is over 4 bytes, so this second cut always keeps one.
      return kept || cutCodePoints(segment, max);
    }
    kept += segment;
    size += length;
  }
  return kept;
}

function cutCodePoints(text: string, max: number): string {
  const encoder = new TextEncoder();
  let kept = "";
  for (const point of text) {
    if (encoder.encode(kept + point).length > max) break;
    kept += point;
  }
  return kept;
}

/** The folder for a name; `n` from 2 up adds the suffix that sets it apart from a folder already taken. */
export function projectFolderOf(raw: string, n = 1): string {
  const slug = projectNameKey(raw)
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, "-")
    .replace(hyphenEnds, "");
  const folder = cutToBytes(slug, PROJECT_FOLDER_MAX_BYTES).replace(hyphenEnds, "");
  return n > 1 ? `${folder}-${n}` : folder;
}

/** Whether the name could have given the project this folder, with or without a suffix. */
export function folderMatchesName(folder: string, name: string): boolean {
  if (folder === projectFolderOf(name)) return true;
  const n = Number(/-(\d+)$/.exec(folder)?.[1]);
  return n > 1 && folder === projectFolderOf(name, n);
}

/**
 * Whether what a person typed to confirm is the name: letter case counts, invisible characters and the kind and number
 * of spaces don't.
 */
export function typedNameMatches(typed: string, name: string): boolean {
  const form = (text: string) => cleanProjectName(text.replace(IGNORABLE, ""));
  return form(typed) === form(name);
}
