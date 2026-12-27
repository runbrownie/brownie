import { MAX_TEXT_BYTES } from "@brownie/shared";
import type { DriveClient } from "../drive/client.ts";
import { EVERYONE } from "../drive/layout.ts";
import { png } from "../uploads/fixtures.ts";

/** Writes the folder tree the file routes' tests share into an agent's drive folder. */
export async function seedFolder(drive: DriveClient, folder: string): Promise<void> {
  const put = (name: string, data: string | Buffer) =>
    drive.write(`${folder}/${name}`, Buffer.from(data));
  await put("AGENTS.md", "# Agent\n");
  await put("notes/todo.md", "- one\n");
  await put("notes/crlf.txt", "a\r\nb");
  await put("pic.png", png(2, 3));
  await put("bin.dat", Buffer.from(Array.from({ length: 256 }, (_, i) => i)));
  await put("page.html", "<html><body>x</body></html>");
  await put("big.txt", "a".repeat(MAX_TEXT_BYTES + 1));
  await put("exact.txt", "a".repeat(MAX_TEXT_BYTES));
  await put("empty.txt", "");
  for (let i = 0; i < 1005; i++) await put(`many/f${String(i).padStart(4, "0")}`, "");
  // A folder elsewhere on the drive, reached through a link.
  await drive.write(`${EVERYONE}/shared/secret.txt`, Buffer.from("secret\n"));
  await drive.link(`${folder}/shared`, `${EVERYONE}/shared`);
  await drive.link(`${folder}/todo-link.md`, `${folder}/notes/todo.md`);
  await drive.write(`${folder}/soon-gone`, Buffer.from("x"));
  await drive.link(`${folder}/gone`, `${folder}/soon-gone`);
  await drive.remove(`${folder}/soon-gone`);
  await drive.link(`${folder}/loop`, folder);
}
