import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { z } from "zod";
import type { DriveClient } from "../drive/client.ts";
import { checkDriveName } from "../drive/names.ts";
import { ApiError } from "../errors.ts";
import { MAX_AVATAR_BYTES } from "../profiles/avatar.ts";
import { parseYaml } from "../profiles/parse.ts";

/**
 * The manifest's file name and the folder of the drive tree inside an export: `files/` holds the item's own folder on
 * the drive, a profile's `/profiles/<p>/` (`files/`, `skills/`, `avatar.svg`) or a kit's `/kits/<k>/` (`skills/`), so a
 * profile's own files sit at `files/files/…` in the zip.
 */
export const MANIFEST = "brownie-export.json";
export const FILES_PREFIX = "files/";

/** Limits on what an import unpacks, so a small zip can't expand into memory (a zip bomb). */
export const MAX_UNPACKED_BYTES = 128 * 1024 * 1024;
export const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;
export const MAX_ENTRIES = 20_000;
/** The body limit of an import request (the zip itself). */
export const MAX_EXPORT_ZIP_BYTES = 80 * 1024 * 1024;

export type ExportKind = "profile" | "kit";

/** The download's file name (spec §17): `<name>.brownie-profile.zip` or `<name>.brownie-kit.zip`. */
export const exportFileName = (kind: ExportKind, name: string) => `${name}.brownie-${kind}.zip`;

/** Copy for the web, one place. */
export const EXPORT_MSG = {
  notZip: "This file isn't a Brownie export. Choose a .zip made by Export.",
  noManifest: "This zip has no brownie-export.json, so it isn't a Brownie export.",
  otherFormat: "This export was made by a different version of Brownie and can't be imported.",
  badManifest: "This export's brownie-export.json is damaged.",
  unsafePath: (p: string) => `This export holds a path that isn't allowed: ${p}`,
  unknownEntry: (p: string) => `This export holds a file that doesn't belong: ${p}`,
  tooLarge: "This export is too large to import.",
  tooLargeToExport: (kind: ExportKind) =>
    `This ${kind} is too large to export: an import takes at most ${MAX_EXPORT_ZIP_BYTES / 1024 / 1024} MB zipped, ${MAX_UNPACKED_BYTES / 1024 / 1024} MB unzipped and ${MAX_ENTRIES.toLocaleString("en-US")} files.`,
  wrongKind: (got: ExportKind, want: ExportKind) =>
    `This is a ${got} export, not a ${want} export. Import it as a ${got}.`,
  exists: (kind: ExportKind, name: string) =>
    `A ${kind} named ${name} already exists. Rename or delete it first.`,
  noZipBody: "Send the export as application/zip.",
  badName: (p: string) => `This export holds a name the drive doesn't allow: ${p}`,
} as const;

const bad = (message: string) => new ApiError(422, "bad_export", message);

/** What an item names that lives elsewhere on a server: secrets by name (never a value), kits, Library skills, a credential. */
export type References = {
  secrets: string[];
  kits: string[];
  skills: string[];
  credentials: string[];
};

const manifestSchema = z.object({
  format: z.literal(1),
  kind: z.enum(["profile", "kit"]),
  name: z.string().min(1),
  documents: z.record(z.string(), z.string()),
  /** Informational: what the documents name. An import reads the documents, never this. */
  needs: z.unknown().optional(),
});

export type ImportedBundle = {
  kind: ExportKind;
  name: string;
  documents: Record<string, string>;
  /** The drive tree, by path under `files/`. */
  files: Map<string, Uint8Array>;
};

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

/**
 * What a profile's or a kit's documents name, read leniently from their YAML: the vault keys of `secrets` (and the
 * browser proxy password), `kits`, the listed Library `skills` and the `credential`. A skill bundled in the item's own
 * `skills/` isn't a reference, so `bundled` removes it.
 */
export function referencesOf(
  kind: ExportKind,
  docs: Record<string, string>,
  bundled: string[] = [],
): References {
  const y = parseYaml(docs[kind === "profile" ? "profile.yaml" : "kit.yaml"] ?? "");
  const v = y.error || !isObj(y.value) ? {} : y.value;
  const secrets = new Set(isObj(v.secrets) ? strings(Object.values(v.secrets)) : []);
  const proxy = isObj(v.browser) && isObj(v.browser.proxy) ? v.browser.proxy.password : undefined;
  if (typeof proxy === "string") secrets.add(proxy);
  return {
    secrets: [...secrets].sort(),
    kits: kind === "profile" ? [...new Set(strings(v.kits))].sort() : [],
    skills: [...new Set(strings(v.skills))].filter((n) => !bundled.includes(n)).sort(),
    credentials: kind === "profile" && typeof v.credential === "string" ? [v.credential] : [],
  };
}

