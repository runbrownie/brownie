import { afterAll, beforeAll, expect, test } from "vitest";
import { writeProfileFiles } from "../profiles/testing/profile-files.ts";
import { makeTestApp } from "../test/helpers.ts";
import { seedTestUser } from "../test/principals.ts";
import { PolicyInputs } from "./policy-inputs.ts";

let t: Awaited<ReturnType<typeof makeTestApp>>;
let policy: PolicyInputs;

const writeProfile = (name: string, yaml: string) =>
  writeProfileFiles(t.db, t.brownieHome, name, {
    "profile.yaml": yaml,
    "AGENTS.md": `# ${name}\n`,
  });

beforeAll(async () => {
  t = await makeTestApp();
  await seedTestUser(t.db, "or");
  policy = new PolicyInputs({ db: t.db });
  await writeProfile("dockertpl", "description: D.\nharness: claude\nruntime: docker\n");
  await writeProfile("defaulted", "harness: claude\ndescription: D.\n");
  await writeProfile("localtpl", "description: L.\nharness: claude\nruntime: local\n");
  await t.app.profiles.scan();
});
afterAll(() => t.close());

test("profileRuntimes: each name's runtime, docker when it names none, local for no valid parse", async () => {
  const names = ["dockertpl", "defaulted", "localtpl", "missing"];
  expect(await policy.profileRuntimes(names)).toEqual(["docker", "docker", "local", "local"]);
});
