import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { z } from "zod";
import { ApiError } from "../errors.ts";

/** The manifest's file name and the folder of the drive tree inside an export (PR4 writes `files/`). */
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
  wrongKind: (got: ExportKind, want: ExportKind) =>
    `This is a ${got} export, not a ${want} export. Import it as a ${got}.`,
  exists: (kind: ExportKind, name: string) =>
    `A ${kind} named ${name} already exists. Rename or delete it first.`,
  noZipBody: "Send the export as application/zip.",
} as const;

const bad = (message: string) => new ApiError(422, "bad_export", message);

const manifestSchema = z.object({
  format: z.literal(1),
  kind: z.enum(["profile", "kit"]),
  name: z.string().min(1),
  documents: z.record(z.string(), z.string()),
});

export type ImportedBundle = {
  kind: ExportKind;
  name: string;
  documents: Record<string, string>;
  /** The drive tree, by path under `files/`. */
  files: Map<string, Uint8Array>;
};

/** The zip of a profile's or a kit's documents. */
export function exportBundle(
  kind: ExportKind,
  name: string,
  docs: Record<string, string>,
): Uint8Array {
  const manifest = { format: 1, kind, name, documents: docs };
  return zipSync({ [MANIFEST]: strToU8(JSON.stringify(manifest, null, 2)) });
}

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
