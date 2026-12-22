import { strToU8, zipSync } from "fflate";
import { expect, test } from "vitest";
import { exportBundle, importBundle, MAX_UNPACKED_BYTES } from "./export.ts";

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
