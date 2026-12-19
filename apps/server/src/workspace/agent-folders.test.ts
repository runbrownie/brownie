import { beforeEach, describe, expect, test } from "vitest";
import { createFakeDrive } from "../drive/testing/fake-drive.ts";
import type { LinkedSkill } from "../harnesses/types.ts";
import { checkOwnSkillHooks } from "./agent-folders.ts";
import { WorkspaceError } from "./safe-fs.ts";

let drive: ReturnType<typeof createFakeDrive>;
beforeEach(() => {
  drive = createFakeDrive();
});

const own = (name: string): LinkedSkill => ({ name, dir: `/agents/a/skills/${name}`, own: true });
const write = (s: LinkedSkill, text: string) => drive.write(`${s.dir}/SKILL.md`, Buffer.from(text));

describe("checkOwnSkillHooks", () => {
  test("an own skill that declares hooks fails, naming it", async () => {
    const s = own("deploy");
    await write(s, "---\nname: deploy\nhooks:\n  PreToolUse: []\n---\nbody\n");
    const err = await checkOwnSkillHooks(drive, [s]).catch((e) => e);
    expect(err).toBeInstanceOf(WorkspaceError);
    expect(err.message).toBe("skills/deploy declares hooks, which agents can't set; remove them.");
  });

  test("a Library or kit skill with hooks passes: it is admin-only and registered by a human", async () => {
    const lib: LinkedSkill = { name: "gh", dir: "/library/src1/gh", own: false };
    await write(lib, "---\nname: gh\nhooks:\n  PreToolUse: []\n---\n");
    await checkOwnSkillHooks(drive, [lib]);
  });

  test("no frontmatter, an empty block, a later rule, no SKILL.md and other keys pass", async () => {
    const texts = [
      "just text\n",
      "---\n---\nbody\n",
      "body\n\n---\nhooks: x\n",
      "---\nname: x\n---\n",
    ];
    for (const [i, text] of texts.entries()) await write(own(`s${i}`), text);
    await checkOwnSkillHooks(drive, [...texts.map((_, i) => own(`s${i}`)), own("missing")]);
  });

  test("a BOM and leading blank lines don't hide the frontmatter", async () => {
    const s = own("bom");
    await write(s, "\uFEFF\n\n---\nhooks: {}\n---\n");
    await expect(checkOwnSkillHooks(drive, [s])).rejects.toThrow(/declares hooks/);
  });

  test("frontmatter that can't be read, or a file too large to check, fails closed", async () => {
    const bad = own("bad");
    await write(bad, "---\n: : :\n  - [\n---\n");
    await expect(checkOwnSkillHooks(drive, [bad])).rejects.toThrow(/can't be read/);
    const big = own("big");
    await write(big, `---\nname: big\n---\n${"x".repeat(256 * 1024)}`);
    await expect(checkOwnSkillHooks(drive, [big])).rejects.toThrow(/larger than 256 KB/);
  });
});
