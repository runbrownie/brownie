import { strToU8, zipSync } from "fflate";
import { expect, test } from "vitest";
import {
  EXPORT_LIMITS,
  exportBundle,
  importBundle,
  MAX_UNPACKED_BYTES,
  missingMessage,
  type References,
} from "./export.ts";

const manifest = (over: object) =>
  strToU8(JSON.stringify({ format: 1, kind: "profile", name: "writer", documents: {}, ...over }));

test("an export then an import gives back the kind, name and every document", () => {
  const docs = { "profile.yaml": "description: W.\nharness: claude\n", "AGENTS.md": "# Writer\n" };
  const got = importBundle(exportBundle("profile", "writer", docs));
  expect(got).toMatchObject({ kind: "profile", name: "writer", documents: docs });
  expect(got.files.size).toBe(0);
});

test("a zip whose format isn't 1 is 422 bad_export", () => {
  const zip = zipSync({ "brownie-export.json": manifest({ format: 2 }) });
  expect(() => importBundle(zip)).toThrow(
    expect.objectContaining({ status: 422, code: "bad_export" }),
  );
});

test("a zip without the manifest is 422 bad_export", () => {
  const zip = zipSync({ "files/a.txt": strToU8("a") });
  expect(() => importBundle(zip)).toThrow(
    expect.objectContaining({ status: 422, code: "bad_export" }),
  );
});

test("bytes that aren't a zip are 422 bad_export", () => {
  expect(() => importBundle(strToU8("not a zip at all"))).toThrow(
    expect.objectContaining({ status: 422, code: "bad_export" }),
  );
});

test.each([
  "files/../escape.txt",
  "../escape.txt",
  "/abs/escape.txt",
  "files\\..\\escape.txt",
  "files//double.txt",
])("an entry named %s is refused with 422 bad_export", (entry) => {
  const zip = zipSync({ "brownie-export.json": manifest({}), [entry]: strToU8("x") });
  expect(() => importBundle(zip)).toThrow(
    expect.objectContaining({ status: 422, code: "bad_export" }),
  );
});

test("files under files/ come back by their path", () => {
  const zip = zipSync({
    "brownie-export.json": manifest({}),
    "files/notes/a.txt": strToU8("a"),
  });
  expect([...importBundle(zip).files.keys()]).toEqual(["notes/a.txt"]);
});

/** A zip whose `files/big.bin` declares `size` bytes unpacked in its headers (as a zip bomb's would). */
function declaring(size: number): Uint8Array {
  const zip = zipSync({ "brownie-export.json": manifest({}), "files/big.bin": strToU8("x") });
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  for (let i = 0; i + 4 <= zip.length; i++) {
    const sig = view.getUint32(i, true);
    // The uncompressed size of a local header (offset 22) and of a central directory entry (offset 24).
    const at = sig === 0x04034b50 ? i + 22 : sig === 0x02014b50 ? i + 24 : -1;
    if (at < 0) continue;
    const nameLen = view.getUint16(sig === 0x04034b50 ? i + 26 : i + 28, true);
    const nameAt = sig === 0x04034b50 ? i + 30 : i + 46;
    const name = new TextDecoder().decode(zip.subarray(nameAt, nameAt + nameLen));
    if (name === "files/big.bin") view.setUint32(at, size, true);
  }
  return zip;
}

test("an entry declaring more than the unpacked cap is refused before it is inflated", () => {
  expect(() => importBundle(declaring(MAX_UNPACKED_BYTES + 1))).toThrow(
    expect.objectContaining({
      status: 422,
      code: "bad_export",
      message: "This export is too large to import.",
    }),
  );
});

test("the missing-items message: single items as clarification 17 words it, several of a kind kept apart from the kinds", () => {
  const none: References = { secrets: [], kits: [], skills: [], credentials: [] };
  const say = (m: Partial<typeof none>) => missingMessage("This profile needs", { ...none, ...m });
  const tail = ", which this server doesn't have. Add them first.";
  expect(say({ secrets: ["GITHUB_TOKEN"], kits: ["research"] })).toBe(
    `This profile needs the secret GITHUB_TOKEN and the kit research${tail}`,
  );
  expect(say({ secrets: ["A"], kits: ["k"], skills: ["s"] })).toBe(
    `This profile needs the secret A, the kit k and the Library skill s${tail}`,
  );
  expect(say({ secrets: ["A", "B", "C"] })).toBe(
    `This profile needs the secrets A, B and C${tail}`,
  );
  expect(say({ secrets: ["A", "B"], kits: ["k"] })).toBe(
    `This profile needs the secrets A and B, and the kit k${tail}`,
  );
  expect(say({ kits: ["k"], skills: ["s", "t"], credentials: ["c"] })).toBe(
    `This profile needs the kit k, the Library skills s and t, and the credential c${tail}`,
  );
});

test("an export an import would refuse is refused as too large to export, by the import's own limits", () => {
  const docs = { "profile.yaml": "description: D.\nharness: claude\n" };
  const small = { zipBytes: 4096, unpackedBytes: 8192, manifestBytes: 2048, entries: 3 };
  const refused = (files: [string, Uint8Array][], limits = small) => {
    try {
      exportBundle("profile", "p", docs, new Map(files), limits);
      return undefined;
    } catch (e) {
      return e as { status: number; code: string; message: string };
    }
  };
  // Within every limit, the export imports again.
  const ok = exportBundle("profile", "p", docs, new Map([["files/a", new Uint8Array(10)]]), small);
  expect(importBundle(ok).files.get("files/a")).toHaveLength(10);
  // Too many bytes unzipped, too many files, and a zip over the import's body limit (random bytes don't compress).
  expect(refused([["files/a", new Uint8Array(9000)]])).toMatchObject({
    status: 413,
    code: "export_too_large",
  });
  expect(
    refused([
      ["files/a", new Uint8Array(1)],
      ["files/b", new Uint8Array(1)],
      ["files/c", new Uint8Array(1)],
    ])?.code,
  ).toBe("export_too_large");
  const noise = new Uint8Array(6000).map(() => Math.floor(Math.random() * 256));
  expect(refused([["files/n", noise]])?.code).toBe("export_too_large");
  // The defaults are the import's.
  expect(EXPORT_LIMITS.unpackedBytes).toBe(MAX_UNPACKED_BYTES);
});