/** The names of the skills an item's tree bundles (`skills/<name>/…`). */
export const bundledOf = (paths: Iterable<string>): string[] => [
  ...new Set(
    [...paths].flatMap((p) => {
      const m = /^skills\/([^/]+)\//.exec(p);
      return m?.[1] ? [m[1]] : [];
    }),
  ),
];

/** The import's limits an export is held to, so every export can be imported again. Tests pass smaller ones. */
export type ExportLimits = {
  zipBytes: number;
  unpackedBytes: number;
  manifestBytes: number;
  entries: number;
};
export const EXPORT_LIMITS: ExportLimits = {
  zipBytes: MAX_EXPORT_ZIP_BYTES,
  unpackedBytes: MAX_UNPACKED_BYTES,
  manifestBytes: MAX_MANIFEST_BYTES,
  entries: MAX_ENTRIES,
};

const tooLargeToExport = (kind: ExportKind) =>
  new ApiError(413, "export_too_large", EXPORT_MSG.tooLargeToExport(kind));

/**
 * An item's drive tree for an export, the files `keep` takes by path below `folder`. Their sizes are summed from the
 * listing before any is read: a tree an import would refuse (too many files, too many bytes) is a 413
 * `export_too_large`, and nothing of it is held in memory.
 */
export async function readExportTree(
  kind: ExportKind,
  drive: DriveClient,
  folder: string,
  keep: (rel: string) => boolean,
  limits: ExportLimits = EXPORT_LIMITS,
): Promise<Map<string, Buffer>> {
  const found: string[] = [];
  let bytes = 0;
  const walk = async (dir: string, rel: string) => {
    for (const e of await drive.list(dir)) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.kind === "dir") await walk(e.path, r);
      else if (e.kind === "file" && keep(r)) {
        found.push(r);
        bytes += e.size ?? 0;
        if (found.length + 1 > limits.entries || bytes > limits.unpackedBytes)
          throw tooLargeToExport(kind);
      }
    }
  };
  await walk(folder, "");
  const out = new Map<string, Buffer>();
  for (const rel of found.sort()) {
    const f = await drive.read(`${folder}/${rel}`);
    if (f) out.set(rel, f.body);
  }
  return out;
}

/**
 * The zip of a profile's or a kit's documents and its drive tree (`files`, by path below the item's folder). Secrets
 * are named by their key, never by a value: the documents hold none. A zip an import would refuse (over the request's
 * body limit, the unpacked cap or the manifest's) is a 413 `export_too_large`.
 */
export function exportBundle(
  kind: ExportKind,
  name: string,
  docs: Record<string, string>,
  files: Map<string, Uint8Array> = new Map(),
  limits: ExportLimits = EXPORT_LIMITS,
): Uint8Array {
  const manifest = strToU8(
    JSON.stringify(
      {
        format: 1,
        kind,
        name,
        documents: docs,
        needs: referencesOf(kind, docs, bundledOf(files.keys())),
      },
      null,
      2,
    ),
  );
  let unpacked = manifest.length;
  for (const body of files.values()) unpacked += body.length;
  if (
    manifest.length > limits.manifestBytes ||
    unpacked > limits.unpackedBytes ||
    files.size + 1 > limits.entries
  )
    throw tooLargeToExport(kind);
  const zip = zipSync({
    [MANIFEST]: manifest,
    ...Object.fromEntries([...files].map(([p, body]) => [`${FILES_PREFIX}${p}`, body])),
  });
  if (zip.length > limits.zipBytes) throw tooLargeToExport(kind);
  return zip;
}

/**
 * The paths an import may write below the item's folder: a profile's `files/`, `skills/` and `avatar.svg`, a kit's
 * `skills/`. Anything else is a 422, and so is a name the drive refuses and an avatar over its cap.
 */
export function checkTree(kind: ExportKind, files: Map<string, Uint8Array>): void {
  const allowed = kind === "profile" ? ["files/", "skills/"] : ["skills/"];
  for (const [p, body] of files) {
    if (!(allowed.some((a) => p.startsWith(a)) || (kind === "profile" && p === "avatar.svg")))
      throw bad(EXPORT_MSG.unknownEntry(`${FILES_PREFIX}${p}`));
    try {
      checkDriveName(p);
    } catch {
      throw bad(EXPORT_MSG.badName(p));
    }
    if (p === "avatar.svg" && body.length > MAX_AVATAR_BYTES) throw bad(EXPORT_MSG.tooLarge);
  }
}

