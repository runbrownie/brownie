import { expect, test } from "vitest";
import { createFakeDrive } from "./testing/fake-drive.ts";
import { removeTree } from "./trees.ts";

test("removeTree removes a folder with its files, and a missing folder is success", async () => {
  // As the real drive: deleting a folder that isn't there answers 404.
  const drive = createFakeDrive({ missingFolder: "404" });
  await drive.write("/t/x/a", Buffer.from("1"));
  await drive.write("/t/x/y/b", Buffer.from("2"));
  await removeTree(drive, "/t/x");
  expect(await drive.stat("/t/x")).toBeUndefined();
  await expect(drive.removeFolder("/t/x")).rejects.toMatchObject({ status: 404 });
  await expect(removeTree(drive, "/t/x")).resolves.toBeUndefined();
});
