import type { BrowserStorage } from "../spec.ts";

/** A test agent's browser storage on this machine's Host: its folder, and a profile volume named for the test. */
export const profileOf = (ref: string) => `tl-test-browser-${ref}`;

export const folderStorage = (
  folder: string,
  profile = profileOf("ref"),
): BrowserStorage & { serverId: string; ownerId: string } => ({
  serverId: "00000000-0000-4000-8000-000000000000",
  ownerId: "owner-1",
  profile,
  files: { kind: "folder", path: folder },
});