/** "A", "A and B", "A, B and C". */
const list = (items: string[]) =>
  items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

/**
 * An import that names what this server lacks (CPO clarification 17): one sentence naming every missing item, grouped
 * as secrets, kits, Library skills, credential: "This profile needs the secret GITHUB_TOKEN and the kit research,
 * which this server doesn't have. Add them first." `lead` is "This profile needs" or "This kit needs". Several of a
 * kind read "the secrets A and B"; the kinds are joined with commas and "and", with a comma before that "and" when a
 * kind already has its own ("the secrets A and B, and the kit research"), so no "and" reads as joining two kinds.
 */
export function missingMessage(lead: string, m: References): string {
  const groups: [string, string[]][] = [
    ["secret", m.secrets],
    ["kit", m.kits],
    ["Library skill", m.skills],
    ["credential", m.credentials],
  ].filter(([, names]) => names.length > 0) as [string, string[]][];
  const parts = groups.map(
    ([noun, names]) => `the ${noun}${names.length > 1 ? "s" : ""} ${list(names)}`,
  );
  const several = groups.some(([, names]) => names.length > 1);
  const joined =
    several && parts.length > 1
      ? `${parts.slice(0, -1).join(", ")}, and ${parts.at(-1)}`
      : list(parts);
  return `${lead} ${joined}, which this server doesn't have. Add them first.`;
}

export const hasMissing = (m: References) =>
  m.secrets.length + m.kits.length + m.skills.length + m.credentials.length > 0;

/** A path inside the zip that stays inside it: relative, forward slashes, no `.` or `..` segment, no empty one. */
function safePath(entry: string): boolean {
  if (entry.includes("\\") || entry.includes("\0") || /^[a-zA-Z]:/.test(entry)) return false;
  const body = entry.endsWith("/") ? entry.slice(0, -1) : entry;
  return body.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

/**
 * Reads an export. A malformed zip, a missing or other-version manifest, a path that escapes (`..`, absolute,
 * backslash), an unknown entry or an oversized one is 422 `bad_export`; nothing is written here.
 */
export function importBundle(bytes: Uint8Array): ImportedBundle {
  const entries = new Map<string, Uint8Array>();
  let total = 0;
  let count = 0;
  let unpacked: Record<string, Uint8Array>;
  try {
    unpacked = unzipSync(bytes, {
      // Judged from the headers before anything is inflated; the inflate is then bounded by the declared size.
      filter: (f) => {
        if (!safePath(f.name)) throw bad(EXPORT_MSG.unsafePath(f.name));
        if (f.name.endsWith("/")) return false;
        if (f.name !== MANIFEST && !f.name.startsWith(FILES_PREFIX))
          throw bad(EXPORT_MSG.unknownEntry(f.name));
        if (++count > MAX_ENTRIES) throw bad(EXPORT_MSG.tooLarge);
        total += f.originalSize;
        if (
          total > MAX_UNPACKED_BYTES ||
          (f.name === MANIFEST && f.originalSize > MAX_MANIFEST_BYTES)
        )
          throw bad(EXPORT_MSG.tooLarge);
        return true;
      },
    });
  } catch (e) {
    if (e instanceof ApiError) throw e;
    throw bad(EXPORT_MSG.notZip);
  }
  for (const [name, data] of Object.entries(unpacked)) entries.set(name, data);

  const raw = entries.get(MANIFEST);
  if (!raw) throw bad(EXPORT_MSG.noManifest);
  let json: unknown;
  try {
    json = JSON.parse(strFromU8(raw));
  } catch {
    throw bad(EXPORT_MSG.badManifest);
  }
  if (typeof json === "object" && json !== null && (json as { format?: unknown }).format !== 1)
    throw bad(EXPORT_MSG.otherFormat);
  const m = manifestSchema.safeParse(json);
  if (!m.success) throw bad(EXPORT_MSG.badManifest);

  const files = new Map<string, Uint8Array>();
  for (const [name, data] of entries)
    if (name.startsWith(FILES_PREFIX)) files.set(name.slice(FILES_PREFIX.length), data);
  return { kind: m.data.kind, name: m.data.name, documents: m.data.documents, files };
}

/** The bundle must be of the kind the route imports. */
export function expectKind(bundle: ImportedBundle, want: ExportKind): void {
  if (bundle.kind !== want) throw bad(EXPORT_MSG.wrongKind(bundle.kind, want));
}
